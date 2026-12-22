# engine E3 の割り振り（2026-12-22）

E3 = `plans`（継続計画・代行・歯止め・判断タスク）、`orgs`（事業体）、`gov`（町）の最小。正は [engine.md](engine.md)・[time.md](time.md)・[organizations.md](organizations.md)・[authority.md](authority.md)・[economy-first-town.md](economy-first-town.md)。書き方は [engine-impl.md](engine-impl.md)。E3 が全部入ったらこの文書は消す。

- **段 0**: 並列に入る前に、リーダーが型と共通の口を決めて commit する。
- **第 1 波**: 計画・事業体・町。互いの区分を書かないので並列。
- **第 2 波**: 代行と、組み合わせの試験。第 1 波の 3 つの上に載る。

## 範囲に入れない物

- 町の政治の仕組み（町長・町議の権能、不信任、専決処分、選挙と票箱、請願、不在と失職）は Phase 1。E3 の `gov.*` は、議案の提出と投票の形だけ（engine.md §4）。
- `talk.*`、新しい事業体の設立（organizations.md §9）、委任（authority.md §3）。
- 輸入の枠の判定と行商人の買付予算、買い入れと産出での保管容量、死の後始末、場所の一覧。E2 から送られたが、E3 の仕事ではない（下の「E3 の後の段へ送る物」）。

## 段 0: リーダーが先に決める物

型が仕様と合わない所、どの担当も使う口。案のとおりに進め、書いてみて合わなければここを直す。

| # | 差 | 案 |
|---|---|---|
| 1 | `fill_shortfall` は仕様では「直近 n 日」だが、型に日数が無く、`actual` は今日の分だけ | **済み**。`days` と `PlansSlice.past7`（主体 → 手順 → 日 → 予定と実績）。1〜7 の範囲は P が命令の形で見る |
| 2 | `construct` は仕様では公共事業の ID と 1 日の枠、型は `kind: FacilityKind` だけ | **済み**。`{ programme_id, slots_per_day }`。設備を建てる計画は Phase 1 |
| 3 | `Task` に、重複をまとめる回数・悪化の度合いと、終わり方（`expired`・`rejected`・`resolved`・答えた）が無い | **済み**。`times`・`worst`・`outcome` |
| 4 | 救済の**立替**を記録する所が無い（経済 §4.1、organizations.md §5） | **済み**。`ReliefSlice.advances`（人物 → 残り）。足すのは救済、減らすのは分配（O が `repayAdvance` を呼ぶ）。上限は救済の時の持分の評価額 |
| 5 | 町の時間給の中央値（直前 7 日）を出す元が無い。`wages7` は額だけ | **済み**。`labor.paid7` と `paidWork(state)`。`medianWage`（rules）に渡す。重みは働いた枠の数、日は勤務の始まった日 |
| 6 | 板寄せを通らない移転の**相手**が残らない（関係者の判定。organizations.md §6） | **済み**（型だけ。書くのは O）。`OrgsSlice.transfers`（90 日分・古い順）。Phase 0 で起きるのは持分の譲渡だけ。贈与を入れる時に広げる |
| 7 | 事業体の「在庫も資金も無い状態が 1 季節」を数える所が無い | **済み**（型だけ。書くのは O）。`Org.broke_since_day` |
| 8 | 票と分配の計算が `rules` に無い | **済み**。`voting.ts`（`tallyMotion`・`tallyElection`・`tallyCouncil`・`isTenthOfShares`）、`shares.ts`（`netWorth`・`holdingValue`・`unitFloorPrice`・`minIssuePrice`・`medianWage`・`wageNeedsApproval`）、前からある `payroll.ts`（`distributable`・`distribute`・`defaultPublicWorksBudget`） |

共通の口（全部**済み**。使い方は engine-impl.md §10）:

- **だれの名で動くか** `flows/shared/authority.ts` の `actFor`。`market.*` の payload に任意の `owner`（無ければ本人）。`job.*` は前からある `employer` で足りる。`actor` は事業体、`data.person` は行動した人物、数の予算は人物。
- **経営者の行動** `managerSeen`（`state/orgs.ts`）。市場と求人の命令から呼んでいる。`org.*` と `plan.*` の命令は O と P が呼ぶ。
- **賃金の承認** `mayOffer`・`mayWork` と `Org.approvals`。承認を書くのは O（`approve_interest` が可決した時。30 日有効、切れた物は捨てる）。
- **`recordActual`** 約定・緊急売り・放出・買い戻し・産出・農作業・建設から呼んでいる。`past7` へ移すのは P。
- **立替** `advanceFor`・`repayAdvance`。減らすのは O（`season.distribute`）。

創設の選任の総会は第 1 波の O へ移した。`org.deadline` の処理者が無いうちは期限を予定に入れられない（`kernel/tx.ts` が断る）ため。

## 第 1 波

書いてよいのは表のファイルと自分の試験だけ。

