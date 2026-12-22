# 仕様: core 契約（コマンド・イベント・エラー）

- 版: 0.3 草案（2026-12-22）。0.3: ADR-0014 に合わせた（受付票 `AcceptReceipt`・コマンドのハッシュ・状態の符号化・予約の接頭辞 `hld_`）。0.2: 区画（ADR-0013）。イベントに `shard_id`、`seq` は区画の中の連番、ID に区画の番号を織り込む、区画の間の便（§9）
- 関係: ADR-0002（イベントソーシング）・ADR-0003（ID・数値）・ADR-0005（受付と解決）・ADR-0006（権限・公開範囲）・ADR-0007（決定性）
- 実装: `packages/core`。外部向けは TypeBox から `contracts/*.schema.json` を生成する。

## 1. 基本型
| 型 | 内部 | 外部 JSON | 規則 |
|---|---|---|---|
| `EntityId` | string | string | `^[a-z]{3,4}_[1-9][0-9]{0,14}$`。区画ごとの連番 × 10000 ＋ 区画の番号（例 区画 1 の 2 人目 `per_20001`）。世界の中で一意で、町を移っても変わらない。番号を 10000 で割った余りが生まれた区画。種別は `ids.ts` の `ID_PREFIXES`（予約は `hld_`）。この正規表現は形だけの検査で、正式な検査は `isEntityId` |
| `ShardId` | string | string | `^shd_[1-9][0-9]{0,3}$`。区画（町・国・世界の層。ADR-0013）。世界の設定で決める |
| `Money` | bigint | 10 進文字列 `^(0\|-?[1-9][0-9]{0,29})$` | 最小単位。前に 0 を付けた形と `-0` は不可（同じ額の書き方を 1 つにする）。負は差額・債権の表示にだけ使い、残高は負にしない |
| `Qty` | number（安全整数） | integer | 財の単位で数える。負は不可 |
| `Bp` | number | integer 0〜10000（用途により上限を超える指定可） | 率。1 bp = 0.01% |
| `GameMinute` | number | integer ≥ 0 | 世界開始からのゲーム内分 |
| `Seq` | number | integer ≥ 1 | 区画の中のイベント連番（区画をまたいだ順序は持たない） |
| `RulesVersion` | string | string | `<pack>@<semver>`、例 `first-town@0.1.0` |

## 2. コマンド封筒（参加者 → エンジン）
```json
{
  "schema_version": "1",
  "action_id": "c0a8-0142",
  "task_id": "tsk_880001",
  "window_id": "win_council_3",
  "observed": { "shard_id": "shd_1", "seq": 1280 },
  "type": "market.place_order",
  "payload": { "...": "型ごと" },
  "public_reason": "次期作付けの種子を確保する"
}
```
- `actor`（人物）と `binding`（世代つき）は**認証から決める**。本文に書かれていても使わない。
- `action_id`: 1〜64 字の `[A-Za-z0-9._:-]`。Binding ごとに一意。重複防止だけに使う（ADR-0005）。
- `observed`: どの区画のどの時点の観測に基づくか（区画ごとに `seq` は別なので区画も書く）。一致は必須でない。対象エンティティの版が要る型は `payload.expected_version` で別に持つ。
- `public_reason`: 任意・最大 280 字（UTF-16 の符号単位で数える。絵文字は 2 以上）。公開範囲は型の規則に従う。**データとして保存するだけで解釈しない**。
- 本文の最大サイズ: 8 KiB（型ごとにさらに小さくできる）。

## 3. 受付結果（エンジン → 参加者）
返事は 2 段（spec/time.md §2）。入力の列に載った時に受付票 `AcceptReceipt`、処理が済んだら `SubmitResult`。
```json
{ "action_id": "c0a8-0142", "input_no": 51, "game_time": 44612, "batch_ids": ["bat_wheat_44640"] }
```
```json
{ "action_id": "c0a8-0142", "status": "accepted",
  "holds": [{"account":"acc_400001","money":"300"}], "events": [] }
{ "action_id": "c0a8-0143", "status": "rejected",
  "error": { "code": "INSUFFICIENT_FUNDS", "message": "available 120 < required 300", "retryable": false } }
```
状態: `accepted` / `committed` / `rejected` / `expired` / `superseded`。同じ `action_id` の再送には**最初と同じ結果**を返す。同じ物かは `commandHash`（封筒の全項目。キーの順には依らない）で比べ、違えば `IDEMPOTENCY_CONFLICT`。
`error` の任意の項目: `required`（足りない権能）、`rule`（法の ID か `org.self_dealing` の形の規則名）、`reason`（`residency` などの細目）、`retry_after`（通る見込みのあるゲーム分）。

## 4. エラーコード（初期）
| code | 意味 | 再試行 |
|---|---|---|
| `SCHEMA_INVALID` | 型・範囲・単位の誤り | 直して再送 |
| `UNKNOWN_TYPE` | 未知のコマンド型 | 不可 |
| `UNAUTHENTICATED` / `BINDING_STALE` | 認証なし / 交代前の Binding | 不可 |
| `FORBIDDEN` | 権能がない（`required` に必要な権能） | 不可 |
| `NOT_FOUND` | 対象が無い | 不可 |
| `INVALID_STATE` | 対象が受付可能な状態でない | 観測し直して判断 |
| `VERSION_CONFLICT` | `expected_version` 不一致 | 観測し直して再送 |
| `DEADLINE_PASSED` | 締切後 | 不可 |
| `INSUFFICIENT_FUNDS` / `INSUFFICIENT_STOCK` | 利用可能量の不足 | 条件を変えて再送 |
| `QUOTA_EXCEEDED` | 1 ゲーム日の行動枠・発言枠の超過 | 次のゲーム日の始まり（`retry_after`） |
| `IDEMPOTENCY_CONFLICT` | 同じ `action_id` で中身が違う再送（spec/time.md §2） | 新しい `action_id` で送る |
| `MARKET_OPS_EXCEEDED` | 同じ市場の同じ板寄せへの手の操作が 2 回を超えた（time.md §4） | 次の板寄せ |
| `RULE_VIOLATION` | 法・ルール違反（最低賃金未満など。`rule` に根拠の法 ID） | 条件を変えて再送 |
| `PAYLOAD_TOO_LARGE` | サイズ超過 | 短くして再送 |

