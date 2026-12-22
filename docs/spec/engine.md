# 仕様: エンジンの核（区画の状態・モジュール・出来事の表・コマンドの流れ）

- 版: 0.2.2 草案（2026-12-22）。0.2.2: 総会の期限 `org.deadline` を足した。空の区分は `slices/` の `emptyX()`。持ち主のまだ無い区分は名前を挙げる。0.2.1: 区分 `social` と出来事 `day.person` を追加（人物の数字）。0.2: Codex の点検 12 件を反映（状態の持ち主と処理の流れを層で分ける、再開は鍵で選ぶ、便の受領確認、小さな板寄せの条件、契約の終わり、救済の枠の一元化、季節末の順番、計画の実績の持ち主）
- 関係: ADR-0014（構成の決定。食い違ったら ADR が正）・ADR-0013（区画と便）・ADR-0005（抽選のキー）・spec/time.md（順位と定時の処理）・spec/economy-first-town.md・spec/organizations.md・spec/authority.md・spec/core-contracts.md
- この文書の役目: `packages/engine` を複数の担当で同時に作れるように、共有する型・持ち主・順番を先に決める。規則の数字と式は書かない（各仕様と `packages/rules`）。

## 1. 状態 `ShardState`
プレーンなデータだけ（ADR-0014 §2）。最上位の区分ごとに**持ち主のモジュールが 1 つ**あり、区分を変えるのは持ち主のイベントの適用だけ。

| 区分 | 持ち主 | 中身 |
|---|---|---|
| `world` | `kernel` | `world_id`・`shard_id`・`rules_version`・抽選の種 |
| `progress` | `kernel` | ADR-0014 §4 の進行の位置 |
| `ids` | `kernel` | 種類ごとの次の連番（`allocateId` / `advanceId`） |
| `schedule` | `kernel` | `next_no` と、予定の一覧 `{ no, at, rank, group, kind, ref }` |
| `quota` | `kernel` | 人物ごとの、その日に使った行動・発言の数 |
| `ledger` | `ledger` パッケージ | 口座・残高・予約 |
| `people` | `people` | 人物・Binding・所在・体・技能・人格・価値観・気分・欲求・満足の出来事（spec/human-model.md §10）・空腹・食事の時刻・その日の食事 |
| `social` | `social` | 人物ごとの関係の一覧（向きあり・150 本まで。家族は別の一覧）と、約束を守った・破った数（human-model §7） |
| `orgs` | `orgs` | 事業体・持分・経営者・会議と投票 |
| `gov` | `gov` | 町・役職・法・税率・議案・公共事業の議決 |
| `land` | `farming` | 区画（土地）・作物・世話の枠・季節の天候 |
| `market` | `market` | 注文・置き換えの予定・1 日の統計・前回価格・参考価格・行商人の残り |
| `labor` | `labor` | 求人・応募・雇用契約・勤務・未払いの賃金・人物ごとのその日の労働枠・直前 7 日の賃金所得（日ごとの合計） |
| `production` | `production` | 進行中の生産・建設・設備 |
| `plans` | `plans` | 継続計画・歯止めの状態・代行計画・判断タスク・**主体ごとの日次の実績**（§2.2） |
| `relief` | `relief` | 前日と今日の救済の記録・取り置き・不足・**その日のパンの配給の台帳**（緊急輸入の残り枠と、救済か緊急の売りで 1 個を受けた人。§3.2）・品切れで買えなかった人・パンを売った人・直近 7 日の救済の人数・直前 90 日に他へ移した資産（人物ごと・日ごとの合計） |
| `mail` | `mail` | 資産を載せて送り、結果がまだ来ていない便。送り先ごとの次の連番。送り元ごとの受け取り済みの連番 |

- 一覧は `Record<ID, 値>`。回す時は `compareId` で並べる。値の中の配列は、並びに意味がある時だけ配列にする。
- 状態に**入れない**物: 元の歴史（イベントに残る）、`derived` の索引、終わって参照されなくなった注文・契約・タスク。終わった物を消す時点は持ち主のイベントで決める（注文は閉じた時、契約と勤務は賃金の支払いが済んだ日の `day.close`、タスクは閉じて 1 日後の `day.close`）。
- 抽選の種は状態とスナップショットに入るが、**公開の範囲には出さない**（time.md §9。§6）。

