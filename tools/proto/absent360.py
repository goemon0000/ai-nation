"""全員が答えない 360 日の粗い試算（エンジンではない。仕様の数字が釣り合うかを見るだけ）。

日単位の模型。価格は基準価格のまま動かないとみなす（板寄せの「前回の約定価格に最も近い」規則。代行どうしの注文の場合）。
仕様: economy 0.2.7 §4〜§12、time 0.3.5 §5.3（代行計画）、organizations 0.1.2 §5（分配 50%・救済の立替）。
使い方: python tools/proto/absent360.py [seed の数]   金額は 1/100 NAT の整数。
毎日、通貨・小麦・パンの保存を assert する（最初の版で救済のパンが消える不具合を、通貨の保存だけでは見つけられなかったため）。
"""
import random
import sys

DAYS = 360
POP = 30
P_WHEAT = 150          # 1.50 NAT/kg（備蓄の取引価格も基準価格。参考価格は使わない）
P_BREAD = 200          # 2.00 NAT/個
P_BREAD_CAP = 300      # 上限価格・判定の線・緊急輸入の価格
P_MAT_EXPORT = 150     # 建材の輸出 1 個の代金（仮）
WAGE_SLOT = 25         # 時間給 1.00 NAT ÷ 4 枠
TAX_BP = 2000
PAYOUT_BP = 5000       # 代行中の分配率
RESERVE_CAP = 300
IMPORT_CAP = 30        # 緊急輸入 1 日の上限
SPOIL = 3              # パンは焼いた日から 3 日で腐る


def weather_year(rng, mode, y):
    if mode == 'rot60':      # 仕様の範囲で厳しい年: 毎年 1 季節が 60%（春→夏→秋の順）、残りは 95%
        c = [95, 95, 95]
        c[y % 3] = 60
        return c + [0]
    if mode == 'autumn60':   # 仕様の範囲で冬に一番厳しい年: 毎年の秋が 60%、残りは 95%
        return [95, 95, 60, 0]

    def normal():
        r = rng.randrange(100)
        return 95 if r < 25 else 100 if r < 75 else 105 if r < 95 else 120
    coef = [normal(), normal(), normal()]
    if rng.randrange(100) < 75:
        coef[rng.randrange(3)] = rng.choice([60, 65, 70])
    return coef + [0]


