---
name: lane-completion-notify
description: >-
  Common completion, stop, and failure candidate submission procedure for all
  T3 execution lanes handling tasks dispatched by a Muse assistant. Use when a
  Muse-requested task reaches completion, stops (blocked/waiting for user), or
  fails, to finalize PROGRESS.md and submit a structured candidate via the
  restricted `lane-notify` interface.
---

# 全レーン共通：完了・停止・失敗の候補提出スキル

Muse（依頼元アシスタント）から依頼されたタスクが **完了・停止・失敗** の区切りに達したときに使用する。完了の最終判定と通知送信はローカルの限定中継（relay）が T3 実行結果と成果物を独立照合して行うため、レーン側の責務は **「`PROGRESS.md` の確定 → 候補の提出」まで** に限定する。

## 適用条件

- **使うとき**：Muse 経由で発注されたタスクで、対象作業フォルダに `PROGRESS.md` があり、完了・ユーザー操作待ち停止・エラー失敗のいずれかでターンを終えるとき。
  - **発注側の前提**：通知対象となるのは標準発注ラッパー `scripts/t3-dispatch.sh`（または `~/.local/bin/t3-dispatch`）経由で起動され、`run_id`・`--origin`・`--origin-session-id`（必須）・`PROGRESS.md`／期待成果物が台帳登録されたランです（未登録ランは `rejected` になります）。
- **使わないとき**：Muse 依頼ではない単独作業、途中経過だけのメモ、または `task-id`／`thread-id`／`run-id` が与えられていない雑談・単発質問。

## 手順

### 1. 既存の `PROGRESS.md` を確定する（必須）

候補提出の前に、対象作業フォルダの既存 `PROGRESS.md` へ以下を追記して保存する（新しい台帳や別名ファイルを作らない）。

- **完了（`completed`）**：対象版、主要成果物の絶対パス、確認した根拠（実行したテスト・結果）、未確認事項。
- **停止（`stopped`）**：停止した地点、ユーザー操作待ちまたは依存先の詳細、再開条件。
- **失敗（`failed`）**：失敗原因、残存影響、フォールバック先または次の一手。

### 2. 専用インターフェースで候補を提出する

`PROGRESS.md` 保存後、専用コマンド `lane-notify submit` を 1 回だけ実行する。

```bash
lane-notify submit \
  --task-id "<発注タスクID>" \
  --thread-id "<T3スレッドID (例: mcp:...)>" \
  --run-id "<T3ランID>" \
  --status "<completed|stopped|failed>" \
  --progress "<確定済みPROGRESS.mdの絶対パス>" \
  --artifact "<主要成果物の絶対パス>" \
  --revision "<対象版 (例: r1)>"
```

- `--artifact` は主要成果物が複数ある場合に繰り返し指定できる（作業フォルダ外のパスは拒否される）。
- 任意本文や送信先チャットは渡せない。送信されるのは検証済みイベントの参照 ID と区分（完了／停止／失敗）の定型通知のみ。

未登録（`unregistered_dispatch`）の場合、理由を `PROGRESS.md` に記録する。巡回では新規登録されないため、発注者へ台帳登録を依頼する。自己申告による run の変更はできない。登録済みスレッドの後続 ordinal は中継が独立照合する。

### 3. 受付結果（JSON `outcome`）の扱い

| `outcome` | 意味 | レーンの次の動作 |
|---|---|---|
| `sent_acked` | 中継が T3・成果物を照合し通知を受理済み | そのままターンを終了する（検収合格とはみなさない） |
| `deferred_still_running` | 現ランが T3 上で実行中のため候補メタデータを保留 | 正常。再試行せずそのままターンを終了する（終了確定後に単発ウォッチャーまたは定期 `reconcile` が確定通知する） |
| `duplicate_suppressed` | 同一 `(taskId, runId, terminalStatus, revision)` で既報 | 再送不要。ターンを終了する |
| `retry_waiting` / `pending_watchdog_recovery` / `send_unknown_requires_history_check` | 接続断または応答不明のため中継側で保留／定期監視へ引継ぎ | 再送ループや別経路送信を試みず、`PROGRESS.md` 確定済みのまま終了する |
| `rejected` またはコマンド失敗 | 旧版・担当不一致・入力不正 | 理由を `PROGRESS.md` に 1 行追記し、定期監視に委ねて終了する |

## 禁止事項

- 認証情報、資格情報ストア、ペアリング情報、下位通信ソケット、汎用送信コマンドを参照・探索・呼び出ししない。
- `PROGRESS.md` を更新せずに `completed` 候補を提出しない。
- 失敗や未完了を `completed` として提出しない（中継側の T3 独立照合で上書きまたは拒否される）。
- 通知到達を待つためのポーリングやスリープループを行わない。