## 2. モジュールの口

```ts
/** Owns one slice of the state and every event type that changes it. */
interface StateModule<K extends ModuleSlice> {
  slice: K;                      // its empty value is emptyX() in kernel/slices/
  /** Event type with version ('market.batch_cleared@1') -> pure mutation of the own slice. */
  appliers: Record<string, (own: ShardState[K], event: EventEnvelope, all: Readonly<ShardState>) => void>;
  /** Rebuild indexes from state (after restore); appliers keep them current. */
  derive(state: Readonly<ShardState>): ModuleIndexes[K];  // null = no index
  /** Throws nothing; returns a list of broken invariants. */
  invariants(state: Readonly<ShardState>): string[];
}

/** Decision code. May combine several state modules in one transaction. */
interface Flow {
  name: string;
  occurrences: Record<string, (ctx: Ctx, occ: Occurrence) => void>;
  commands: Record<string, CommandHandler>;  // check, then run
}

interface Ctx {
  readonly state: Readonly<ShardState>;
  readonly derived: Derived;
  readonly rules: RulesConfig;
  readonly now: number;          // game minute
  readonly key: OccurrenceKey;   // (minute, rank, group, no); rank 10 for commands
  emit(event: NewEvent): void;   // append + apply at once
  peek(prefix: IdPrefix, offset?: number): string;  // candidate id, no state change
  rng(purpose: string, ...keys: string[]): Prng;    // fixed key, ADR-0005
}
```

- `emit` は次の順に動く: ①型の登録と範囲（`visibility`）の検査 ②`alloc` の適用（連番が続くこと）③`sched` の適用（予定の追加・取り消し・済み）④`ledger` の適用 ⑤持ち主の適用関数 ⑥`derived` の更新。どれかが失敗したら例外を投げ、区画を止める（ADR-0014 §3）。
- `emit` の後の `ctx.state` は**適用した後**の状態。同じ取引の中で続けて判断できる。
- 適用関数は、自分の区分だけを変える。`all` はほかの区分を読むための物で、規則の計算には使わない。
- イベントの型の持ち主は 1 つの状態のモジュール。持ち主は、そのイベントを出す**補助関数**（例 `labor.endContract(ctx, id, reason)`、`market.shrinkOrders(ctx, …)`）を公開する。型の文字列を、ほかの所が直接 `emit` しない（登録の表で持ち主を検査し、試験で落とす）。
- 台帳の操作（`ledger: LedgerOp[]`）はどのイベントにも付けられる。残高を変えるのは台帳の適用だけ。

### 2.1 層（輪を作らない）
| 層 | 置き場 | 使ってよい物 |
|---|---|---|
| 1 `kernel` | `src/kernel/` | core・ledger・rules |
| 2 読み取り | `src/views/<区分>.ts` | 状態の型だけ（純関数） |
| 3 状態のモジュール | `src/state/<区分>.ts` | 1・2。**ほかの状態のモジュールは使わない** |
| 4 流れ | `src/flows/<名前>.ts` | 1〜3 のすべて。**ほかの流れは使わない**（共通の部分は 3 の補助関数か `src/flows/shared/` に置く） |
| 5 組み立て | `src/index.ts` | すべて |

- 区分をまたぐ仕事（勤務の終わり = 勤務＋産出＋賃金＋売り注文、食事 = 食べる＋救済＋予約、腐敗 = 在庫＋注文の縮小、公共事業 = 予算＋求人）は 4 の流れが 1 つの取引の中で補助関数を順に呼ぶ。3 どうしは呼び合わないので、輪はできない。
- import の向きは `scripts/` の検査で見る（`check` に足す）。