| 担当 | 書くファイル（`packages/engine/` から） | 出来事とコマンド | 主に読む所 |
|---|---|---|---|
| P 計画 | `src/state/plans.ts`・`src/flows/plans.ts`・`test/plans.test.ts` | `plan.set`・`plan.cancel`・`task.answer`、`plan.open`（計画のある人と事業体の分）、`guard.check`、`task.deadline`、`day.expire` の計画の注文 | time.md §5・§5.1・§5.2・§7・§9 |
| O 事業体 | `src/state/orgs.ts`・`src/flows/orgs.ts`・`test/orgs.test.ts` | `org.*`（議題・票・辞任・分配率・譲渡・増資・解散）、`org.deadline`、`season.distribute`、経営者の不在 | organizations.md §2〜§8・§10〜§12 |
| G 町 | `src/state/gov.ts`・`src/flows/gov.ts`・`test/gov.test.ts` | `gov.propose`・`gov.vote`、`gov.deadline`、`gov.law_effective`、`season.close_works`・`season.default_works`、地代、売上税 | economy §10・§11、authority.md §4.1〜§4.3、time.md §9「施行」 |

担当ごとの注意:

- **P**: `plan.open` は、計画の無い主体を数えるだけで何もしない。その分は第 2 波の代行が埋める（分岐に 1 行の注記）。計画から求人を出す前に `mayOffer` を呼ぶ。`pause_*` から戻る時は、残りの量と予算を検査し直す。暮らしのパンの買いは歯止めで止めない。
- **O**: 創設の選任の総会も O。`firstTown` で 3 つの事業体の総会を開く（期限は稼働時間で 30 時間後、名簿は持分の写し、候補は空、公開範囲は `org:<id>`）。この分だけ `src/flows/genesis.ts` と `test/genesis.test.ts` も書いてよい。議決権は開いた時の名簿。選任・解任だけ 2 回目は定足数なし、ただし賛成は全口数の 10% 以上。増資と解散は 3 分の 2 に加えて全口数の過半数。票は締切まで誰にも見せない（イベントの中身も）。町が設備を引き継ぐ所までを作り、その後の運転は第 2 波。
- **G**: 予算は、成立と同じ取引で親の予約にする。取れなければ不成立。救済の積立には触れない。町議は E3 では空なので、試験は `setOffice` で席を置いて確かめる。

全担当の決まり（E2 と同じ）:

1. 補助関数の名前と役目は engine-impl.md §9 のまま。ほかの区分の型は変えない。
2. 出来事の表と口（`module.ts`）は凍結。変えないと書けない時は、変えずに報告へ書く。
3. 計算は `@ai-nation/rules` を呼ぶ。無い物は報告する。
4. `index.ts` と `check-mutants.mjs` は自分の worktree で仮に直してよい。取り込みはリーダーがまとめる。
5. 自分の範囲の外の区分が無いと進まない所は作らず、報告に書く。黙って仮の値を置かない。
6. 仕様から決まらない時は、選んだ読み方と理由を報告に書く。
7. 試験は、規則ごとの例、`crashEverywhere`、`replayOnly`、断るコマンドが状態を変えないこと。封印した票や非公開の注文が、範囲の外のイベントに出ないことも確かめる。
8. 終わりの条件は `npm run check` が全合格、自分の壊し方の見逃し 0。commit しない。

報告の形: 書いたファイル／検査の数字／送る物／仕様の読み方／食い違い／文書の文案／`index.ts` と `check-mutants.mjs` の差分。

## 第 2 波

| 担当 | 書くファイル | 中身 | 主に読む所 |
|---|---|---|---|
| S 暮らしと事業の代行 | **済み**。`src/flows/shared/living.ts`・`src/flows/shared/proxy.ts`・`test/substitute.test.ts` | 個人の既定の暮らし（パンの買い、応募 3 つ）、事業体 3 種の代行計画、代行の求人の形、産出の時の売り注文、`fallback` での引き継ぎ | time.md §5.3、organizations.md §4 |
| T 町の代行 | `src/flows/shared/town.ts`・`test/town.test.ts` | 町の備え（救済用のパンの買い、放出の量、買い戻しの条件）、既定の公共事業の求人、町の暫定事業、救済の不足の議題。**議会が決めた施策の毎日の執行**: 食料補助の支払い、備蓄の買い入れ（G は予算の予約と終了だけを作った。`reserve_purchase` は ledger の `PARENT_PURPOSES` にも足す） | economy §4.1・§10、organizations.md §10 |
| リーダー | `test/time-spec.test.ts`・`test/season.test.ts` | time.md §10 の 14 件を番号つきで。全員が何もしない町を 1 季節回す | engine.md §7 |

- S と T は同じ `splitProxyWork`（rules）で求人を割る。割り方の差が出たら S に合わせる。
- 代行はその日の計画が無い時だけ、その日の分だけ動く。実績は計画と代行で共有する（`origin.step` の名前を同じにする）。
- 1 季節の試験で見る物: 台帳の和が発行額のまま、`day_rollover` の後に前日の計画の予約が 0、食べられなかった人の数。合格の線は決めず、数字を記録するだけにする（線は 0.10 の測り直しで決める）。

