# 元のデータの出典

公開されているデータから作った表の出典・利用条件・加工の中身（ADR-0012）。元のファイルはリポジトリに入れず、取得と加工の道具だけを置く。

## life-table-ja-2024.json
- 出典: 「令和6年簡易生命表」（厚生労働省）（https://www.mhlw.go.jp/toukei/saikin/hw/life/life24/xls/life24-12.xlsx ）（2026年12月22日に利用）を加工して作成
- 利用条件: 公共データ利用規約（第1.0版）に準拠（https://www.mhlw.go.jp/chosakuken/index.html 、2026年12月22日に確認）
- 加工: 男と女の年齢別の死亡率を 1 歳ごとに単純に平均し、100 万分の 1 の整数にした。105 歳以上は、元の表の「1」（いつかは亡くなる）の代わりに、平均余命から 1 年の確率を出した
- 作り方: [tools/life-table/fetch.py](../tools/life-table/fetch.py)
- 使う所: `rules/first-town/human.json` の `mortality.natural`（1 ゲーム日の確率に直した物。[scripts/gen-mortality.mjs](../scripts/gen-mortality.mjs)）

この加工は AI Nation が行ったもので、厚生労働省が作成・保証したものではない。
