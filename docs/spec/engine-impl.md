# engine の実装メモ（0.2・2026-12-22）

[engine.md](engine.md) を実装する時の細目と、E2 以降の担当が並んで書くための取り決め。engine.md・[time.md](time.md)・[ADR-0014](../adr/0014-engine-structure.md) と食い違ったら、そちらが正しい。

E1〜E3 は済んだ（E1 = 核・人物・食事・創設・試験の道具・全区分の型。E2・E3 は engine.md §8）。口（§2〜§7）と出来事の表は凍結。変える時はリーダーが全部の試験を回してから変える。

## 1. 新しい区分を書く手順

1. `src/kernel/slices/<区分>.ts` の型を読む。型は置いてある。足りない項目は足してよいが、ほかの区分の型は変えない。
2. `src/state/<区分>.ts` に状態のモジュール（適用・索引・`refs`・不変条件）と補助関数（§9）。見本は `people.ts`。
3. `src/flows/<名前>.ts` に出来事とコマンドの処理。見本は `needs.ts`。
4. `src/index.ts` で登録し、`OWNERLESS` と `PENDING` から自分の分を消す。消し忘れも消し過ぎも、起動の時に例外になる。足すのは `engineParts()` の `modules`・`flows` の行。登録表を自分で組む試験も `engineParts()` から作り、変える所だけ差し替える（区分が増えても書き直さなくてよい）。
5. 試験は `test/<名前>.test.ts`。`npm run check` と `npm run check:mutants` の両方を通す。壊し方を自分の規則の分だけ `scripts/check-mutants.mjs` に足す（host の分は `npm run check:mutants -- -p host`）。

`index.ts`・`check-mutants.mjs` は担当の間で重なるので、取り込みはリーダーがまとめて行う。後の段へ送った物は [engine-later.md](engine-later.md)。

## 2. 状態と索引

- お金は**状態では bigint、イベントの `data` では十進の文字列**。保存と復元は core の `encodeState`・`decodeState` が行う。適用関数で `BigInt(…)` に変える。
- 索引を持つ区分は `people`・`market`・`labor`。ほかは `null`（`derive: () => null`）。足す時は `derived.ts` の `Indexes` に 1 行と、空の値。
- `index`（型ごとに索引を進める）と `refs`（予定の種類ごとに、指す先が在るかを答える）は任意。予定の種類を使う区分は `refs` が要る。1 つの種類に答える区分は 1 つだけ。
- 注文の受付番号は入力の番号で、時計の刻みを変えると値が変わる。`advanceShapes` は受付番号と、実時間の `uptime_ms`・`manager_seen_ms`・`due_ms` を外して比べる（順の違いは約定の違いに出る）。
- harness は、進めた索引と `derive(state)` で作り直した索引を毎取引比べる。

## 3. emit

- `data` を 1 回歩き、写しを作り、検査し、深く凍結する。undefined・bigint・安全整数でない数・`$` で始まる鍵は拒否する。
- 適用側が状態へ取り込む時は写し（`thaw`）を作る。
- `cause` の既定値は ctx が決める: 出来事は `schedule`（id = `種類:分[:番号]`）、板寄せは `batchId`、コマンドは `action_id`。
- 適用の順は `alloc` → `sched` → `ledger` → 持ち主の適用 → 索引。`sched` の中は `done`・`cancel`・`due`（稼働時間の期限を予定へ移す）・`add`・`wait`。
- `sched.add` に番号と順位は書かない。`emit` が埋めてからイベントに残す。

## 4. 出来事の表

- 周期は全部 `every` と `offset`。行に任意の `open(state, minute)`（状態で決まる条件）と `parts(state)`（塊の数）。
- 次の出来事: 条件を見ずに最小の鍵を選び、その番で条件が偽なら鍵を進めて繰り返す。
- 条件が見る状態: `land.last_harvest_day`（買い戻し）、`market.release`（放出）、`market.bread_short_at`（緊急の売り。**直前の `bread` の板寄せが、町内の売りが残らず輸入の枠もある時に、その分を書く**）。
- `day.person` の塊は並びの位置でなく **ID の連番 ÷ 256**（途中の増減で人を飛ばさない）。ほかの区画から移ってきた人の塊は未定。
- 規則の設定は `ctx.rules`（経済・時刻・`human` = `human.json`）。設定と登録表がそろって初めて分かる検査は `Flow.checkRules` に書く。新しい世界でも続きからでも、runtime を作る時に走る。
- まだ処理の無い種類は `PENDING`。起きるが、イベントは出ない。`travel.*` は町の中の場所の一覧が決まるまでここに置く。

## 5. 時計と稼働時間の期限