## 5. イベント封筒（ログの 1 行）
```json
{
  "seq": 1281,
  "world_id": "w_dev_01",
  "shard_id": "shd_1",
  "game_time": 44640,
  "type": "market.cleared@1",
  "rules_version": "first-town@0.1.0",
  "cause": { "kind": "schedule", "id": "bat_wheat_44640" },
  "actor": null,
  "visibility": "public",
  "data": { "...": "型ごと" }
}
```
- `type` は `<領域>.<過去形の名前>@<版>`。版を上げたら古い版の適用関数も残す。
- `cause.kind`: `command`（id = 受付記録の ID）/ `window` / `schedule`（日次処理など）/ `rule`（制度の自動処理）/ `genesis` / `admin`（修復。理由必須）。
- `actor`: 行為者の人物 ID。制度の自動処理は `null`、代行は `{"person":"per_120001","delegated":true}` の形にする（外部 AI の行動に見せかけない）。
- `visibility`: `public` / `self:<per>` / `parties:<per>,<per>` / `org:<org>` / `gov:<gov>` / `admin`。
- イベントは**適用するだけで状態が決まる**だけの情報を持つ（約定価格・配分量・端数の行き先まで）。適用時にルールを再計算しない。
- 金額は外部表現（10 進文字列）で保存する。

## 6. 状態ハッシュ
- `encodeState` の結果（正規化した JSON。キーはコード単位で昇順、配列は定義された順、bigint は `{"$b":"<10 進>"}`、`undefined` は持たない、`$b` というキーは使えない）の SHA-256。数の 123n と文字の "123" は違うハッシュになる。
- スナップショットに `seq` と状態ハッシュを持たせる。復元試験はここと比べる（ADR-0007）。

## 7. 定時の処理・板寄せ・窓
- 日々の行動は常時受け付け、受け付けた時刻で処理する（spec/time.md 0.3）。
- 定時の処理: `rec_<名前>_<ゲーム分>`（`day_rollover` / `peddler_refill` / `market_batch` / `season_close` / `labor_batch` / `guard_check`。`season_close` は周期で書けないので季節の最終日 22:00 に予定する。表は time.md §3、コードは `clock.ts` の `RECURRING`）。板寄せ: `bat_<市場>_<ゲーム分>`。
- 窓（封印して締切で一括解決）は議会の採決・選挙・大きな入札だけ: `window_id` = `win_<種類>_<連番>`（例 `win_council_3`）。開始・締切のゲーム時刻と現実時刻の両方を持つ。
- 選挙の票の中身は入力の列に載せず、票箱に足す（spec/authority.md §5.4）。開票のイベントが再現の正本になる。
- 定時の処理 1 つ・窓の締切 1 つの処理は、それぞれ 1 つのトランザクションで「（窓なら封印 →）解決 → イベント追記 → 予約の解放」を行う。途中で止まったら同じ物をはじめからやり直せる（ADR-0002）。

## 8. 互換性
- 外部契約は `schema_version` の大きい番号で非互換の変更を表す。小さな追加（任意項目の追加）は同じ番号のまま行う。
- 参加者は未知の項目を無視すること（サーバが出す `AcceptReceipt`・`SubmitResult`・`EventEnvelope` のスキーマは未知の項目を許す）。エンジンは未知の項目を `SCHEMA_INVALID` にする（送る側の誤りを早く見つけるため）。

## 9. 区画の間の便（ADR-0013）
- 状態: `送った → 届いた → 精算済み` / `送った → 断られた → 戻した`（ADR-0013 §2）。受け取り側は適用と受領確認の便の書き出しを 1 トランザクションで、送り元は受領確認で輸送中を消す（`mail.settled@1`）。
- 便は送り元のイベント `mail.sent@1`（`data`: `mail_id` = `<送り元>:<送り先>:<連番>`（連番は送り元と送り先の組ごとに 1 から欠番なし）、`to_shard`、`kind`、中身。お金・財は送り元の「輸送中」の勘定へ同じトランザクションで移す）。
- 受け取り側は、便を入力の列に入った順に 1 件 = 1 取引で適用し、`mail.delivered@1`（`mail_id`・届いた時刻・結果）を書く。同じ `mail_id` は 2 度適用しない。運び方と精算の細かい規則は engine.md §5 が正本。
- 受けられない便は `mail.rejected@1` を書き、資産を載せた便なら断りの便（結果が「断り」の `receipt`）を返す。資産の無い便の断りは送り元へ知らせない（engine.md §5）。送り元は断りの便で輸送中から戻す（`mail.returned@1`）。
- 観戦用の公開の流れは `pub_seq`（区画の中で欠番なしの公開用の連番）を持つ（ADR-0013 §4）。
- 他の区画の状態は便のほかに読まない。区画をまたいだ参照（他の町の人物 ID など）は ID だけを持ち、中身は持たない。