### 2.2 担当の間で共有する決まり
- **計画との結び付き**: 計画や代行計画から生まれた注文・勤務・生産は `origin: { owner, step, day } | null` を持つ（`step` は `buy:bread`・`sell:wheat`・`produce:bake_bread` のように、財・レシピまでの名前。計画の版や ID ではない）。
- **日次の実績** `plans.actual[owner][step][day]` = その日の約定（産出）の量と金額。`day` は `origin.day`（計画がその量を出した日）なので、日をまたぐ勤務も始まりの日に数える。産出は金額 0。農作業は世話に使えた枠、建設は工事に使えた枠を量とする。手で出した物（`origin` が null）は数えない。持ち主は `plans`。約定・産出を確定する流れが、同じ取引で `plans.recordActual(ctx, origin, qty, amt)` を呼ぶ。鍵が主体と手順なので、計画の差し替え・代行への切り替え・注文の削除の後も、その日の量は引き継がれる。出ている量は `market` の今の注文から読む（二重に持たない）。`plan.open` が、今日より前の日の分を `past7` へ移す。
- **資産の移転の記録** `relief.recordTransfer(ctx, person, value)`: 無償の移転・出資・市場の外の取引・持分の譲渡を確定する流れが呼ぶ（経済 §4.1 の 3）。91 日目に `day.close` で捨てる。
- **賃金の記録** `labor.wages7`: 勤務の終わりの賃金のイベントの適用で足し、8 日目に捨てる。時間給の中央値の元 `labor.paid7`（日 → 時間給 → 働いた枠）も同じ。
- **予定**: `sched: { add?, done?, cancel? }` を、`ledger`・`alloc` と並ぶイベントの共通の項目にする。予定された出来事の処理は、**必ず 1 つ以上のイベントを出し、その最初のイベントに自分の `done` を載せる**（イベント 0 個で終わってよいのは定時の処理だけ）。

## 3. 出来事の表
同じゲーム分の中の順番は `(順位, 組, 番号)`。組はこの表で固定する。engine の 1 つのファイル `occurrence-table.ts` に置き、試験で time.md §2 の順位と突き合わせる。
**定時**はこの表の周期から、**予定**は状態の `schedule` から来る。同じ順位では定時の組が先。表の「流れ」は判断の処理を書く担当。