- 進行の位置は `seq` も持つ。`real_time` はミリ秒の整数で、戻った時は前の値のまま進めない。
- advance・paused・resumed は、`real_time` の差から稼働時間を足す同じ関数を使う。
- 稼働時間の期限は `sched.wait` で待ちに入れ、advance の開始の取引の `clock.deadlines_due@1` が同じ番号のまま予定へ移す。時刻は `(to, 1, 50, 番号) > last` なら `to`、でなければ `to+1`。
- `clock.advanced@1` は終わりの取引で出す。出来事が 1 つも無い advance は 1 取引で済ませ、同じ `to` の advance では出さない。

## 6. processNext

- `processNext(runtime, input)` → `{tx, more}`。受ける入力は今の続きか次の番号だけ。genesis より前の入力も例外。
- 例外の後は runtime を壊れた印にして、以後は使えない（復元し直す）。
- 不変条件の検査は `checks: 'always' | 'daily' | 'off'`。`daily` は 0:00 の `peddler.refill` の後。

## 7. コマンド

- 処理 = `{payload, budget: 'action'|'speech', cost?, afterLimit?, check(ctx, cmd), run(ctx, checked, cmd)}`。`check` の間の `emit` は例外。
- `payload` の検査は kernel（`SCHEMA_INVALID`）、処理が無ければ `UNKNOWN_TYPE`。どちらも 1 回と数える。
- `cost` の既定は 1。0 は行動に数えない（議会の採決と総会の投票だけ。authority.md §8）。断った時は 0 の物も 1 を引く。
- `afterLimit` は使い切った後も 1 件 1 回だけ受ける物の鍵を返す。使った鍵は quota に記録し、`day.quota` で空にする。**断った時は鍵を使わない**（直してもう一度出せる）。
- 結果の `events` には、その人に見えるイベントの番号だけを入れる。
- コマンドの中の抽選の段階は `command:<input_no>`。入力の番号は再生でも同じなので、同じ結果になる。

## 8. people の食事

- 食事の予定は常に 1 人 1 つ。自動の食事は、食べたか食べられなかったかを出し、自分の `done` と翌日の予定を足す。
- 手で食べた時、今日の予定が残っていれば取り消して翌日を足す。
- `person.set_meal_time` は今日の分を変えない。食事の時刻は本人にだけ見せる。
- `day.close` は「前の日に食べたか」で空腹を進め、変わった人だけを 1 つのイベントに載せる（admin）。時刻 0 では何もしない。
- 勤務の終わりは `settleShift` を直接呼ばず `finishShift`（`flows/shared/work.ts`）を通す。早退も同じ（直接呼ぶと生産の記録が残り、不変条件に違反する）。`finishRun` の `work_acc` は 1 個に満たない残りの仕事。
- 食べる順は、取り置き → 予約の無いパン → 売り注文中のパン。どれも無ければ、自動の食事の時だけ町に再判定を頼む（`flows/shared/relief.ts`）。
- 緊急の売りで買ったパンは本人の食事専用。食事の時刻を過ぎてから買えた人は手で食べる（自動では食べない）。食べなければ `day.close` で普通のパンに戻る。

## 9. 補助関数の名前

持ち主の `src/state/<区分>.ts` が公開し、流れが呼ぶ。1 つが 1 つのイベントを出す。引数は書く時に決めてよいが、**名前と役目は変えない**（別の担当が先に当てにする）。型の文字列を持ち主の外で `emit` しない。

