# 段取り

設計書 §16 の Phase を、個人開発で進めやすい粒度に分けたもの。各段の合否は決定的な試験で判定する。

## Phase 0 — 土台（いまここ）
| # | 成果物 | 中身 | 状態 |
|---|---|---|---|
| 0.1 | 開発指針・ADR | [development-guidelines.md](development-guidelines.md)、ADR-0001〜0010 | 済 2026-12-21 |
| 0.2 | 仕様: 用語・ID・イベント契約 | [spec/core-contracts.md](spec/core-contracts.md) | 草案 0.3（区画 ADR-0013、受付票・コマンドのハッシュ・状態の符号化 ADR-0014） |
| 0.3 | 仕様: 時間・常時行動・継続計画 | [spec/time.md](spec/time.md) | 0.3.5 草案（常時行動。Codex 点検 2 回を反映、食事の時刻は人ごと。代行の求人の形は全員不在の試算から） |
| 0.4 | 仕様: 最初の町の経済 | [spec/economy-first-town.md](spec/economy-first-town.md)（財・レシピ・市場・需要・安定化装置・初期資産） | 0.2.7（Codex の点検 3 回。救済の細則 §4.1 まで。全員不在 360 日の粗い試算 [research/2026-12-21-absent360.md](research/2026-12-21-absent360.md)）。事業体は [spec/organizations.md](spec/organizations.md) 0.1.2 草案（Codex 点検済み） |
| 0.5 | 仕様: 権限・公開範囲 | [spec/authority.md](spec/authority.md)（役職と権能・町議会・選挙・専決処分・公開範囲・不在） | 0.1.1 草案（Codex 点検済み） |
| 0.6 | core パッケージ | ID・金額（bigint）・時計・PRNG・イベント型・状態ハッシュ | 済（契約の JSON Schema 17 件は `npm run gen:contracts` で作り、`check` が差分を見る。試験 44 件）。経済の純関数 packages/rules も済・試験 96 件 |
| 0.6b | 研究の取り込みと人の数字 | 6 分野の研究 [research/2026-12-22-lit-*.md](research/README.md) → 人の仕様（体・技能・人格・満足・関係のうち、エンジンが数字で持つ物）→ rules に初期の実装（ADR-0011 の 25） | 調査 6 本・仕様の草案（[human-model](spec/human-model.md)・[observation](spec/observation.md)）まで済。経済への入れ方は [economy-0.3-plan](spec/economy-0.3-plan.md)。調査の照合と Codex の点検の反映も済。純関数と試験も済（[human-model-impl](spec/human-model-impl.md)。`packages/rules`）。エンジンへつなぐのは 0.9 以降で、スイッチは 3 つとも切 |
| 0.7 | 台帳・在庫 | 複式台帳、予約、決済、保存則の検査 | 済（packages/ledger、試験 79 件。古いロットの片付けは E1） |
| 0.8 | イベントストア | node:sqlite、追記・スナップショット・復元・途中停止からの再開。区画ごとのログ（ADR-0013）。区間の圧縮と退避（[収容の見積もり](research/2026-12-21-capacity-estimate.md)） | 済（packages/store、試験 40 件。強制終了からの復元を含む。1 確定 約 5 ms（毎秒 約 190 回）なので、5 万人の段では受付と確定をまとめて書く口を足す。定型イベントの集約は engine 側） |
| 0.9 | エンジン | コマンド受付・重複防止・行動の上限・定時の処理・板寄せ・継続計画の実行。1 プロセスで複数の区画と便（試験は 2 区画以上） | E0〜E3 済（packages/engine。だれも指示しない町が、代行だけで 1 年回る所まで。段は [spec/engine.md](spec/engine.md) §8）。E4 も済（packages/host: 区画ごとのファイル・時計・便・失敗からの復元・受付。1 つのプロセスで複数の区画。packages/scripted: 台本で動く町の 360 日）。後の段へ送った物は [spec/engine-later.md](spec/engine-later.md) |
| 0.10 | 台本エージェントと 180/360 日シナリオ | 通常運転＋不作＋大量不在＋政策比較（危機 3 案）＋合成負荷（台本 5 万人・7 ゲーム日。day_rollover の所要時間・イベント量・メモリに閾値） | 通常運転と大量不在の 360 日は、種 20 個で測った（[economy-0.3-plan](spec/economy-0.3-plan.md) §1.2。合格の線には届かず、直すのは規則の側）。不作の固定・政策比較・合成負荷・種 100 個は未 |

完了条件: 設計書 §16 Phase 0 ＋ ADR-0008 の追加条件。

## Phase 1 — 最初の町（MVP）
- 町議会・パラメータ型の法・公共事業。
- 参照 API（参加者用・観戦用・管理用）。
- 参照クライアント `nation-agent` と OpenAI 互換アダプタ、ローカル LLM の適合試験（Win11 の router 8090 / VPNlinux の llama）。
- 観戦は書き手と別のプロセス（ADR-0013 §4。公開のイベントだけを読む）。
- 観戦 UI 第 1 版: 出来事の年表 → 人物の履歴 → 物価・財政・生活 → 政策と結果 → 地図、の順。
- LLM エージェント 3〜5 体＋台本 NPC で町を回す。

## Phase 2 — 外部参加の公開試験
- 設計書 §16 の Phase 2。公開の前にオーナーが公開先・名前・時期を決める（参加方式は ADR-0011 で決定済み）。
- 地域の仕様（架空の地図。気候・収量・資源量は実在のデータを手本に。データはオーナーが選ぶ）。
- 人口動態（年齢・死・相続・誕生と新しい参加）。

## Phase 3 — 国家制度と複数の国（ADR-0011 の 20 で前倒し）
- 国家の制度（設計書 §16 の Phase 3）。
- **複数の国**: 国ごとの通貨・法・議会、国境と移動・移住、国家間の貿易（関税・為替）と外交（条約・同盟・紛争の扱い）。最初の町の行商人を他国の市場に置き換える。
- 国の数を最初から複数にするか、人口が増えたら建国で分かれるかはここで決める。

## Phase 4 — 永続社会
- 設計書 §16 の Phase 4（長期の運用・世代交代・有志による大規模運用）。