| 順位 | 組 | 種類 | 定時/予定 | 流れ | 中身 |
|---:|---:|---|---|---|---|
| 1 | 10 | `day.expire` | 定時（日） | `plans` | 前日の計画の今日の注文と行商人の注文の残りを取り消して予約を放す。期限の来た計画・注文を閉じる。雇用契約には何もしない（§3.2） |
| 1 | 20 | `gov.law_effective` | 定時（日） | `gov` | その日が施行日の法・税率・地代の発効 |
| 1 | 50 | `task.deadline`・`gov.deadline`・`org.deadline` | 予定 | `plans`・`gov`・`orgs` | 稼働時間で数える期限（`clock.advance` の開始で `to` の時刻に入る） |
| 2 | 50 | `shift.end` | 予定 | `labor` | 働いた枠の確定・生産の産出・賃金と税 |
| 2 | 51 | `travel.end` | 予定 | `people` | 到着 |
| 2 | 52 | `construct.end` | 予定 | `production` | 建設の完了 |
| 2 | 53 | `crop.harvest` | 予定（季節の最終日 20:00） | `farming` | 収穫・種の取り置き |
| 3 | 10 | `day.close` | 定時（日） | `needs` | 前日の hunger の判定。取り置きと緊急の売りの食べ残しの返却。前日の救済・不足・品切れの数を確定して「前日」に写し、今日の分を空にする |
| 3 | 11 | `day.spoil` | 定時（日） | `spoilage` | 腐敗（結び付いた予約と注文を同じ取引で減らす）。輸送中の物は減らさず、着いた後か戻った後の最初の `day.spoil` で腐る |
| 3 | 12 | `day.stats` | 定時（日） | `market` | 前日の市場の統計を締める |
| 3 | 13 | `day.quota` | 定時（日） | `kernel` | 行動・発言の数を 0 に戻す |
| 3 | 14 | `season.roll` | 定時（季節の最初の日） | `farming` | 季節の切り替え。年初は天候の決定（公開の範囲は経済の仕様） |
| 3 | 15 | `labor.capacity` | 定時（日） | `labor` | 新しい hunger からその日の労働枠を決め、入らない勤務を遅い物から短くする・取りやめる（賃金の予約も合わせる） |
| 3 | 16 | `day.person` | 定時（日） | `persons` | 前日の技能の練習・気分・欲求・関係・約束。体の 1 年の節目なら人格の変化。スイッチが入っていれば死の抽選。人物の番号順に 256 人ずつの塊に分け、塊の番号を「番号」に使う（human-model §10） |
| 3 | 20 | `season.distribute` | 定時（季節の最終日 22:00） | `orgs` | 事業体の分配 |
| 4 | 10 | `relief.assess` | 定時（日） | `needs` | 最後の救済の判定と取り置き（経済 §4.1）。順位 4 の最初 |
| 4 | 11 | `plan.open` | 定時（日） | `plans` | 今日の注文と今日の予定。代行計画も同じ |
| 4 | 12 | `peddler.refill` | 定時（6 時間） | `market` | 行商人の補充。財ごとに「その日の約定の累計＋出ている注文 ≤ 1 日の上限」の中で、その回の分を足す |
| 4 | 20 | `season.close_works` | 定時（季節の最終日 22:00） | `gov` | 終わる季節の公共事業の予算を `close` して残りを放す（続いている勤務の子の予約は残る） |
| 4 | 21 | `season.default_works` | 定時（季節の最終日 22:00） | `gov` | 次の季節の既定の公共事業の予約（経済 §10） |
| 5 | 5 | `market.apply_changes` | 定時（60 分） | `market` | 受け付け済みの取消・変更を効かせる（全部の板寄せより前） |
| 5 | 10〜60 | `market.batch` | 定時（60 分。条件は §3.1） | `market` | 市場 1 つの板寄せ。`wheat_buyback`=10・`wheat_release`=20・`wheat`=30・`bread`=40・`bread_emergency`=50・`material`=60 |
| 6 | 10 | `labor.batch` | 定時（60 分・ずれ 30） | `labor` | 求人と応募の照合 |
| 7 | 50 | `person.meal` | 予定（人ごと） | `needs` | 食事。食べる物が無ければ救済の再判定（経済 §4.1） |
| 8 | 10 | `guard.check` | 定時（60 分・ずれ 45） | `plans` | 歯止め・判断タスク |
| 9 | 50 | `shift.start` | 予定 | `labor` | 出勤の確認・賃金と投入の予約 |
| 9 | 51 | `travel.start` | 予定 | `people` | 出発 |
| 9 | 52 | `construct.start` | 予定 | `production` | 建設の開始 |
| 10 | — | （コマンド） | — | — | 出来事ではない。入力 1 件 |

- `day_rollover`（time.md §3）は 1 つの取引にせず、上の `day.*`・`gov.law_effective`・`relief.assess`・`plan.open` に分ける。1 つの取引の大きさを抑え、途中で止まっても続きから再開できる。
- 1 つの組の中の仕事は 1 取引。3,000 人の区画で `plan.open` が 1 取引に収まらない時（0.10 で測る）は、番号の欄を人物の 256 人ごとの塊の番号に使って分ける。順番の鍵の形は変えない。
- **次の出来事の選び方**: 定時の表と予定の列を合わせた中から、**鍵 `(ゲーム分, 順位, 組, 番号)` が `last` より大きい最小の物**を選ぶ。ゲーム分だけで「済んだ時刻より後」を選ばない（00:00 の `day.close` の直後に止まった時、同じ分の腐敗・救済・板寄せを飛ばす）。core の `occurrencesBetween` は分の単位でしか見ないので、エンジンでは使わない。
- 何もすることが無い定時の処理（求人の無い `labor.batch` など）は、イベント 0 個の取引になり、進行の位置だけが進む。取引の記録（`tx_no`・鍵・進行の位置）は 1 つずつ残す。host がまとめてよいのは **SQLite への書き込みの回数だけ**（続く数個の取引を 1 回の確定で書く）。確定の前に、入力の完了や結果を外へ知らせない。
- 予定の追加は `kernel` の補助関数 `schedule(ctx, {at, kind, ref})`。**鍵が今の出来事の鍵より大きくない予定は作れない**（作ろうとしたら例外 = 不具合）。「過ぎていれば次の機会に回す」（time.md §2-4）は、作る側が `nextOpportunity` で時刻を決めてから呼ぶ。
- 予定は持ち主の対象（`ref`）が消えた・変わった時に、持ち主が取り消す。処理の時に対象が無ければ不具合として止める（黙って飛ばさない）。
- 完了した `clock.advance` は、進行の位置の `last` を `(target, 11, 0, 0)` に置く。同じ時刻の `advance` がもう一度来ても、出来事を二重に処理しない。世界の始まりだけ `last = null` で、最初の `advance` が時刻 0 の定時の処理を行う。
- **同じ `to` の `advance` で稼働時間の期限が来た時**: その時刻の順位 1 はもう過ぎているので、期限の予定は次のゲーム分（`to + 1`）の順位 1 に置く。閉じるのは 1 分遅れるが、回答を受け付けるかどうかは予定ではなく**稼働時間と期限の比較**で決める（期限を過ぎた回答は `DEADLINE_PASSED`）。

