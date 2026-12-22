# engine E2 の割り振り（2026-12-22）

E2（区分ごとの規則）を 2 つの波に分けて実装する。正は [engine.md](engine.md)・[time.md](time.md)・[economy-first-town.md](economy-first-town.md)。書き方は [engine-impl.md](engine-impl.md) §1。E2 が全部入ったらこの文書は消す。

- **第 1 波**: 状態のモジュールと、自分の区分だけで閉じる流れ。担当の間で待ち合わせが無いので並列。
- **第 2 波**: 区分をまたぐ流れ。第 1 波を main に取り込んでから始める。

## 第 1 波

書いてよいのは表のファイルと、自分の試験だけ。

| 担当 | 書くファイル（`packages/engine/` から） | 出来事とコマンド | 主に読む所 |
|---|---|---|---|
| A 市場 | `src/state/market.ts`・`src/flows/market.ts`・`test/market.test.ts` | 注文を出す・取り消す・変える。`market.apply_changes`・`market.batch`（`bread_emergency` 以外の 5 市場）・`day.stats`・`peddler.refill` | engine.md §3.1・§4、time.md §4、経済 §6・§7 |
| B 労働と生産 | `src/state/labor.ts`・`src/state/production.ts`・`src/flows/labor.ts`・`src/flows/production.ts`・`test/labor.test.ts`・`test/production.test.ts` | 求人・応募・契約のコマンド。`labor.batch`・`labor.capacity`・`shift.start`・`shift.end`（働いた枠・賃金・税まで）・`construct.start`・`construct.end` | engine.md §3.2・§4、time.md §8.1・§9、経済 §5・§8 |
| C 農業と救済の状態 | `src/state/land.ts`・`src/state/relief.ts`・`src/flows/farming.ts`・`test/farming.test.ts`・`test/relief.test.ts` | `season.roll`・`crop.harvest`。救済は状態と補助関数だけ（流れは第 2 波） | time.md §8、経済 §4.1・§5 |
| D 郵便 | `src/state/mail.ts`・`src/flows/mail.ts`・`test/mail.test.ts` | 便のコマンド | engine.md §5・§6 |
| E 人物 | `src/state/social.ts`・`src/state/people.ts`・`src/kernel/slices/people.ts`・`src/flows/persons.ts`・`test/persons.test.ts` | `day.person`・`travel.start`・`travel.end`・`person.travel` のコマンド。スイッチ 3 つは切のまま | engine.md §3 の `day.person`、human-model.md・human-model-impl.md |

全担当の決まり:

1. 補助関数の名前と役目は engine-impl.md §9 のまま。自分の区分の型は足してよい。ほかの区分の型は変えない。`people.ts` を書いてよいのは E だけ。
2. 出来事の表（`occurrence-table.ts`）と口（`module.ts`）は凍結。変えないと書けない時は、変えずに報告へ書く。
3. 規則の計算は `@ai-nation/rules` にある物を呼ぶ。同じ計算を engine に書き直さない。無い物は報告する。
4. `src/index.ts` には自分の worktree で仮に登録してよい（自分の分を `PENDING`・`OWNERLESS` から消す）。`check-mutants.mjs` の壊し方も同じ。取り込みの時はリーダーがまとめる。
5. 町・組織・土地・設備など、まだ創設に無い物が要る時は、試験の中で用意する。`flows/genesis.ts` は変えない。
6. ほかの担当の区分を読み書きしないと進まない所（産出の先、売り注文、救済の配り）は作らず、第 2 波へ送る物として報告に書く。黙って仮の値を置かない。
7. 仕様どうしが食い違う時、仕様から決まらない時は、選んだ読み方と理由を報告に書く。
8. 試験は、規則ごとの例、`crashEverywhere`（どの取引で止まっても同じ結果）、`replayOnly`、断るコマンドが状態を変えないこと、の 4 種を必ず入れる。
9. 終わりの条件は、自分の worktree で `npm run check` が全合格、`npm run check:mutants` が見逃し 0。commit しない。

報告の形: 書いたファイル／検査の結果（数字）／第 2 波へ送る物／仕様の読み方で決めた事／`index.ts` と `check-mutants.mjs` の差分の要点。

A への補足: `market.batch` の `bread_emergency` は、第 2 波まで何もしない。その分岐に「第 2 波で入れる」と 1 行の注記を置き、報告にも書く。

### worktree

- 置き場は `E:\wt-ai-nation\<a〜e>`、元は main。それぞれで `npm ci` を流す。
- main の `node_modules` をつなぐのは禁止。`@ai-nation/*` がリンクなので、main のソースを試験してしまう。
- 使い終わったら `git worktree remove`。

