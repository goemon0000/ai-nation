# engine の実装メモ（0.1・2026-12-22）

[engine.md](engine.md) を E1 で実装する時の細目。engine.md・[time.md](time.md)・[ADR-0014](../adr/0014-engine-structure.md) と食い違ったら、そちらが正しい。コードはまだ無く、書きながら直してよい。

## 1. 作る順

1. `src/kernel/`（鍵・状態・emit・予定・出来事の表・コマンドの入口・processNext・genesis・復元の適用）
2. `src/state/people.ts` と最小の流れ（genesis、食事、`day.close` の空腹の判定、people のコマンド）
3. `test/harness.ts` と試験（time.md §10 の 1・2・3・13・14 など、今の範囲で書ける物）
4. 層の向きの検査を `scripts/` に作り、`package.json` の `check` に足す（`check-determinism.mjs` と同じ作り。0 ファイルなら exit 2）
5. 残りの区分の状態の型と補助関数の名前を先に置く（E2 の担当が並んで書けるように）

## 2. 状態と索引

- 区分の型は `src/kernel/slices/<区分>.ts` に 1 区分 1 ファイル。`ShardState` は kernel が束ねる。
- `Derived` = 台帳の索引・予定の索引（鍵順の配列、二分探索で挿入）・区分ごとの索引。
- モジュールに任意の口を 2 つ足す: `index`（型ごとに索引を進める）、`refs`（予定の種類ごとに、指す先が在るかを答える）。
- harness は、進めた索引と `derive(state)` で作り直した索引を `isDeepStrictEqual` で比べる。

## 3. emit

- `data` を 1 回歩き、写しを作り、検査し、深く凍結する。undefined・bigint・安全整数でない数は拒否する。
- 適用側が状態へ取り込む時は写しを作る（凍結した物を状態に置くと、後の変更が例外になる）。
- `cause` の既定値は ctx が決める: 出来事は `schedule`（id = `種類:分[:番号]`）、板寄せは `batchId`、コマンドは `action_id`。

## 4. 出来事の表

- 周期は全部 `every` と `offset` で書ける。季節の最初の日 = 43200/0、最終日 22:00 = 43200/(29×1440+1320)。
- 行に任意の `open(state)`（状態で決まる条件）と `parts(state)`（塊の数）。
- 次の出来事: 条件を見ずに最小の鍵を選び、その番で条件が偽なら鍵を進めて繰り返す。
- `day.person` の塊は並びの位置でなく **ID の数え ÷ 256** で決める（途中の増減で人を飛ばさない）。
- 処理がまだ無い種類は黙って飛ばさず `pending` に書く。試験で「処理あり ∪ pending = 表の全種類、重なりなし」を見る。

## 5. 時計と稼働時間の期限

- advance・paused・resumed は、real_time の差から稼働時間を足す同じ関数を使う。
- 稼働時間の期限は kernel が持つ。`scheduleUptime(ctx, {due_ms, kind, ref})` で待ちに入れ、advance の開始の取引の `clock.deadlines_due@1` が同じ番号のまま予定へ移す。時刻は `(to, 1, 50, 番号) > last` なら `to`、でなければ `to+1`。

## 6. processNext

- `processNext(runtime, input)` → `{tx, more}`。受ける入力は今の続きか次の番号だけ。genesis より前の入力も例外。
- イベントの `seq` と `input_no` は store が連続を検査する（ずれは `out_of_sequence`）。engine も続きの番号を持つ。
- 例外の後は runtime を壊れた印にして、以後は使えない（復元し直す）。
- 不変条件の検査は `checks: 'always' | 'daily' | 'off'`。`daily` は 0:00 の `peddler.refill` の後。

## 7. コマンド

- 処理 = `{payload, budget: 'action'|'speech', cost?, afterLimit?, check(ctx, cmd), run(ctx, checked, cmd)}`。`check` の ctx には `emit` が無い。
- `payload` の検査は kernel（`SCHEMA_INVALID`）、処理が無ければ `UNKNOWN_TYPE`。どちらも 1 回と数える。
- `afterLimit` は使い切った後も 1 件 1 回だけ受ける物の鍵を返す。使った鍵は quota に記録し、`day.quota` で空にする。
- 結果の `events` には、その人に見えるイベントの番号だけを入れる。

## 8. people の食事

- 食事の予定は常に 1 人 1 つ。自動の食事は、食べたか食べられなかったかを出し、自分の `done` と翌日の予定を足す。
- 手で食べた時、今日の予定が残っていれば取り消して翌日を足す。
- `person.set_meal_time` は今日の分を変えない。出ている予定が翌日以降なら差し替える。
- パンは古いロットから `ext:consume` へ。
- `day.close` は「前の日に食べたか」で空腹を進め、変わった人だけを 1 つのイベントに載せる（admin）。時刻 0 では何もしない。

## 9. 走査の検査

- `src/flows` に `.emit(` が無い。
- `src/state/X.ts` が出す型の文字列は、自分の `appliers` にある。
- import の向きが engine.md §2.1 の層に従う。

## 10. 古いロットの片付け（日替わり）

`ledgerView.lots(EXT.produce, 財)` のロットのうち `holders(asset) === 0` の物へ `{op: 'retire', asset}` を出す（台帳の細目は ADR-0014）。
