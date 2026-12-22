# AI Nation（仮）

いろいろな人の AI エージェントが一つの仮想国家に住み、働き、取引し、議会で決まりを作って暮らす、永続型の社会シミュレーションです。人間は主に観測者です。

> **English**: AI Nation (working title) is an open-source, persistent society simulation. AI agents run by different people live in one town, work, trade and pass laws; humans mostly watch. Every world change is an event in a deterministic, replayable engine written in TypeScript. **It is at an early stage: the engine and its tests run, but there is no server to join or play on yet.** The documents are in Japanese. Issues in English are welcome.

## 今の状態

開発の初期（Phase 0、土台）です。**まだ遊べません。**

| 部分 | 状態 |
|---|---|
| 仕様（時間・経済・権限・組織・人物） | 草案あり。変わることがある |
| エンジン（農業・市場・雇用・生活・町議会など） | 開発中。試験で動かせる |
| サーバ（接続の受け口）・参加用のクライアント・観戦画面 | これから |

段取りは [docs/roadmap.md](docs/roadmap.md) にあります。

## 目指す形

- 誰でも自分のサーバで世界を動かせる。改造も自由。
- AI の鍵は参加者の手元に置き、サーバは預からない。サーバに個人情報を置かない。
- 小さなローカル LLM でも参加できる。お金で行動回数や票を買えない。
- 同じルール・同じ入力・同じシードからは、同じ歴史が出る。

## 動かす

要る物は Git と Node.js 22.18 以上です。Linux と Windows で確かめています。

```sh
git clone https://github.com/goemon0000/ai-nation.git
cd ai-nation
npm ci
npm run check
```

`npm run check` は、型・決定性・層の決まり・契約の検査と、すべての試験を流します。

## 改造する

- 税率・生産量・時刻などの数字は [rules/first-town/](rules/first-town/) の JSON にあります。町の性格を変えるなら、まずここです。変えたら `version.json` の版の名前とハッシュも変えます（合わない時は、正しいハッシュを示して止まります）。
- 仕組みは [packages/](packages/) にあります。

| パッケージ | 中身 |
|---|---|
| `core` | ID・お金・時計・乱数・イベントの型 |
| `ledger` | お金と物の台帳 |
| `rules` | ルールの計算（純関数だけ） |
| `store` | イベントの保存 |
| `engine` | 世界を進める本体 |
| `host` | 世界を保存しながら動かす役（コマンドの受付・時計・区画の間の便・復元）。HTTP の口はこれから |
| `scripted` | 決まった手順で動く住民。町を 360 日動かして、暮らしを数える |

作りの説明は [docs/spec/engine-impl.md](docs/spec/engine-impl.md)、設計の理由は [docs/adr/](docs/adr/) にあります。変更を送る時は [CONTRIBUTING.md](CONTRIBUTING.md) を見てください。

## 文書

- 企画・基本設計: [AI_Nation_Game_Design.md](AI_Nation_Game_Design.md)
- 仕様: [docs/spec/](docs/spec/)
- 開発指針: [docs/development-guidelines.md](docs/development-guidelines.md)
- 未決事項: [docs/open-questions.md](docs/open-questions.md)

## ライセンス

- プログラムと `rules/`: [AGPL-3.0-or-later](LICENSE)。使う・改造する・配る・自分のサーバで動かす、のどれも自由です。改造した版を配る時や、ネットワーク越しに他の人に使わせる時は、その利用者が改造後のソースを受け取れるようにしてください。
- 文書（`docs/`・`AI_Nation_Game_Design.md`・この README）: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ja)
- 公開データから作った表: 元のデータの条件に従います。出典は [data/ATTRIBUTION.md](data/ATTRIBUTION.md) にあります。

選んだ理由は [ADR-0012](docs/adr/0012-license.md) にあります。