## 第 2 波

取り込みの後、次の順に進める。1 が済めば 2〜4 は並列にできる。

1. （済）創設に町・土地・設備・組織・行商人の口座を足す（`flows/genesis.ts`、経済 §12）。試験は harness の `townBody()` で規則どおりの町を作れる。
2. `shift.end` から先: 産出・世話・種まき・売り注文、設備の稼働（B と C の間）。
3. needs の残り: `relief.assess`、食事の時の再判定、`day.close` の返却、`bread_emergency` の板寄せと `grantRation`。
4. `flows/spoilage.ts`: `day.spoil`。結び付いた予約と注文を `shrinkOrders` で同じ取引で減らす。空になったロットは `retire`（engine-impl.md §12）。パンが腐るので、needs と runtime の試験の期待値が変わる。

`day.expire` の持ち主は `plans`（E3）だが、注文の期限が無いと板寄せの試験が閉じない。第 2 波で `flows/plans.ts` を作り、`day.expire` だけ先に置く。

## 第 1 波から送られた物

第 1 波（5 担当）が、範囲の外だったので作らなかった物。第 2 波で入れる物と、その後の段の物に分ける。

### 第 2 波で入れる

- **勤務と産出**: `shift.start` は `startShift` の後で `startRun`（先に `roomOf` と `bakingWheat` を見る）。`shift.end` は `settleShift(…, made)` の `made` の中で産出する（`produceDay` → `finishRun`、`sow`・`tend`、`advanceConstruction`、`recordActual`、売り注文）。`sow`・`tend` の `day` には勤務の始まった日を渡す。流れは `flows/shared/` を通す。
- **勤務の中断**: 早退は `{ cancel: [s.no] }`、欠勤は `skipShift(…, 'absent')`、事業体の清算と離脱は `endWork(…, 'employer_gone')`。呼ぶ所がまだ無い。
- **救済**: `relief.assess` から `openReliefDay`。食事は `ate` の後で `useRation`。`day.close` は `returnRations` → `closeReliefDay` → `dropTransfers` の順。
- **市場**: `market.batch` の `bread_emergency` と `wheat_buyback` は何もしない。前者は `grantRation`（payer は `person`）と注文の予約の始末、後者は `buyBackWheat(ctx, terms)` をつなぐ。`day.expire` から `closeOrders`、`day.spoil` から `shrinkOrders`、放出の量を決める流れから `setRelease`。
- **腐敗**: 市場へ出す予約（`hold`）と、輸送中のロットの分も数える。

### E3 以降

- **組織と町**: 創設の選任の総会（`openMeeting`）、「創設の人物は有権者として始まる」（authority.md §5.3）、地代の徴収（今は 0。季節の最初の日）、組織・町の名での注文（権限）、売上税、`plans.recordActual`、報酬の中央値と 150% の承認（organizations.md §6。今は `manager_pay_cap` が未設定なら経営者は自社で働けない）、判断のタスク、照合されなかった理由の通知、救済の不足の町への通知と議題への掲載。
- **輸入**: 輸入の枠の判定、行商人の買付予算の調整。
- **保管容量**: 収穫の時だけ見る。買い入れと産出では見ていない。収穫の前日に、容量を超える見込みを本人へ知らせる出来事が表に無い。
- **人物**: `DayFacts` の読み手（work・contacts・promises・moods・life・experience・needs・risk）。体の締めは仕様では `day.close`（`labor.capacity` より前）なので、`body.enabled` を入れる前に移す。死の後始末（勤務・契約・注文・区画・役職・相続・公表・救済の移転の記録）。場所の一覧（`isPlace`。無い間は `travel.*` が `PENDING`）、移動の制限と取消。人間が人格の段を選ぶ入力口。`town_travel_minutes` の下限を 1 に。1 人あたりの状態が平均 941 バイト（目安の 400 を超える）。
- **郵便**: 3 区画以上では、送り元ごとの最後の連番を読む手が store に要る。1 便に 1 資産だけ（移住で広げる）。返却を通しで見る試験は、人物と事業体を消すイベントの後。
- **版（E4）**: `rules_version` は文字列を突き合わせるだけ。規則ファイルの中身と版が合っているかを host で確かめる。

## 取り込み（リーダー）

1 担当ずつ main へ写し、そのたびに `npm run check`。全部入ってから `npm run check:mutants`、VPNlinux でも両方。commit は担当ごとに分ける。
