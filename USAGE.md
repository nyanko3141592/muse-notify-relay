# muse-notify-relay Usage Guide / 使い方ガイド

[English](#english) | [日本語](#日本語)

> This document is the canonical operational guide for `muse-notify-relay` — covering execution lanes, orchestrators (Muse assistants), the dedicated side-chat destination, coverage and routing constraints, and troubleshooting commands.
>
> 本ドキュメントは `muse-notify-relay` の運用正本ガイドです。実行レーン側の手順、発注側（Muse アシスタント／オーケストレーター）の手順、配達先サイドチャットセッションの役割、カバレッジ・宛先解決の制約、およびトラブル時の確認コマンドをまとめています。

---

<a id="english"></a>
## English

### 1. Architecture & Role Split

`muse-notify-relay` separates responsibilities across three components so execution lanes never touch credentials or free-form messaging:

| Role | Entry Point | Responsibilities | Prohibited |
|---|---|---|---|
| **Orchestrator (Muse assistant)** | `scripts/t3-dispatch.sh` (`t3-dispatch`), `t3-lane-relay` | Always dispatch via the standard wrapper (`--origin`, `--progress`, `--artifact`, `--revision`), inspect verified events via `show`, mark inspected, report back to the requester chat | Starting raw `t3 thread start` without registering in the ledger, or relying on lane self-reports without independent verification |
| **Execution lane (T3 coding agent)** | `skills/lane-completion-notify/SKILL.md`, `lane-notify submit` | Finalize `PROGRESS.md`, submit structured candidate metadata once at terminal boundaries (`completed` / `stopped` / `failed`) | Reading tokens/Keychain/pairing files/sockets, sending free-form messages, polling for delivery |
| **Local relay (`local.muse-notify-relay`)** | `notify-relay.sock` (`0600`), `MuseRelayKeychainHelper` | Independently verify via `t3 thread show --json` + local `PROGRESS.md`/artifacts, deduplicate, push fixed-template alert over WSS to the single fixed UUID side chat | Accepting arbitrary text, overriding destination `session_id`, executing remote shell/file commands |

---

### 2. Coverage, Triggers & Routing Constraints (Code-Verified Facts)

Understanding the exact boundaries of the current implementation prevents missed notifications and wrong assumptions.

#### 2.1 Are pre-existing or unregistered T3 threads covered by `reconcile`? Is lane submission mandatory?

- **Ledger registration is strictly required for all notifications**:
  - `verify_and_relay()` in [`src/notify_relay.py`](./src/notify_relay.py) looks up `dispatches[run_id]` in `~/.muse-relay/relay-ledger.json` first. Any unregistered `run_id` is immediately rejected with `outcome: "rejected", error: "unregistered_dispatch"`.
  - `t3-lane-relay reconcile` iterates **only** over non-superseded `dispatches` and eligible retryable `events` already recorded in `relay-ledger.json`. It does **not** scan `t3 thread list` to discover threads launched outside the relay.
  - **Consequence**: T3 threads started *before* this relay was deployed — or launched directly via plain `t3 thread start` / MCP `t3_thread_launch` without [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (`t3-dispatch`) or `t3-lane-relay register-dispatch` — **will NOT produce notifications automatically** (neither via `reconcile` nor via `lane-notify submit`) unless the orchestrator explicitly registers them with `t3-lane-relay register-dispatch`. Therefore, **orchestrators must always dispatch new/follow-up runs through `scripts/t3-dispatch.sh` (or `~/.local/bin/t3-dispatch`)**.
- **For ledger-registered dispatches, is `lane-notify submit` strictly mandatory?**
  - **Not strictly required to fire a notification**, because `scripts/t3-dispatch.sh` (`t3-dispatch-watch`) atomically registers `run_id`, `--origin`, `--progress`, and repeatable `--artifact` paths and spawns a detached per-run watcher (`t3-dispatch-watch watch`, default lifetime `watchMaxSec = 14400` s / 4 hours) that monitors `t3 thread show --json` until a terminal status is reached; the periodic `reconcile` LaunchAgent (`local.muse-notify-relay.reconcile`) also sweeps registered dispatches every 10 minutes.
  - **However, `PROGRESS.md` finalization and/or updating the declared `--artifact` files are required for `完了` (`completed`) verification**:
    - When T3 reports `status = completed`, the relay checks `_verify_artifacts()`: either `PROGRESS.md` must have an `mtime >= dispatchedAt - 1s`, or a candidate-submitted `--artifact` exists, or a dispatch-declared `--artifact` (`expectedArtifacts`) exists and was updated since `dispatchedAt`. If none holds, the relay automatically downgrades the event to `completed_missing_evidence` (category `停止` / stopped).
    - Calling `lane-notify submit` additionally records lane-declared `--progress` and `--artifact` paths under `candidates[run_id]` in the ledger. Even when called while the lane's own T3 run is still active (returning `deferred_still_running`), those declared paths are preserved and reused when the watcher or periodic `reconcile` verifies the finished run.
- **Periodic `reconcile` LaunchAgent & watchdog constraints**:
  - [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh) (also invoked by `scripts/install-launchd.sh`) installs a GUI-session LaunchAgent (`local.muse-notify-relay.reconcile`) that runs [`scripts/run-reconcile.sh`](./scripts/run-reconcile.sh) (`t3-lane-relay reconcile`) every **600 seconds (10 minutes)** and appends timestamped JSON records to `~/.muse-relay/logs/reconcile.log` (stderr: `reconcile.err.log`).
  - Why 10 minutes (`StartInterval = 600`): immediate completions are handled in seconds by the per-run detached watcher; 10 minutes bounds recovery latency for >4 h runs, crashed watchers, or brief outages within ≤10 minutes while keeping idle background overhead minimal.
  - `reconcile` skips dispatches that already have a final non-downgraded `sent_acked` event, and only retries events in `pending_send` or `retry_waiting` with `attempts < maxRetryAttempts` (default `3`). Events in `pending_watchdog_recovery` (retry cap reached), `send_unknown` (timeout / ambiguous ack), `rejected_permanent` (permanent 4xx), or `blocked_no_session_id` are **never auto-resent**; inspect them with `t3-lane-relay list-pending`.

#### 2.2 Do tasks dispatched from another side chat report back to that original chat? (Destination resolution)

- **The relay always delivers to ONE fixed side-chat UUID**:
  - [`src/service.py`](./src/service.py) rejects any extra request field (including `session_id`) with `forbidden_fields` and sends every verified event exclusively to the single UUID configured in `~/.muse-relay/config.json` (`notifyRelay.sessionId` / `MUSE_RELAY_SESSION_ID`).
  - The message body sent to Muse is strictly the 1-line template `[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|停止|失敗>` and does **not** embed the original chat ID.
  - Therefore, tasks dispatched from the main chat and tasks dispatched from any other side chat all land in the **same fixed delivery side-chat session**.
- **How the original requester chat (`originChannel`) is resolved**:
  - At dispatch time, `--origin "<chat-reference>"` (default `"main"`) is saved as metadata in `dispatches[runId].originChannel` and copied to `events[dedupKey].dispatchSnapshot.originChannel`.
  - When the receiving Muse assistant wakes in the fixed delivery side chat and runs `t3-lane-relay show <eventRefId>`, it reads `event.dispatchSnapshot.originChannel` along with `workDir`, `progressPath`, and `artifactVerification`.
- **Constraints**:
  - `muse-notify-relay` itself has **no direct routing or cross-chat posting mechanism** to post directly into arbitrary side chats.
  - Returning the final report to the original side chat depends entirely on: (1) the orchestrator passing a meaningful `--origin` value at dispatch time (free-form string; omitting it stores `"main"`), and (2) the receiving Muse assistant workflow reading `originChannel` via `t3-lane-relay show` and posting the report back to that chat.
  - Automatic Muse assistant wake-up in the fixed side chat and cross-chat report delivery back to another side chat / main chat are **not yet verified end-to-end on live hardware** (only HTTP 200 delivery into the fixed UUID side chat is live-verified).

---

### 3. Execution Lane Procedure

All coding-agent lanes handling Muse-dispatched tasks follow the bundled common skill [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md) (symlinked into each agent's skills directory by `scripts/install.sh`).

#### When to use / not use
- **Use** when finishing a turn at a terminal boundary (**completed**, **stopped / waiting for user**, or **failed**) on a Muse-dispatched task with `PROGRESS.md` and dispatch IDs (`task-id`, `thread-id`, `run-id`).
- **Do not use** for ad-hoc local work not dispatched by Muse, intermediate progress notes, or sessions without dispatch IDs.

#### Step 1: Finalize existing `PROGRESS.md` (Required before submitting)
Update and save the existing `PROGRESS.md` inside the target workspace (do not create a separate ledger file):
- **`completed`**: target revision, absolute paths of primary artifacts, verified evidence (tests/commands run and outcomes), unverified items.
- **`stopped`**: stop point, exact user action or dependency awaited, resume condition.
- **`failed`**: failure cause, remaining impact, fallback or next step.

#### Step 2: Submit a candidate once via `lane-notify submit`

```bash
lane-notify submit \
  --task-id "<task-id>" \
  --thread-id "<t3-thread-id (e.g. mcp:...)>" \
  --run-id "<t3-run-id>" \
  --status "<completed|stopped|failed>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "<rev (e.g. r1)>"
```

- `--artifact` may be repeated for multiple outputs (paths outside `workDir` are rejected).
- Free-form message bodies and destination overrides are not accepted.

#### Step 3: Handle the JSON `outcome` and end your turn

| `outcome` | Meaning | Lane Action |
|---|---|---|
| `sent_acked` | Relay verified T3 + artifacts and Muse accepted the alert | End the turn (do not treat as user/orchestrator acceptance) |
| `deferred_still_running` | Current T3 run is still active; candidate metadata was saved | Normal — do **not** retry or sleep; end the turn so the watcher / `reconcile` delivers once T3 marks the run terminal |
| `duplicate_suppressed` | Same `(taskId, runId, terminalStatus, revision)` already sent | End the turn without resending |
| `retry_waiting` / `pending_watchdog_recovery` / `send_unknown_requires_history_check` | Transient failure or ambiguous ack retained by relay | Do **not** retry-loop or use alternate channels; end the turn with `PROGRESS.md` saved |
| `rejected` / `rejected_permanent` / `blocked_no_session_id` / CLI error | Unregistered dispatch, stale revision, mismatched provider/model, invalid input, or permanent 4xx | Append a 1-line note of the reason to `PROGRESS.md` and end the turn |

#### Lane Prohibitions
- Never inspect, search for, or invoke SDK tokens, Keychain items, `pairing.json`, `notify-relay.sock`, or generic send commands.
- Never submit `completed` before updating `PROGRESS.md`, and never misreport failure/incomplete work as `completed`.
- Never run sleep/polling loops waiting for delivery.

---

### 4. Orchestrator (Muse Assistant) Procedure

#### 4.1 Standard dispatch procedure (always use `scripts/t3-dispatch.sh` / `t3-dispatch`)

Always use [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (symlinked as `~/.local/bin/t3-dispatch` by `scripts/install.sh`) instead of raw `t3 thread start|send`. In one command it:
1. Calls `t3 thread start|send --json`
2. Immediately calls `register-dispatch` in `~/.muse-relay/relay-ledger.json` with `run_id`, `--origin`, `--progress`, and repeatable `--artifact`
3. Spawns the detached per-run watcher (`t3-dispatch-watch watch`), backed up by the periodic `local.muse-notify-relay.reconcile` LaunchAgent

```bash
# Start a new T3 thread (auto-generates --task-id if omitted)
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "Task brief (include PROGRESS.md path, expected outputs, and revision)..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "side-chat:<origin-chat-id-or-name>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r1"

# Send a follow-up prompt to an existing T3 thread
t3-dispatch send \
  --task-id "task-20261229-01" \
  --thread-id "mcp:..." \
  --work-dir "/path/to/workspace" \
  --prompt "Follow-up instruction..." \
  --origin "side-chat:<origin-chat-id-or-name>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r2"
```

- Pass `--origin` explicitly whenever dispatching from a non-main side chat; omitting it stores `"main"`.
- Pass `--progress` (defaults to `<workspace>/PROGRESS.md`) and repeatable `--artifact` for expected outputs inside the workspace. `--prompt-file <path>` (or `--prompt -` via stdin) is also supported for longer briefs.
- Re-dispatching the same `--task-id` automatically marks the previous `runId` as `superseded: true` so stale runs cannot send conflicting notifications.
- Use `--no-watch` only if you intentionally rely on lane submission + periodic `reconcile`.

#### 4.2 Retroactively registering an already-running T3 thread

If a T3 thread was launched directly without `t3-dispatch-watch`, register it in the ledger before (or even after) it completes:

```bash
t3-lane-relay register-dispatch \
  --task-id "task-existing-01" \
  --thread-id "mcp:..." \
  --run-id "run:..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "main" \
  --work-dir "/path/to/workspace" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --revision "r1"
```

Then either start a single-run watcher (`t3-dispatch-watch watch --task-id ... --thread-id ... --run-id ...`) or run `t3-lane-relay reconcile`.

#### 4.3 Receiving, inspecting, and acknowledging events

When `[MUSE-RELAY-EVENT] ref=evt-... status=<完了|停止|失敗>` arrives in the fixed delivery side chat:

```bash
# 1. Inspect verified T3 status, artifact hashes, and originChannel
t3-lane-relay show evt-20261229...

# 2. Verify actual artifacts / PROGRESS.md, report back to dispatchSnapshot.originChannel, then mark inspected
t3-lane-relay mark-inspected evt-20261229... --note "verified and reported to origin"
```

#### 4.4 Periodic `reconcile` LaunchAgent & manual recovery sweep

```bash
# Install / reload the 10-minute periodic reconcile LaunchAgent (also installed by `muse-relay install`)
bash scripts/install-reconcile-launchd.sh

# Check periodic LaunchAgent state and recent reconcile runs
launchctl print "gui/$(id -u)/local.muse-notify-relay.reconcile" | head -n 30
tail -n 20 ~/.muse-relay/logs/reconcile.log

# Inspect pending dispatches & retryable events without mutating ledger
t3-lane-relay reconcile --dry-run

# Run one-shot verification & eligible retries manually
t3-lane-relay reconcile

# Check unsent (including send_unknown / pending_watchdog_recovery) and uninspected events
t3-lane-relay list-pending

# ONLY after verifying in Muse chat history that a send_unknown event did NOT arrive:
t3-lane-relay confirm-undelivered evt-20261229...
t3-lane-relay reconcile
```

---

### 5. Role of the Dedicated Delivery Side-Chat Session

- **Single fixed UUID destination**: Muse VM enforces UUID format (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) for side-chat `session_id` (non-UUID slugs fail permanently with HTTP 400 `invalid_params: invalid session_id`). On first install/setup, `muse-relay` auto-generates a UUIDv4 and persists it to `~/.muse-relay/config.json` (`notifyRelay.sessionId`), or accepts a user-chosen UUID via `muse-relay setup --notify-session <uuid>`.
- **Fail-closed safety**: If `notifyRelay.sessionId` is unset or not a valid UUID, `MuseRelayService` refuses all sends (`blocked_no_session_id`) rather than falling back to the main chat.
- **Strict isolation**: Keeps automated relay alerts separate from your main conversational chat and any voice-assistant side chats.
- **Inbox / wake-up trigger, not a free-form report channel**: The delivery side chat receives only the minimal pointer `[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|停止|失敗>`. Full details (`workDir`, `progressPath`, `artifactVerification`, `originChannel`) stay on the local Mac and are fetched via `t3-lane-relay show <eventRefId>`.

---

### 6. Troubleshooting & Health-Check Commands

#### Quick diagnostic commands

```bash
# 1. Check LaunchAgent, WSS connection, Keychain token source, BLE identity, and fixed side-chat UUID
muse-relay status
muse-relay status --json

# 2. Non-destructive 7-point preflight check (Keychain codesign, socket perms, security probes, t3 CLI, reconcile)
muse-relay verify

# 3. Live end-to-end check (sends 1 controlled test event via an isolated temp ledger; does not pollute production ledger)
muse-relay verify --live

# 4. Inspect production ledger summary, pending events, and dry-run reconcile
t3-lane-relay status
t3-lane-relay list-pending
t3-lane-relay reconcile --dry-run

# 5. Inspect service, periodic reconcile, and per-run watcher logs (never contains token values)
tail -n 50 ~/.muse-relay/logs/service.err.log
tail -n 50 ~/.muse-relay/logs/reconcile.log
tail -n 50 ~/.muse-relay/logs/relay-watch.log
```

#### Common symptoms & remedies

| Symptom | Likely Cause | Check / Fix |
|---|---|---|
| `Service: stopped` | LaunchAgent not loaded or crashed | Run `muse-relay install`, then check `tail -n 50 ~/.muse-relay/logs/service.err.log` |
| `State: unpaired` or `connecting` | Not paired yet, or transient network drop | Check `muse-relay status`; if unpaired, run `muse-relay setup` (one-time BLE `MG-mac` / `macOS-Network`). If paired, check internet connectivity and `service.err.log` |
| `SDK Token: unset` | Keychain token missing | Run `muse-relay token` (hidden prompt) followed by `muse-relay install` |
| `blocked_no_session_id` or `invalid_notify_session_id_format` | `notifyRelay.sessionId` is empty or non-UUID | Run `muse-relay setup --skip-token --skip-pair --skip-verify` to auto-generate a UUIDv4 (or pass `--notify-session <uuid>`), then `muse-relay verify --live` |
| `rejected` (`unregistered_dispatch`) | Thread was started without `t3-dispatch-watch` / `register-dispatch` | Register via `t3-lane-relay register-dispatch`, then run `t3-lane-relay reconcile` |
| Delivered as `停止` (`completed_missing_evidence`) | `PROGRESS.md` was not modified after `dispatchedAt` and no existing `--artifact` was supplied | Update `PROGRESS.md` inside `workDir` and submit/re-verify |
| `rejected_permanent` (HTTP 4xx) | Muse VM permanently rejected the request (e.g., invalid `session_id` or revoked auth) | Inspect `t3-lane-relay list-pending` and `service.err.log` for `httpStatus` and `error`; fix config/auth before re-testing with `muse-relay verify --live` |
| `send_unknown` | Timeout waiting for Muse acknowledgement | Check Muse side-chat history manually. Only if absent, run `t3-lane-relay confirm-undelivered <eventRefId>` then `t3-lane-relay reconcile` |
| `pending_watchdog_recovery` | Transient transport failure hit `maxRetryAttempts` (3) | Verify `muse-relay status` shows `connected`, inspect `t3-lane-relay list-pending`, and review `service.err.log` |

---

<a id="日本語"></a>
## 日本語

### 1. 全体構成と役割分担

`muse-notify-relay` は、実行レーンへ認証情報や自由文送信権限を渡さないために、責務を次の 3 層に分離しています。

| 役割 | 入口（CLI／スキル） | 責務 | 禁止事項 |
|---|---|---|---|
| **発注側（Muse アシスタント／オーケストレーター）** | `scripts/t3-dispatch.sh`（`t3-dispatch`）, `t3-lane-relay` | 標準ラッパーで発注（`--origin`・`--progress`・`--artifact`・`--revision` を一括登録）、受信イベントの `show` 照会・検収記録（`mark-inspected`）、元依頼先チャットへの報告 | 生の `t3 thread start` で未登録のまま発注すること、独立照合なしでレーンの自己申告のみを鵜呑みにすること |
| **実行レーン（T3 コーディングエージェント）** | `skills/lane-completion-notify/SKILL.md`, `lane-notify submit` | `PROGRESS.md` の確定・保存、区切り（`completed` / `stopped` / `failed`）到達時の候補メタデータ 1 回提出 | トークン・Keychain・ペアリング情報・ソケット参照、自由文送信、到達待ちポーリング |
| **ローカル中継（`local.muse-notify-relay`）** | `notify-relay.sock` (`0600`), `MuseRelayKeychainHelper` | `t3 thread show --json` と `PROGRESS.md`／成果物の独立照合、重複排除、単一固定 UUID サイドチャットへの定型 WSS 通知 | 任意本文の受理、宛先 `session_id` の上書き、リモートシェル／ファイル操作の実行 |

---

### 2. カバレッジ・発火条件・宛先解決の制約（コード確認済みの事実）

現行実装の有効範囲と制約を正確に把握しておくことで、通知漏れや誤解を防げます。

#### 2.1 整備前に始まった既存 T3 スレッドは `reconcile` で届くか？レーン提出は必須か？

- **すべての通知において「台帳登録」が絶対前提**：
  - [`src/notify_relay.py`](./src/notify_relay.py) の `verify_and_relay()` は最初に台帳 `~/.muse-relay/relay-ledger.json` の `dispatches[run_id]` を参照します。未登録の `run_id` は **`outcome: "rejected"`, `error: "unregistered_dispatch"` で即座に拒否**されます。
  - `t3-lane-relay reconcile` が巡回する対象も、台帳にすでに登録されている有効な `dispatches`（`superseded=False`）と再送待ち `events` のみです。`t3 thread list` を総ざらいして未登録スレッドを自動発見する機能はありません。
  - **結論**：この仕組みの整備前に始まった現在実行中の T3 スレッドや、[`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh)（`t3-dispatch`）／`t3-lane-relay register-dispatch` を通さずに通常の `t3 thread start` や MCP `t3_thread_launch` だけで起動したスレッドは、**完了しても `reconcile` 経由でも `lane-notify submit` 経由でも通知は届きません**。対象にするには、発注側が `t3-lane-relay register-dispatch` で台帳へ明示登録する必要があります。**今後の新規・追加発注は必ず標準ラッパー `scripts/t3-dispatch.sh`（または `~/.local/bin/t3-dispatch`）を使用してください。**
- **台帳登録済みスレッドでは、レーン自身の `lane-notify submit` は必須か？**
  - **通知発火の絶対必須条件ではありません**。`scripts/t3-dispatch.sh`（内部で `t3-dispatch-watch` を実行）で発注すると、`run_id`・`--origin`・`--progress`・`--artifact` が即座に台帳登録され、ラン単位の単発デタッチウォッチャー（既定上限 `watchMaxSec = 14400` 秒＝4 時間）が T3 の終了を監視して `verify_and_relay()` を発火します。加えて定期 `reconcile` LaunchAgent（`local.muse-notify-relay.reconcile`）が 10 分間隔で登録済み dispatch を巡回回収します。
  - **ただし、`完了` 判定には `PROGRESS.md` の更新または指定 `--artifact` の作成・更新が必須です**：
    - T3 上で `status = completed` になっても、`_verify_artifacts()` が「`PROGRESS.md` が発注時刻（`dispatchedAt`）以降に更新されていること、またはレーン提出 `--artifact` が実在すること、または発注時指定の `--artifact`（`expectedArtifacts`）が `dispatchedAt` 以降に作成・更新されていること」を検証します。証拠が欠けている場合、リレーは自動的に **`completed_missing_evidence`（区分：`停止`）へ格下げ**します。
    - レーンが `lane-notify submit` を呼ぶと、`--progress` と `--artifact` の一覧が台帳の `candidates[run_id]` へ保存されます。レーン実行中に提出して `deferred_still_running` となった場合でも候補は保持され、後続のウォッチャーまたは定期 `reconcile` が終了検知時に引き継いで照合に使います。
- **定期 `reconcile` LaunchAgent と Watchdog まわりの制約**：
  - [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh)（`scripts/install-launchd.sh` からも自動呼出し）により、常駐リレーと同じ GUI セッション（`gui/<uid>`）で動作する LaunchAgent `local.muse-notify-relay.reconcile` が導入されます。**600 秒（10 分）間隔**で [`scripts/run-reconcile.sh`](./scripts/run-reconcile.sh)（`t3-lane-relay reconcile`）を実行し、タイムスタンプ付き JSON ログを `~/.muse-relay/logs/reconcile.log`（標準エラー：`reconcile.err.log`）へ出力します。
  - **10 分間隔（`StartInterval = 600`）の選定理由**：通常の即時完了は単発ウォッチャーが数秒〜15 秒間隔で検知するため、定期 `reconcile` の役割は 4 時間超の長時間ラン・ウォッチャー異常終了・一時通信断からの安全な回収に限定されます。10 分間隔であれば取りこぼし時の遅延を最大 10 分以内に抑えつつ、待機時の負荷もごく軽量（1 日 144 回の軽量 JSON 確認のみ）に保てます。
  - `reconcile` は既に最終確定の `sent_acked`（格下げなし）に達した dispatch を巡回対象から除外し、`pending_send` または `retry_waiting` かつ `attempts < maxRetryAttempts`（既定 3 回）のイベントだけを再送します。再送上限超過（`pending_watchdog_recovery`）、タイムアウトによる受理不明（`send_unknown`）、恒久 4xx（`rejected_permanent`）、宛先未設定（`blocked_no_session_id`）は自動再送されないため、`t3-lane-relay list-pending` で確認してください。

#### 2.2 他のサイドチャットから発注したレーンでも、完了報告は元の依頼先チャットへ戻るか？（宛先解決の仕組みと制約）

- **リレー本体の配達先は常に「単一の固定サイドチャット UUID」1 箇所のみ**：
  - [`src/service.py`](./src/service.py) は `notify-relay.sock` で `op`, `eventRefId`, `category`, `dedupKey` 以外のキー（`session_id` 等）を `forbidden_fields` として拒否し、起動時に `~/.muse-relay/config.json`（`notifyRelay.sessionId` / `MUSE_RELAY_SESSION_ID`）で固定された単一の UUID サイドチャットへしか送信しません。
  - 送信本文も `[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|停止|失敗>` の定型 1 行のみで、元チャット ID は本文に含まれません。
  - したがって、メインチャットから発注した案件も、別のサイドチャットから発注した案件も、**リレーが届ける通知はすべて同じ固定配達先サイドチャットへ着地**します。
- **元の依頼先チャット（`originChannel`）の解決の仕組み**：
  - 発注時に `t3-dispatch-watch ... --origin "<元の依頼先チャット識別子>"`（または `t3-lane-relay register-dispatch --origin ...`）で指定した値は、台帳の `dispatches[runId].originChannel` および検証済みイベントの `events[dedupKey].dispatchSnapshot.originChannel` にメタデータ文字列として記録されます（省略時の既定値は `"main"`）。
  - 固定配達先サイドチャットで通知を受けた Muse アシスタントが `t3-lane-relay show <eventRefId>` を実行すると、`event.dispatchSnapshot.originChannel` とともに `workDir`・`progressPath`・`artifactVerification` を取得できます。
- **制約**：
  - `muse-notify-relay` 本体には、複数の別サイドチャットへ直接ポスト・自動転送する機能はありません。
  - 元の依頼先チャットへ報告を戻せるかどうかは、① 発注時に `--origin` へ元チャット識別子を明示指定すること（自由文字列で省略時は `"main"`）、および ② 固定配達先サイドチャット側で起動した Muse アシスタントが `t3-lane-relay show <eventRefId>` を読み取り、`originChannel` に従って元チャットへ報告を返す運用・機能に依存します。
  - 固定サイドチャットへの HTTP 200 配達自体は実機確認済みですが、固定サイドチャットでのアシスタント自動起動および別サイドチャット／メインチャットへの報告戻しは実機未検証です。

---

### 3. レーン側の手順（実行エージェントの義務）

Muse からの発注タスクを担当する全レーンは、同梱の共通スキル [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md)（`scripts/install.sh` により各エージェントのスキルディレクトリへリンク済み）に従って動作します。

#### 適用条件
- **使うとき**：Muse からの発注タスクで、対象作業フォルダに `PROGRESS.md` と発注 ID（`task-id` / `thread-id` / `run-id`）があり、**完了・停止（本人操作待ち等）・失敗** のいずれかでターンを終えるとき。
- **使わないとき**：Muse 依頼ではない単独作業、途中経過のメモのみ、または発注 ID がない雑談・単発質問。

#### 手順 1：既存の `PROGRESS.md` を確定・保存する（提出前の必須条件）
新しい別名台帳は作らず、対象作業フォルダ内の既存 `PROGRESS.md` へ追記して保存します。
- **完了（`completed`）**：対象版、主要成果物の絶対パス、確認した根拠（実行テスト・結果）、未確認事項。
- **停止（`stopped`）**：停止地点、本人操作待ちや依存先の詳細、再開条件。
- **失敗（`failed`）**：失敗原因、残存影響、フォールバック先または次の一手。

#### 手順 2：`lane-notify submit` を 1 回だけ実行する

```bash
lane-notify submit \
  --task-id "<発注タスクID>" \
  --thread-id "<T3スレッドID (例: mcp:...)>" \
  --run-id "<T3ランID>" \
  --status "<completed|stopped|failed>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "<対象版 (例: r1)>"
```

- `--artifact` は主要成果物が複数ある場合に繰り返し指定できます（`workDir` 外のパスは拒否されます）。
- 任意本文や送信先チャットは渡せません。

#### 手順 3：JSON の `outcome` に従ってターンを終了する

| `outcome` | 意味 | レーンの次の動作 |
|---|---|---|
| `sent_acked` | 中継が T3・成果物を独立照合し Muse が受理済み | そのままターンを終了する（検収合格とはみなさない） |
| `deferred_still_running` | 現ランが T3 上で実行中のため候補メタデータを保留保存 | 正常。再試行・待機せずそのまま終了する（終了確定後にウォッチャーまたは `reconcile` が確定通知する） |
| `duplicate_suppressed` | 同一 `(taskId, runId, terminalStatus, revision)` で既報 | 再送せずそのまま終了する |
| `retry_waiting` / `pending_watchdog_recovery` / `send_unknown_requires_history_check` | 一時障害または応答不明のため中継側で保留 | 再送ループや別経路送信を試みず、`PROGRESS.md` 確定済みのまま終了する |
| `rejected` / `rejected_permanent` / `blocked_no_session_id` / コマンド失敗 | 未登録の発注・旧版・担当不一致・入力不正・恒久 4xx | 理由を `PROGRESS.md` に 1 行追記して終了する |

#### レーン側の禁止事項
- SDK トークン、Keychain、`pairing.json`、`notify-relay.sock`、汎用送信コマンドを参照・探索・呼び出ししない。
- `PROGRESS.md` を更新せずに `completed` 候補を提出しない。また、失敗や未完了を `completed` として提出しない。
- 通知到達を待つためのポーリングや `sleep` ループを行わない。

---

### 4. 発注側（Muse アシスタント／オーケストレーター）の手順

#### 4.1 発注の標準手順（必須：`scripts/t3-dispatch.sh`／`t3-dispatch` を使用）

新規・追加発注は生の `t3 thread start|send` を使わず、必ず [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh)（`scripts/install.sh` により `~/.local/bin/t3-dispatch` へリンク済み）を使用してください。1 コマンドで次を一括実行します：
1. `t3 thread start|send --json` でスレッド起動／追加指示
2. 直後に `run_id`・`--origin`・`--progress`・`--artifact`（複数可）を `~/.muse-relay/relay-ledger.json` へ自動登録（`register-dispatch`）
3. 単発デタッチウォッチャー（`t3-dispatch-watch watch`）を起動（万一取りこぼしても定期 `local.muse-notify-relay.reconcile` が 10 分間隔で回収）

```bash
# 新規スレッドを発注（--task-id は省略すると自動採番）
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "作業指示（PROGRESS.md パス・成果物・revision・完了時の共通スキル提出指示を含める）..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "side-chat:<元の依頼先チャット識別子>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r1"

# 既存スレッドへ追加発注
t3-dispatch send \
  --task-id "task-20261229-01" \
  --thread-id "mcp:..." \
  --work-dir "/path/to/workspace" \
  --prompt "追加指示..." \
  --origin "side-chat:<元の依頼先チャット識別子>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r2"
```

- メインチャット以外のサイドチャットから発注するときは、必ず `--origin` に元の依頼先チャット識別子を明示してください（省略時は `"main"`）。
- `--progress`（省略時は `<workspace>/PROGRESS.md`）と `--artifact`（複数回指定可）で期待成果物を登録できます。長文ブリーフは `--prompt-file <path>`（または `--prompt -` で標準入力）も使えます。
- 同一 `--task-id` で再発注すると、前の `runId` は自動で `superseded: true` となり旧版の誤報を防ぎます。
- 単発ウォッチャーを起動せずレーン提出＋定期 `reconcile` のみで運用する場合のみ `--no-watch` を付けます。

#### 4.2 すでに動いている T3 スレッドを後から対象へ組み込む場合

`t3-dispatch-watch` を通さず直接起動した既存スレッドを通知対象にしたい場合は、`register-dispatch` で台帳へ登録します。

```bash
t3-lane-relay register-dispatch \
  --task-id "task-existing-01" \
  --thread-id "mcp:..." \
  --run-id "run:..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "main" \
  --work-dir "/path/to/workspace" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --revision "r1"
```

登録後、単発ウォッチャー（`t3-dispatch-watch watch --task-id ... --thread-id ... --run-id ...`）を起動するか、完了後に `t3-lane-relay reconcile` を実行します。

#### 4.3 通知受信・照会・検収記録

固定配達先サイドチャットに `[MUSE-RELAY-EVENT] ref=evt-... status=<完了|停止|失敗>` が届いたら、参照 ID で証跡を照会して検収します。

```bash
# 1. T3 実行結果・成果物ハッシュ・originChannel を照会
t3-lane-relay show evt-20261229...

# 2. 実物と PROGRESS.md を検収し、dispatchSnapshot.originChannel の元チャットへ報告したあと検収済みを記録
t3-lane-relay mark-inspected evt-20261229... --note "検収完了・元チャットへ報告済み"
```

#### 4.4 定期 `reconcile` LaunchAgent と未着・保留イベントの回収

```bash
# 10 分間隔の定期 reconcile LaunchAgent を導入／再読込（`muse-relay install` でも自動導入）
bash scripts/install-reconcile-launchd.sh

# 定期 LaunchAgent の状態と直近の reconcile ログを確認
launchctl print "gui/$(id -u)/local.muse-notify-relay.reconcile" | head -n 30
tail -n 20 ~/.muse-relay/logs/reconcile.log

# 台帳を変更せずに未完了 dispatch・再送待ち件数を点検
t3-lane-relay reconcile --dry-run

# 手動で単発回収を実行（登録済み dispatch の再照合＋上限未満の再送実行）
t3-lane-relay reconcile

# 未送信（send_unknown / pending_watchdog_recovery 含む）および未検収イベントの一覧確認
t3-lane-relay list-pending

# send_unknown が Muse 履歴に未着と人間／アシスタントが確認できた場合のみ 1 回だけ再送許可
t3-lane-relay confirm-undelivered evt-20261229...
t3-lane-relay reconcile
```

---

### 5. 配達先サイドチャットセッションの役割

- **単一固定の UUID サイドチャット**：Muse VM はサイドチャット `session_id` に UUID 形式（`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`）を要求し、非 UUID スラッグは HTTP 400（`invalid_params: invalid session_id`）で恒久拒否されます。初回インストール／セットアップ時に UUIDv4 が自動生成され `~/.muse-relay/config.json` の `notifyRelay.sessionId` へ保存されます（明示指定する場合は `muse-relay setup --notify-session <uuid>`）。
- **Fail-Closed 保護**：`notifyRelay.sessionId` が未設定または非 UUID の場合、`MuseRelayService` はメインチャットへフォールバックせず、`blocked_no_session_id` として送信を遮断します。
- **会話の分離**：メインチャットや音声会話用サイドチャットと独立させることで、定型通知イベントが通常会話へ混線するのを防ぎます。
- **通知受信ボックス／起動トリガーとしての位置づけ**：このセッションへ届くのは参照 ID と区分のみの 1 行定型文（`[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|停止|失敗>`）です。成果物パス・ハッシュ・元の依頼先（`originChannel`）はローカル台帳に留め、受信側が `t3-lane-relay show <eventRefId>` で参照して検収・元チャット報告へつなげます。

---

### 6. トラブル時の確認コマンド

#### 基本の確認コマンド一覧

```bash
# 1. 常駐サービス・WSS 接続・Keychain トークン読込元・BLE 名・固定サイドチャット UUID を確認
muse-relay status
muse-relay status --json

# 2. 非破壊の 7 項目点検（Keychain 署名・ソケット権限・セキュリティ検証・t3 CLI・reconcile 接続）
muse-relay verify

# 3. 実機ライブ配達テスト（隔離一時台帳で定型通知を 1 件送信。本番台帳は汚さない）
muse-relay verify --live

# 4. 本番台帳のサマリ・保留イベント一覧・reconcile 事前点検
t3-lane-relay status
t3-lane-relay list-pending
t3-lane-relay reconcile --dry-run

# 5. 常駐サービス・定期 reconcile・単発ウォッチャーのログ確認（トークン値は出力されない）
tail -n 50 ~/.muse-relay/logs/service.err.log
tail -n 50 ~/.muse-relay/logs/reconcile.log
tail -n 50 ~/.muse-relay/logs/relay-watch.log
```

#### 代表的な症状と対処

| 症状 | 主な原因 | 確認・対処 |
|---|---|---|
| `Service: stopped` | LaunchAgent が停止または未読込 | `muse-relay install` で再起動し、`tail -n 50 ~/.muse-relay/logs/service.err.log` を確認 |
| `State: unpaired` / `connecting` | 未ペアリング、または一時的な通信断 | `muse-relay status` を確認。未ペアリングなら `muse-relay setup`（初回 BLE `MG-mac`／`macOS-Network`）。ペア済みならネットワークと `service.err.log` を確認 |
| `SDK Token: unset` | Keychain にトークン未登録 | `muse-relay token`（非表示入力）のあと `muse-relay install` を実行 |
| `blocked_no_session_id` / `invalid_notify_session_id_format` | `notifyRelay.sessionId` が空または非 UUID | `muse-relay setup --skip-token --skip-pair --skip-verify` で UUIDv4 を自動生成（または `--notify-session <uuid>` 指定）し、`muse-relay verify --live` で確認 |
| `rejected`（`unregistered_dispatch`） | `t3-dispatch-watch` / `register-dispatch` を通さずに起動されたスレッド | `t3-lane-relay register-dispatch` で台帳へ登録してから `t3-lane-relay reconcile` を実行 |
| `完了` ではなく `停止`（`completed_missing_evidence`）で届く | `PROGRESS.md` が発注時刻以降に未更新、かつ実在する `--artifact` 申告なし | 作業フォルダ内の `PROGRESS.md` を更新して保存し、再提出または再照合する |
| `rejected_permanent`（HTTP 4xx） | Muse VM による恒久拒否（`session_id` 不正・トークン失効等） | `t3-lane-relay list-pending` と `service.err.log` で `httpStatus` と `error` を確認し、設定／トークン修正後に `muse-relay verify --live` で再確認 |
| `send_unknown` | Muse 応答タイムアウトによる受理不明 | Muse 側サイドチャット履歴を目視確認し、未着と確定できた場合のみ `t3-lane-relay confirm-undelivered <eventRefId>` → `t3-lane-relay reconcile` |
| `pending_watchdog_recovery` | 一時障害で再送上限（3 回）到達 | `muse-relay status` が `connected` か確認し、`t3-lane-relay list-pending` と `service.err.log` を点検 |
