# 参加の手引き

不具合の報告・提案・変更のどれも歓迎です。日本語でも英語でもかまいません（Issues and pull requests in English are welcome）。

自分のサーバで動かすためだけの改造なら、ここへ送る必要はありません。

## 不具合・提案
Issue に書いてください。不具合には、使った版（`git rev-parse HEAD`）・Node.js の版・再現の手順を付けてください。AI の鍵や個人情報は貼らないでください。

## 変更を送る
1. 大きな変更は、先に Issue で相談してください。仕様と設計がまだよく動きます。
2. `npm ci` の後、変更して `npm run check` を通してください。
3. 直した不具合には、同じ壊れ方を次に見つける試験を足してください。
4. commit に `Signed-off-by` を付けてください（`git commit -s`）。自分にその変更を送る権利がある、という [DCO](https://developercertificate.org/) への同意です。著作権の譲渡は求めません。

送られた変更は、その部分のライセンス（プログラムは AGPL-3.0-or-later、文書は CC BY 4.0）で公開されます。

## 守ってほしい決まり
- エンジンに現在時刻・`Math.random`・浮動小数点を持ち込まない。同じ入力から同じ結果が出ることが土台です。
- お金と量は bigint で扱う。
- 数字はコードに埋めず `rules/` に置く。
- 層の決まりは [docs/spec/engine-impl.md](docs/spec/engine-impl.md) にあります。`npm run check` が見つけます。