| 持ち主 | 補助関数 | 呼ぶ流れ |
|---|---|---|
| `people` | `createPerson`・`createBinding`・`setMealTime`・`ate`・`missedMeal`・`changeHunger`（済） | genesis・needs |
| `social` | `updateSocial`（関係と約束を、変わった人の分まとめて） | persons |
| `land` | `rollWeather`・`announceForecast`・`leaseParcel`（作っている作物も一緒に渡る）・`sow`・`tend`・`harvest` | farming・labor |
| `market` | `placeOrder`・`requestChange`・`applyChanges`・`clearBatch`・`closeOrders`・`shrinkOrders`・`closeDay`・`refillPeddler`・`setRelease`・`sellable`・`breadOnSale`・`eatOnSale`・`serveOrder` | market・plans・spoilage・needs |
| `labor` | `openJob`・`closeJob`・`setApplications`・`hire`・`planShift`・`cutShift`・`dropShift`・`startShift`・`endShift`・`payWage`・`giveNotice`・`endContract`・`setCapacity`・`tellUnmatched`・`settleUnpaid`（未払い賃金を 1 件払い、払えない分は消す。古い順に呼ぶのは流れ） | labor・plans |
| `production` | `addFacility`・`moveFacility`（閉じた事業体の設備を町へ）・`startRun`・`finishRun`・`startConstruction`・`advanceConstruction`・`finishConstruction`・`spoil`（腐った山を `ext:spoil` へ。状態は変えない）・`retireLots`（誰も持たないロットを畳む。状態は変えない） | labor・spoilage |
| `plans` | `setPlan`・`cancelPlan`・`startPlan`・`openDay`・`endPlan`・`noticeExpiry`・`skipStep`・`setSubstitute`・`recordActual`・`tripGuard`・`openTask`・`closeTask`・`expireTask`・`dropTasks` | plans・market・labor |
| `relief` | `openReliefDay`・`grantRation`・`recordShortfall`・`useRation`・`returnRations`・`repayAdvance`（立替を分配の支払い元から町へ返す）・`closeReliefDay`・`recordTransfer`・`dropTransfers`・`recordUnfilled`・`recordBreadSold`・`reliefCount` | needs・market・orgs |
| `orgs` | `foundOrg`・`endowOrg`（初期の資金・財・持分。創設だけ。公開しないので `foundOrg` と別のイベント。同じ取引で続けて呼ぶ）・`setManager`・`setPayout`・`moveShares`・`payDividend`・`openMeeting`・`castVote`・`closeMeeting`・`managerSeen`・`dissolveOrg`・`sellStock`（済）。流れが共に使う手順は `flows/shared/orgs.ts`: `openElection`・`payOwners`・`unitPrice`・`orgsDay`（`day.stats` で `closeDay` の後に呼ぶ） | orgs・genesis・market |
| `gov` | `foundTown`（済）・`setOffice`・`openBill`・`openVote`・`castVote`・`closeBill`・`enactLaw`・`applyLaw`・`startProgramme`・`endProgramme`・`officeSeen`・`askSpeaker`（同数の時に議長の期限を置く）・`collectRent`（1 人分の地代。足りなければ有るだけ）・`paySubsidy`（食料補助の 1 人分）・`noteShortfall`（救済の不足を議題として知らせる） | gov・genesis |
| `mail` | `sendMail`・`acceptMail`・`rejectMail`・`settleMail`・`returnMail` | mail |

- `recordActual(ctx, origin, qty, amt)`: `origin` が null なら何もしない。約定と産出を確定する流れが、同じ取引で呼ぶ。
- `grantRation(ctx, person, source, buy?, advance?)`: 1 人 1 日 1 個と緊急輸入の枠を見る、ただ 1 つの場所。断る時は false。`advance` は立替の額（`flows/shared/relief.ts` の `advanceFor` が決める）。
- `repayAdvance(ctx, person, from, most)`: 分配の流れが、本人へ払う前に呼ぶ。返り値（町へ返した額）を引いた残りを本人へ払う。
- **だれの名で動くか**は `flows/shared/authority.ts` の `actFor` に任せる。本人か、活動中の事業体の経営者だけ。町は断る。経営者の手で確定した命令は、最後に `managerSeen(ctx, owner)` を呼ぶ（人物と町には何もしない）。代行と計画の自動の処理からは呼ばない。
- **賃金の承認**も同じ所。求人を出す側は `mayOffer`、応募と照合は `mayWork`。`openJob` は見ないので、計画や代行が求人を出す時は自分で `mayOffer` を呼ぶ。中央値は `medianOf(ctx)` を 1 つ作って使い回す。
- 公開範囲を持ち主から決める時は `scopeOf(owner)`（`kernel/slices/common.ts`）。持分の評価は `worthOf`・`holdingsOf`（`flows/shared/holdings.ts`）。
- 命令の返事に載せるイベントは `visibleTo`（`kernel/commands.ts`）が選ぶ。`org:` は出資者と経営者。`gov:` は在職中の町長・職務代理・町議。封印した票は `gov:` にも出さず、本人だけの `self:`。
- **経営者と事業体が同じ板寄せで約定した**ことは、`market.*` の約定の流れが `tellOfManagerTrades`（`state/orgs.ts`）で出資者に知らせる（`org.manager_traded`。数は出さない）。
- 町が使える額は `townFunds(ctx, town, freed?)`（`flows/shared/relief.ts`）。`freed` は同じ取引でこれから放す予約の額。議会が決めた放出は `votedRelease` が合計し、`decideRelease` が使う。
- 売上税は `clearBatch` が約定と同じイベントで動かす。`market.settled` の `tax` は売り手ごと、`market.filled` の `tax` は本人の分。無い時は書かない。
- **町の代行**は `flows/shared/town.ts` の `townDay`。`plan.open` から毎日 1 度呼び、救済用のパンの買い、救済の不足の議題、施策の執行、暫定事業をこの順に行う。出来た物は `finishRun` の後に `sellMade` が売りに出す。
- **暮らしと事業の代行**は `flows/shared/living.ts`（個人）と `flows/shared/proxy.ts`（事業体）。計画のある主体は `carryOut` の中、無い主体は `plan.open` の最後に動く。計画の有無は仕事の種類ごとに見る。何度呼んでも、もうある分は重ねない。代行の求人は `offerShifts` で出し、その前に `mayOffer` を見る。`origin.step` は計画と同じ名前にする。
- **代行と関係の無い試験**は、先頭で `./no-substitute.ts` を import する（個人と事業体の代行が無い町になる。町の代行は残る）。
- `placeOrder` の `parent` は、代金を払う予算の予約。口座の空きでなく、その予約の残りを見る。
- 公共事業の求人は、その日の 1 日分から、同じ予算の求人と勤務を引いた枠だけ出す。まだ予約の無い賃金は予算の残りからも引く。
- 救済用のパンの買いは、今日の緊急輸入に要る額を残してから出す。予約した額は救済の積立の一部と数える（`townFunds`）。
- `gov.agenda_noted` は知らせるだけで、議案は作らない。
- 蔵の空きは `stores`、収穫の時だけ `harvestStores`（`flows/shared/stores.ts`）。町の収穫は民間の蔵の空きも使い、町の蔵を超えた分は民間の場所を取る。
- 総会の議題も町の議案も ID は `bill_…`。
- 計画の動きは `flows/shared/plans.ts`（`trade`・`originOf`・`leftToMake`・`isStopped`・`hearLaws`）。
- `openDay` が `actual` を `past7` へ移す。`actual` に残るのは今日の分と、遅れて来た分だけ。
- `gov.in_force` は、法の番号と効いた日（`since_day`）を持つ。00:00 は法の施行（順位 1）が計画の入れ替わり（順位 4）より前なので、`gov` の流れから計画の歯止めは鳴らさない。`plan.open` が、入れ替わった後の計画に `hearLaws` で今日の法を知らせる。
- 1 件の求人は 100 人まで、30 日（1 季節）まで、始まりは 14 日先まで（検査は `flows/shared/jobs.ts` の `checkTerms`。計画の求人も同じ）。経済の規則ではなく、1 つの命令で予定を増やしすぎないための上限。