### 3.1 板寄せの条件
| 市場 | 開く時 |
|---|---|
| `wheat`・`bread`・`material` | 毎時 |
| `wheat_buyback` | 収穫のあった季節の最終日の 21:00 だけ |
| `wheat_release` | その日の放出の残りがある時（毎時） |
| `bread_emergency` | 直前の `bread` の後に町内のパンの売りが残っていない時（毎時）。緊急輸入の枠が無ければ何も売らない |

- 開かない時刻には取引を作らない（表から出来事を並べる時に、状態を見て除く。条件は**その組の番が来た時点**の状態で見る）。
- どの板寄せも、始めに参加できる注文を同じ関数で選ぶ: 受付のゲーム時刻が板寄せの時刻より前・閉じていない・残りと予約の残りが 1 以上。

### 3.2 日替わりと季節末の細則
- **時刻 0**: 前日が無いので、`day.close`・`day.spoil`・`day.stats` は何もしない（食べていない扱いにしない）。`relief.assess`・`plan.open`・`peddler.refill` は行う。
- **日をまたぐ勤務**: 勤務は**始まった日**の物。00:00 に終わる勤務・またぐ勤務があるので、終わりの日から後の勤務は作らず、最後の勤務の精算が済んだ取引で契約を閉じる。勤務の無い契約は残らない（最後の勤務の精算か取りやめが契約を閉じる）ので、`day.expire` は契約に何もしない。
- **1 人 1 日 1 個の配給**: 救済の取り置き・食事の時の再判定・緊急の売りは、すべて `relief.grantRation(ctx, person, source)` を通す。ここだけが「その人がその日に受けたか」と「緊急輸入の残り枠」を見て、減らす。
- **季節の最終日**: 世話・種まきの勤務は 20:00 までに終わる物だけを作る（20:00 ちょうどに終わる勤務は、同じ分の収穫より先に確定する）。順番は 20:00 収穫 → 21:00 買い戻し → 22:00 分配 → 終わる季節の予算を放す → 次の季節の予算を取る。

## 4. コマンドの流れ
1. 受付口（host）が、契約の検査・本人の確認・`action_id` の重複の判定を済ませて入力の列に書く（ADR-0014 §4）。エンジンに届く形は `{ input_no, binding_id, person_id, envelope }`。
2. `kernel`: Binding が今も有効か → 行動の数 `cost`（1 つのコマンドに操作が n 個なら n）が残りに収まるか。収まらなければ `QUOTA_EXCEEDED`。
3. モジュールの `check(ctx, cmd)`: 権限・存在・状態・期限・版・資金を**状態を変えずに**すべて調べ、実行に要る値を返す。
4. `run(ctx, checked)`: イベントを出す。ここで断ることはできない（断る理由が見つかったら `check` の不具合）。
5. 最後に `command.handled@1` を 1 つ出す。受理なら結果の要約（作った ID・予約した額・参加する板寄せの ID）、拒否なら `code` と `detail`。範囲は `self:<人物>`。