## E2 から送られた物の行き先

| 送られた物 | 行き先 |
|---|---|
| 創設の選任の総会 | O |
| 創設の人物は有権者として始まる | Phase 1（選挙と一緒に） |
| 組織の名での注文、150% の承認、報酬の中央値 | **済み**。町の名では、代行だけが動く（T） |
| `recordActual` | **済み**。`past7` へ移すのは P |
| 判断のタスク、照合されなかった理由の通知 | P |
| 地代、売上税 | G |
| 救済の不足の町への通知と議題 | T |
| 事業体の清算での `endWork(…, 'employer_gone')` | O |
| 早退（`finishShift(…, { cancel })`）・欠勤（`skipShift`）のコマンド | E3 の外（移動と場所の一覧ができてから） |
| 産出の時の売り注文を入れる所（実績は**済み**） | P（`flows/shared/work.ts` の `finishWork` の末尾。勤務の `origin` は生産まで届いている） |
| 季節の最終日は 20:00 に収穫。後に終わる農業の勤務は世話にならない | P と S（計画と代行で始まりの時刻を抑える） |
| 技能・能率・練習を産出に効かせる（今は全員 100%） | E5 |
| 町全体の腐敗の集計と公開範囲 | 観戦の集計と一緒に決める |
| 古いパンが便で着くと、次の 00:00 まで食べられる | 区画の間で財を送る段で決める |
| 設備・区画・建設を雇い主で引く索引 | 0.10 の負荷を測ってから |
| 議会の追加の放出 `council_kg`（今は 0。`decideRelease` の 1 行） | G |
| 町の備えのパンの買い注文（`reliefBreadBuy`、`plan.open`） | T |
| 持分のある人への救済の立替 | **済み**。回収は O |
| 譲渡・出資・市場の外の取引から `recordTransfer`、パンの譲渡から `recordBreadSold` | O |
| 品切れの人数を公開するか（今は非公開） | 観戦の集計と一緒に決める |

### E3 の後の段へ送る物

E3 が終わってこの文書を消す時は、残った行を次の計画へ移す。

- **輸入**: 輸入の枠の判定、行商人の買付予算の調整、緊急輸入の貿易収支の記録（経済 0.3）。
- **保管容量**: 収穫の時だけ見る。買い入れと産出では見ていない。収穫の前日に、容量を超える見込みを本人へ知らせる出来事が表に無い。
- **人物**: `DayFacts` の読み手（work・contacts・promises・moods・life・experience・needs・risk）。体の締めは仕様では `day.close`（`labor.capacity` より前）なので、`body.enabled` を入れる前に移す。死の後始末（勤務・契約・注文・区画・役職・相続・公表・救済の移転の記録）。場所の一覧（`isPlace`。無い間は `travel.*` が `PENDING`）、移動の制限と取消。人間が人格の段を選ぶ入力口。`town_travel_minutes` の下限を 1 に。1 人あたりの状態が平均 941 バイト（目安の 400 を超える）。
- **郵便**: 3 区画以上では、送り元ごとの最後の連番を読む手が store に要る。1 便に 1 資産だけ（移住で広げる）。返却を通しで見る試験は、人物と事業体を消すイベントの後。
- **町の代行（T から）**:
  - 町が自分の計画を持てるようになった時に、代行がその計画に譲る処理と、「計画の有無が交互の 3 日・`fallback`」の試験。
  - 新しい事業体の設立の議題と、定期の見直しの議題。
  - 求人は出した時にお金を予約しない。町が同じ日に多く払うと、救済の積立に食い込み得る。
  - 使い残した 1 日分の予算は、季節の終わりまで予約に残る。
  - 施策の注文を `market.change` で変えると、予算でなく町の口座から予約し直す。
  - 食料補助の `max_cash` は、予約中のお金も含めた残高で見ている。
  - 議決した `max_price` が値段の上限を超えていても、市場は受け付ける。
  - お金がごく少ない町（目安 90 NAT 未満）は、救済用のパンを買わない。
- **任期の終わり（Phase 1、選挙と一緒に）**: 席に着ける手続き（`setOffice`）を呼ぶ本体の処理がまだ無いので、`until_day` を見る所も無い。選挙を作る時に、満了日の次の `day_rollover` で席を外す（議案の提出・投票・議長の決定・求人・`gov:` の閲覧が一緒に止まる。authority.md §2・§4）。開いている議案にその人が入れた票をどう数えるかも決める（今の不変条件は、席の無い人の票を誤りにする）。
- **版（E4）**: `rules_version` は文字列を突き合わせるだけ。規則ファイルの中身と版が合っているかを host で確かめる。

## 取り込み（リーダー）

1 担当ずつ main へ写し、そのたびに `npm run check`。全部入ってから `npm run check:mutants`、VPNlinux でも両方。commit は担当ごとに分ける。worktree は `E:\wt-ai-nation\` に作り、それぞれで `npm ci`。