## 10. 不変条件

持ち主の `invariants` が文で返す。例外を投げない。engine.md §7 の表に加えて:

| 持ち主 | 見る物 |
|---|---|
| 全部 | 鍵と中の `id` が同じ。指す口座・予約・予定が在る。予約の持ち主が合う |
| `market` | `hands` は開いている市場だけ。置き換えの予定は在る注文を指す |
| `labor` | 応募は 1 人 3 件まで。`wages7` と `paid7` は 7 日分まで、`paid7` の枠は 1 以上。勤務の契約が在る |
| `production` | 進行中の生産の勤務が在り、設備の今日の量が 1 日の上限以下 |
| `plans` | 閉じたタスクに予定が残らない。手順の名前が `isStepName` に合う |
| `relief` | `imported` = 緊急輸入で受けた人の数。`transfers` は 90 日分まで。`eligible`・`unfilled`・`sold` は ID 順で重複なし、`unfilled` は他の 2 つと重ならない。`recent` は 7 日まで、最後は前日の人数 |
| `orgs` | 持分のある人が 1 人以上。持分と分配の名簿の口数は 1 以上の整数で、持ち主は在る人物か町。総会の票は名簿の人だけで、除かれた人は入れない。総会と増資の期限の予定が在る。発議の賛同者は 1 人以上で重複なし。譲渡の申し出は 1 口以上・0 以上の値。申込の予約は口数 × 値。経営者の居ない事業体に辞任と不在が残らない。`peaks` は日が増え、値が減る。営業していない事業体に総会・発議・申し出・増資が残らない |
| `gov` | 町と法は両方在るか両方無い。新規参加の基金の予約が町の口座に在る。町長は町議を兼ねない。議長は町議。議席は重ならない。票は除斥されていない町議だけで、審議中は無い。予算のある施策の予約は町の口座に、正しい用途で在る（最後の 1 まで使った予約は台帳から消えるので、無いのは誤りにしない） |

## 11. 走査の検査

- `npm run check:layers`: import の向きが engine.md §2.1 の層に従う。`src/flows` に `.emit(` が無い。`src/state/X.ts` が出す型は自分の `appliers` にある。
- `npm run check:mutants`: エンジンをわざと 1 か所ずつ壊し、試験が気付くかを見る（1,511 件。88 スレッドの機械で `-j 12`・約 1 時間。名前の一部で絞れる。`check` には入っていない）。名前の頭（`market:` など）に対応する試験を `LIKELY` に書くと、それを先に 1 本だけ流す。核か harness を変えた時と、区分を足した時に流す。

## 12. 古いロットの片付け（日替わり・E2）

腐る財について、全部の外部口座の `ledgerView.lots(口座, 財)` のロットのうち `holders(asset) === 0` の物へ `{op: 'retire', asset}` を出す（台帳の細目は ADR-0014）。郵便で来たロットは `ext:clearing` にだけ行がある。輸送中の物は `holders` に数えるので畳まない。
