# ADR-0001 技術基盤とリポジトリ構成

- 状態: 採用（2026-12-21）
- 二人目の意見: Codex gpt-6.2-sol（賛成。スキーマは TypeBox 寄り）

## 決定
- 言語は全体を **TypeScript**、実行は **Node.js 22 LTS 以上**（`engines: >=22.18`。.ts をそのまま読む道具のため）。npm workspaces のモノレポ。
- 外部契約は **TypeBox** で書き、JSON Schema を `contracts/` に生成して公開する。外部参加者は言語を問わず JSON Schema と REST 仕様だけを見ればよい。
- 永続化は **`node:sqlite`**（Node 組み込み・ネイティブ依存なし）。保存層は 1 枚の薄いアダプタで包み、API の変化や別 DB への移行をそこだけで吸収する。
- 試験は vitest。型検査は `tsc --noEmit`。

## 確かめたこと
- 2026-12-21: Win11 Node 24.22 / VPNlinux Node 22.23 で `node:sqlite` に 2^53+1 を INTEGER で書き、`setReadBigInts(true)` で正確に読めた。BEGIN/ROLLBACK も効いた。Node 22 では ExperimentalWarning が出る。

## 構成
```text
docs/            企画・開発指針・ADR・仕様
contracts/       生成された JSON Schema と API 仕様（手で編集しない）
packages/
  core/          ID・金額・時計・乱数・イベント・コマンド・状態の型と純粋関数
  engine/        単一ライター：コマンド受付、窓の締切、解決、イベント追記
  modules/       economy / government / geography / society（core にだけ依存）
  store/         イベントストアとスナップショット（node:sqlite）
  api/           REST（参加者用・観戦用・管理用を分離）
  agent-client/  参照 CLI `nation-agent` と各モデルのアダプタ
  observer/      観戦 UI（公開投影だけを読む）
rules/           ルール設定（数値・レシピ・制度）。版つき
scenarios/       台本エージェントとシナリオ試験
```
依存の向き: modules → core、engine → core+modules+store、api → engine、observer → api（公開投影）。逆向きは禁止。

## 捨てた案
- Python: シミュレーションは書きやすいが、API・CLI・観戦 UI と型を共有できず、言語が 2 つになる。
- 外部 DB（PostgreSQL 等）・Kafka・Redis: 単一ライター＋SQLite で当面足りる。必要になった時点で保存層だけ差し替える。