- **全部か無し**: 1 つのコマンドの中の操作は、すべて通るか、すべて断るか。一部だけ通すことはしない。`check` は、操作の順に**仮の写し**へ当てはめながら調べる。写しは、台帳の「試し」（残高と予約）と、注文・置き換えの予定・その板寄せに向けた手の回数・売り買いの向き・勤務の時間割の変わった所だけを重ねた物（状態は変えない）。`run` が出すイベントは、写しに当てはめた物と同じになる。
- **取消で空く資金は、その場では使えない**。取消は次の板寄せの直前に効き、予約はそこで放れる（time.md §4）。空いた資金で出し直したい時は、取消と新規ではなく `market.replace` を使う（元の予約を引き継ぐ）。
- 事業体・町の名で行動する時は `actor` に事業体や町、`cause.id` に `action_id`、`data.by` に行動した人物を書く。数の予算は人物から引く（time.md §6）。
- 拒否したコマンドも `cost` 1 で数える。Binding が無効な時は、どの人物の予算からも引かない（その人物の行動ではない）。`command.handled` の範囲は `admin`。

| 種類 | 持ち主 | Phase 0 で作る物 |
|---|---|---|
| `market.place`・`market.replace`・`market.cancel` | `market` | ○ |
| `plan.set`・`plan.cancel` | `plans` | ○ |
| `job.offer`・`job.withdraw`・`job.apply`・`job.unapply`・`job.quit`・`job.dismiss` | `labor` | ○ |
| `task.answer` | `plans` | ○ |
| `person.set_meal_time`・`person.eat`・`person.travel` | `people` | ○（移動は町の中だけなので形だけ） |
| `org.*`（設立・増資・分配率・会議・投票・経営者） | `orgs` | ○（organizations.md の範囲） |
| `gov.*`（議案・投票・役職） | `gov` | 議案と投票の形だけ。政治の仕組みは Phase 1 |
| `talk.*`（発言） | `talk` | Phase 1 |

## 5. 便（区画をまたぐ仕事）
- **発送**: `mail.sent@1`（便の ID・送り先の区画・種類・中身・`transit` へ移した台帳の操作）。便の ID は `<送り元>:<送り先>:<連番>`。連番は（送り元, 送り先）の組ごとに 1 から欠番なし。資産を載せた便も、下の `receipt` も同じ連番を使う。
- **運び手（host）**: 送り元の確定済みのイベントの記録が outbox そのもの。送り先の入力の列に最後に入った連番を**送り先の保存から**読み、その次から順に足す（一意制約で、何度足しても 1 回）。届いたかどうかは送り先の入力の列だけで分かるので、`receipt` にも同じ仕組みがそのまま効き、確認の確認は要らない。運び手の進み具合を別に保存しない。
- 送り元の古いイベントを退避してよいのは、`mail.sent` が全部の送り先の入力の列に入った後だけ。
- **受け取り**: 入力 1 件 = 1 取引。`mail.delivered@1`（適用した）か `mail.rejected@1`（断った。理由つき）を出し、資産の便なら同じ取引で相手へ `receipt` の便（元の便の ID・結果・資産・額）を出す。`receipt` への `receipt` は出さない。
- **精算**: 送り元は `receipt` を、状態にある「結果待ちの便」と ID・送り先・資産・額で突き合わせ、`mail.settled@1`（`transit` → `ext:clearing`）か `mail.returned@1`（`transit` → 本人）を 1 回だけ出して、結果待ちから消す。突き合わない物は不具合として止める。
- 送り元で資産を出した人物・事業体が、返る前に無くなっていたら、返す先は町（相続の仕組みは人口動態の段で決める）。
- 送り先の区画が止まっている間、便は送り元の `transit` に留まる（消えも増えもしない）。長く続く時に期限で返す仕組みは作らない（届いた後に返すと二重になるため）。
- 便が着く時刻: Phase 0 は「受け取った入力の時刻」。距離による所要時間（物資の輸送）は地域の仕様で、受け取り側の予定された出来事として足す。

## 6. 創設と公開の範囲
- 創設は入力 1 件（`genesis`）= 1 取引。`world.founded@1`（公開: 世界の ID・区画・規則の版・人数・初期の配分の一覧）と `world.seeded@1`（`admin`: 抽選の種）を分ける。初期の人物・事業体・区画・在庫・現金・法は、それぞれの持ち主の型のイベントを順に出す（`person.created@1` など。原因は `genesis`）。
- 公開の流れに出す時、host はイベントの `visibility` で絞る。`seq` に欠番ができるのはそのままにする（隠した物があると分かるだけで、中身は分からない）。種・注文の中身・置き換えの予定は公開しない（time.md §4・§9）。
- 状態のスナップショットを外へ出す時も同じ絞りをかける。スナップショットの原本は公開しない。