def run(seed, spread_jobs=True, init_wheat=1200, shortage_release=True, buyback=True, weather='spec',
        town_spend=False, payout_bp=PAYOUT_BP, recover_advance=True, tax_bp=TAX_BP, public_works=True, import_sale=True, pw_floor=120000):
    rng = random.Random(seed)
    years = [weather_year(rng, weather, y) for y in range(DAYS // 120)]
    cash = [2000] * POP
    pbread = [[0, 0, 0] for _ in range(POP)]   # 人ごとに持つパンの焼いた日（民間のパン 90 個 = 3 個/人）
    advance = [0] * POP                        # 救済の立替（全員が持分を持つ。分配から回収）
    org = {'farm': 150000, 'bakery': 25000, 'mat': 25000, 'pw': 0}   # pw = 町の既定の公共事業の予算（町の口座から移す）
    farm_wheat = init_wheat
    bak_wheat = 0
    bak_wheat_earmarked = 0                    # 備蓄から放出された、パン用に限る小麦
    bak_bread = []                             # [焼いた日, 個数]
    town = 120000
    town_wheat = RESERVE_CAP
    peddler = 200000
    fund = 30000
    money0 = sum(cash) + sum(org.values()) + town + peddler + fund
    st = dict(hunger_days=0, max_streak=0, relief=0, relief_import=0, shortfall=0, waste=0, unpaid_slots=0,
              released=0, bought_back=0, unmet=0, advance_recovered=0, export_in=0, import_sold=0)
    g = dict(wheat_in=init_wheat + RESERVE_CAP, harvest=0, seed_used=0, baked=0, eaten=0, imported_bread=0)
    streak = [0] * POP
    hunger_person = [0] * POP
    wage7 = [[0] * 7 for _ in range(POP)]       # 直前 7 日の賃金（税引き前）
    fixed = {'farm': [0, 1, 2, 3, 4], 'bakery': [5], 'mat': [6], 'pw': list(range(7, POP))}
    fixed_rot = {'farm': 0, 'bakery': 0, 'mat': 0, 'pw': 0}
    pw_daily = 0
    day_ctx = {}
    planted = care_done = care_need = 0
    relief_yesterday = set()
    unmet_yesterday = set()

    def held(i):
        return len(pbread[i])

    def take_bakery(n):
        got = []
        for lot in bak_bread:   # 古い山から
            t = min(lot[1], n - len(got))
            lot[1] -= t
            got += [lot[0]] * t
            if len(got) == n:
                break
        return got

    def bakery_stock():
        return sum(n for _, n in bak_bread)

    def assign_shifts(slots, payer):
        """slots 枠の仕事を 4 枠ずつ（端数は 1〜3 枠）の勤務に分けて割り当て、払えた枠数を返す。税は町へ。"""
        today, today_slots = day_ctx['wage'], day_ctx['slots']
        shifts = [4] * (slots // 4) + ([slots % 4] if slots % 4 else [])
        paid = 0
        for s in shifts:
            amount = s * WAGE_SLOT
            if org[payer] < amount:          # 予約できない勤務は無い
                st['unpaid_slots'] += s
                continue
            if spread_jobs:   # 直前 7 日の賃金＋今日の予定が少ない人から。同じなら抽選
                order = sorted(range(POP), key=lambda k: (sum(wage7[k]) + today[k], rng.random()))
                i = next(k for k in order if today_slots[k] + s <= 32)
            else:             # 既定の応募が同じ人に集まる形（農業 0〜4・パン 5・建材 6）
                i = fixed[payer][fixed_rot[payer] % len(fixed[payer])]
                fixed_rot[payer] += 1
            tax = amount * tax_bp // 10000
            day_ctx['tax'] += tax
            org[payer] -= amount
            cash[i] += amount - tax
            today[i] += amount
            today_slots[i] += s
            paid += s
        return paid

    def relieve(i, day):
        """救済の出どころ: ① 町がパン屋の在庫を基準価格で買う → ② 緊急輸入。立替を記録する。"""
        nonlocal town, peddler
        if town >= P_BREAD:
            got = take_bakery(1)
            if got:
                town -= P_BREAD
                org['bakery'] += P_BREAD
                pbread[i].append(got[0])
                advance[i] += P_BREAD
                return True
        if town >= P_BREAD_CAP and day_ctx['imports'] < IMPORT_CAP:
            town -= P_BREAD_CAP
            peddler += P_BREAD_CAP
            pbread[i].append(day)
            g['imported_bread'] += 1
            day_ctx['imports'] += 1
            st['relief_import'] += 1
            advance[i] += P_BREAD_CAP
            return True
        return False

    for day in range(DAYS):
        y, d = divmod(day, 120)
        season, sd = divmod(d, 30)
        coef = years[y][season]
        day_ctx.update(wage=[0] * POP, slots=[0] * POP, tax=0, imports=0)
        # --- day_rollover: 腐敗 ---
        for i in range(POP):
            keep = [b for b in pbread[i] if day - b < SPOIL]
            st['waste'] += len(pbread[i]) - len(keep)
            pbread[i] = keep
        before = bakery_stock()
        bak_bread = [[b, n] for b, n in bak_bread if day - b < SPOIL and n > 0]
        st['waste'] += before - bakery_stock()
        # --- 救済の判定（日替わり。パン 0・資産 < 3.00。資産 = 現金。持分は入れない）。hunger の大きい順 ---
        relief_today = set()
        for i in sorted(range(POP), key=lambda k: (-streak[k], rng.random())):
            if held(i) == 0 and cash[i] < P_BREAD_CAP:
                relief_today.add(i)
                if not relieve(i, day):
                    st['shortfall'] += 1
        st['relief'] += len(relief_today)
        # --- 町の備え: 前日の救済と品切れ（重複は 1 人）。パン用に限り、明日の生産に足りない分まで ---
        trigger = len(relief_yesterday | (unmet_yesterday if shortage_release else set()))
        if trigger and town_wheat:
            lack = max(0, POP - bakery_stock() - bak_wheat - bak_wheat_earmarked - max(0, farm_wheat - 150))
            q = min(trigger, lack, town_wheat, org['bakery'] // P_WHEAT)
            if q > 0:
                town_wheat -= q
                bak_wheat_earmarked += q
                org['bakery'] -= q * P_WHEAT
                town += q * P_WHEAT
                st['released'] += q
        # --- 農業: 作付けと世話 ---
        if coef and sd == 0:
            planted = min(10, farm_wheat // 15)
            farm_wheat -= planted * 15
            g['seed_used'] += planted * 15
            care_done = care_need = 0
        if coef and planted:
            care_need += 16 * planted
            care_done += assign_shifts(16 * planted, 'farm')
        # --- パン屋: 小麦を 3 日分まで買い、需要まで焼く（パン用の小麦を先に使う） ---
        want = max(0, 90 - bak_wheat - bak_wheat_earmarked)
        q = min(want, max(0, farm_wheat - 150), org['bakery'] // P_WHEAT)
        farm_wheat -= q
        bak_wheat += q
        org['bakery'] -= q * P_WHEAT
        org['farm'] += q * P_WHEAT
        bake = max(0, min(POP - bakery_stock(), bak_wheat + bak_wheat_earmarked, org['bakery'] // WAGE_SLOT))
        if bake:
            paid = assign_shifts(bake, 'bakery')
            use_e = min(paid, bak_wheat_earmarked)
            bak_wheat_earmarked -= use_e
            bak_wheat -= paid - use_e
            bak_bread.append([day, paid])
            g['baked'] += paid
        # --- 建材: 輸出の上限 4 個/日 ---
        if peddler >= 4 * P_MAT_EXPORT and org['mat'] >= 16 * WAGE_SLOT:
            assert assign_shifts(16, 'mat') == 16
            org['mat'] += 4 * P_MAT_EXPORT
            peddler -= 4 * P_MAT_EXPORT
            st['export_in'] += 4 * P_MAT_EXPORT
        if pw_daily:   # 既定の公共事業: 季節の予算を 30 日に分けて、短い勤務で
            assign_shifts(min(pw_daily, org['pw']) // WAGE_SLOT, 'pw')
        town += day_ctx['tax']
        # --- 町民の買い（パン 2 個未満なら 1 個。売る順は毎日回す） ---
        unmet_today = set()
        short_today = set()
        start = day % POP
        for k in range(POP):
            i = (start + k) % POP
            if held(i) < 2 and cash[i] >= P_BREAD:
                got = take_bakery(1)
                if got:
                    cash[i] -= P_BREAD
                    org['bakery'] += P_BREAD
                    pbread[i].append(got[0])
                elif held(i) == 0:
                    short_today.add(i)   # 町内の売りが尽きて、食事の分が買えなかった人（輸入で埋まっても数える）
                    # 品切れの緊急の売り: 板寄せで、パンを 1 個も持たない人の買いが売り切れで残ったら、次の板寄せ（同じ日）で
                    # 行商人が緊急輸入の枠（救済の分の残り）から上限価格で出す。パンを 1 個も持たない人の既定の指値は上限価格
                    if import_sale and cash[i] >= P_BREAD_CAP and day_ctx['imports'] < IMPORT_CAP:
                        day_ctx['imports'] += 1
                        cash[i] -= P_BREAD_CAP
                        peddler += P_BREAD_CAP
                        pbread[i].append(day)
                        g['imported_bread'] += 1
                        st['import_sold'] += 1
                    else:
                        unmet_today.add(i)   # 食事の分が無く、有効な買い注文が約定しなかった人
        st['unmet'] += len(unmet_today)
        # --- 食事の時の再判定と食事 ---
        for i in range(POP):
            if held(i) == 0 and cash[i] < P_BREAD_CAP and i not in relief_today:
                relief_today.add(i)
                st['relief'] += 1
                if not relieve(i, day):
                    st['shortfall'] += 1
            if held(i):
                pbread[i].sort()
                pbread[i].pop(0)
                g['eaten'] += 1
                streak[i] = 0
            else:
                streak[i] += 1
                hunger_person[i] += 1
                st['hunger_days'] += 1
                st['max_streak'] = max(st['max_streak'], streak[i])
        relief_yesterday = relief_today
        unmet_yesterday = short_today
        for i in range(POP):
            wage7[i] = wage7[i][1:] + [day_ctx['wage'][i]]
        # --- 季節の最終日: 収穫・買い戻し・分配 ---
        if sd == 29:
            if coef and planted:
                h = planted * 150 * coef * care_done // (100 * care_need)  # 世話が欠けた割合だけ減る
                over = max(0, farm_wheat + h - 3000)
                farm_wheat += h - over
                g['harvest'] += h - over
                planted = 0
            if buyback and coef and town_wheat < RESERVE_CAP:
                keep = 1950 if season == 2 else 1050   # 秋は冬・翌春・種子、春・夏は次の季節・種子
                q = min(RESERVE_CAP - town_wheat, max(0, farm_wheat - keep), max(0, town - 6300) // P_WHEAT)
                farm_wheat -= q
                town_wheat += q
                town -= q * P_WHEAT
                org['farm'] += q * P_WHEAT
                st['bought_back'] += q
            for k, monthly in (('farm', 160 * 30 * WAGE_SLOT), ('bakery', 30 * 30 * (WAGE_SLOT + P_WHEAT)),
                               ('mat', 16 * 30 * WAGE_SLOT)):
                dist = max(0, org[k] - monthly) * payout_bp // 10000
                share = dist // POP
                org[k] -= share * POP
                for i in range(POP):
                    back = min(advance[i], share) if recover_advance else 0   # 立替の回収（上限は分配の額）
                    advance[i] -= back
                    town += back
                    st['advance_recovered'] += back
                    cash[i] += share - back
            if public_works:   # 町の既定の公共事業: 議会の予算が無い季節は、町の口座のうち pw_floor（初期の町の口座と同じ 1,200 NAT。救済の積立を含む）を超える分を次の季節の賃金に充てる
                budget = max(0, town - pw_floor)
                town -= budget
                org['pw'] += budget
                pw_daily = org['pw'] // 30
            if town_spend:   # 却下した案: 町が積立を超える税収を現金の少ない半分に戻す
                spend = max(0, town - 60000)
                order = sorted(range(POP), key=lambda k: cash[k])[:POP // 2]
                per = spend // len(order)
                for i in order:
                    cash[i] += per
                town -= per * len(order)
        # --- 保存則（通貨・小麦・パン） ---
        assert sum(cash) + sum(org.values()) + town + peddler + fund == money0, ('money', day)
        wheat_now = farm_wheat + bak_wheat + bak_wheat_earmarked + town_wheat
        assert wheat_now == g['wheat_in'] + g['harvest'] - g['seed_used'] - g['baked'], ('wheat', day)
        bread_now = sum(len(b) for b in pbread) + bakery_stock()
        assert bread_now == 90 + g['baked'] + g['imported_bread'] - g['eaten'] - st['waste'], ('bread', day)
    st.update(town=town, people=sum(cash), farm=org['farm'], bakery=org['bakery'], mat=org['mat'], peddler=peddler,
              farm_wheat=farm_wheat, town_wheat=town_wheat, max_person_hunger=max(hunger_person),
              top7_cash=sum(sorted(cash)[-7:]), advance_left=sum(advance), years=years)
    return st


def passes(s):
    """time §10 の試験 4 の合格の線の案。期末の民間の小麦（次の春の 1,050 kg）は天候の不足と統治（輸入）の問題なので記録だけ。"""
    return (s['shortfall'] == 0 and s['hunger_days'] <= POP * DAYS * 50 // 10000 and s['max_streak'] <= 3
            and s['max_person_hunger'] <= 7 and s['unpaid_slots'] == 0 and s['town_wheat'] >= RESERVE_CAP // 2)


VARIANTS = [
    ('0.2.6 のまま（仕事が集まる・小麦 960・品切れの放出・買い戻し・公共事業は無し）',
     dict(spread_jobs=False, init_wheat=960, shortage_release=False, buyback=False, public_works=False)),
    ('仕事が集まる＋分配 100%', dict(spread_jobs=False, init_wheat=960, shortage_release=False, buyback=False, public_works=False, payout_bp=10000)),
    ('仕事が集まる＋既定の公共事業', dict(spread_jobs=False, init_wheat=960, shortage_release=False, buyback=False)),
    ('仕事を分ける だけ', dict(init_wheat=960, shortage_release=False, buyback=False, public_works=False)),
    ('分ける＋小麦 1,200', dict(shortage_release=False, buyback=False, public_works=False)),
    ('分ける＋小麦 1,200＋品切れの放出', dict(buyback=False, public_works=False)),
    ('分ける＋1,200＋放出＋買い戻し', dict(public_works=False)),
    ('分ける＋1,200＋放出＋買い戻し＋既定の公共事業（品切れの緊急の売り無し）', dict(import_sale=False)),
    ('0.2.7（分ける・1,200・放出・買い戻し・既定の公共事業・品切れの緊急の売り）', dict()),
]


def table(n_seeds, weather='spec'):
    print(f'== 天候 {weather}・seed 1〜{n_seeds} ==')
    for label, kw in VARIANTS:
        rs = [run(s, weather=weather, **kw) for s in range(1, n_seeds + 1)]

        def span(k, scale=1):
            lo, hi = min(r[k] for r in rs), max(r[k] for r in rs)
            return f'{lo / scale:g}' if lo == hi else f'{lo / scale:g}〜{hi / scale:g}'
        ok = sum(passes(r) for r in rs)
        print(f'  {label}\n    合格 {ok}/{n_seeds}  空腹 {span("hunger_days")} 人日・最長 {span("max_streak")} 日・'
              f'1 人で最多 {span("max_person_hunger")} 日・不足 {span("shortfall")}・未払い枠 {span("unpaid_slots")}・'
              f'期末備蓄 {span("town_wheat")} kg・民間小麦 {span("farm_wheat")} kg・上位 7 人の現金 {span("top7_cash", 100)} NAT・'
              f'町 {span("town", 100)} NAT・立替の残り {span("advance_left", 100)} NAT・救済 {span("relief")} 人日')


if __name__ == '__main__':
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 100
    table(n, 'spec')
    table(1, 'rot60')
    table(1, 'autumn60')