## 7. ハッシュ・検査・試験
- 状態ハッシュは、`day.close` の取引の後・スナップショット・停止の時に取る（毎取引では取らない。0.10 で時間を測って間隔を決める）。
- 不変条件: 台帳（ADR-0014 §5）＋各モジュールの `invariants`。本番は順位 4 の最後の組が済んだ後に 1 日 1 回、試験は毎取引。壊れていたら区画を止め、最後の正しいスナップショットからの再生で場所を絞る。
- 各モジュールが必ず持つ不変条件:
  | 持ち主 | 不変条件 |
  |---|---|
  | `kernel` | 予定の番号は一意で `next_no` より小さい。予定の鍵はすべて `last` より後。予定の `ref` がすべて存在する |
  | `market` | 注文の残り × 指値（買い）・残り（売り）= その注文の予約の残りの合計。同じ主体の同じ板寄せは一方向 |
  | `labor` | 契約の勤務の予定は 1 日に 1 つ以下。人物の勤務の時間が重ならない。1 日の労働枠の上限 |
  | `relief` | 取り置いた物資 = 未食の対象者の数 × 1 個。`day.close` の後に 0。その日の緊急輸入の合計 ≤ 枠 |
  | `people` | 1 日の食事は 1 個以下。食事の予定が人物ごとにちょうど 1 つ |
  | `farming` | 作物の世話の枠 ≤ 上限。作付けの面積 ≤ 区画の面積 |
  | `mail` | `transit` の残高 = 結果待ちの便の額の合計 |
  | `plans` | `origin` のある注文・勤務・生産の手順の名前が、決まった形に合う。その日の実績＋出ている量 ≤ その日の上限 |
- 共通の試験の道具 `packages/engine/test/harness.ts`:
  - `run(inputs, opts)`: 入力の列を最後まで回し、取引ごとに不変条件を調べる。
  - `crashEverywhere(inputs)`: すべての取引の境目（同じゲーム分の途中を含む）で状態を捨てて復元し、止めなかった時と、イベントの並び・ハッシュを比べる（time.md §10 の 3）。
  - `replayOnly(events)`: 判断を通さず適用だけで同じ状態になること。
  - `advanceShapes(inputs)`: 1 分ずつ・1 時間ずつ・一気の 3 通り（同 2）。
- time.md §10 の 14 件は、`harness` を使って番号をつけた試験として置く。

## 8. 作る順番と分担
| 段 | 中身 | 前提 |
|---|---|---|
| E0 | `ledger`（操作・検査）、`store`（入力の列・取引・スナップショット） | core（済） |
| E1 | `kernel`: 状態・`emit`・出来事の表・`processNext`・コマンドの入口・`harness`。見本のモジュール 1 つ（`people` の食事） | E0 の `ledger` |
| E2（並列） | `market`／`labor`＋`production`／`needs`（食事・救済・腐敗）／`farming`／`mail`／`persons`（体・技能・人格・関係。スイッチは切ったまま載せる）。それぞれ状態のモジュールと流れの両方 | E1 の口が固まってから。状態の型と補助関数の名前は E1 で全区分の分を先に置く。各担当は自分のファイルと試験だけを書く |
| E3（済） | `plans`（継続計画・代行計画・歯止め・タスク）、`orgs`、`gov` の最小 | E2 |
| E4 | `host`（受付口・スケジューラ・便の運び手・復元）、`scripted`（台本 360 日） | E3 |

- E1 が済んだら、口（§2）と出来事の表（§3）は凍結する。変える時は 1 人（この案件のリーダー）が全モジュールの試験を回してから変える。

## 9. 未決
- 行商人の買付予算の調整式（経済の仕様）。
- 照合の速さ: 1,000 人・1,000 勤務の区画で `labor.batch` が何 ms か（E2 で測る）。
- 死亡の時の勤務・予約・契約・役職・財産の始末（相続を決める時に書く。`day.person` の死の抽選はそれまで切っておく）。
