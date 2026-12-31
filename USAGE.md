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
| **Orchestrator (Muse assistant)** | `scripts/t3-dispatch.sh` (`t3-dispatch`), `t3-lane-relay` | Always dispatch via the standard wrapper (`--origin`, `--origin-session-id`, `--progress`, `--artifact`, `--revision`), inspect verified events via `show`, mark inspected, report back in the requester chat | Starting raw `t3 thread start` without registering in the ledger, or relying on lane self-reports without independent verification |
| **Execution lane (T3 coding agent)** | `skills/lane-completion-notify/SKILL.md`, `lane-notify submit` | Finalize `PROGRESS.md`, submit structured candidate metadata once at terminal boundaries (`completed` / `stopped` / `failed`) | Reading tokens/Keychain/pairing files/sockets, sending free-form messages, specifying destination sessions, polling for delivery |
| **Local relay (`local.muse-notify-relay`)** | `notify-relay.sock` (`0600`), `MuseRelayKeychainHelper` | Independently verify via `t3 thread show --json` + local `PROGRESS.md`/artifacts, deduplicate, push fixed-template alert over WSS directly to the dispatch's trusted `originSessionId` (or fall back to the configured fixed UUID side chat when unset) | Accepting arbitrary text, accepting socket-level `session_id` / `originSessionId` overrides, executing remote shell/file commands |

---

### 2. Coverage, Triggers & Routing Constraints (Code-Verified Facts)

Understanding the exact boundaries of the current implementation prevents missed notifications and wrong assumptions.

#### 2.1 Are pre-existing or unregistered T3 threads covered by `reconcile`? Is lane submission mandatory?

- **Ledger registration is strictly required for all notifications**:
  - `verify_and_relay()` in [`src/notify_relay.py`](./src/notify_relay.py) looks up `dispatches[run_id]` in `~/.muse-relay/relay-ledger.json` first. Any unregistered `run_id` is immediately rejected with `outcome: "rejected", error: "unregistered_dispatch"`.
  - `t3-lane-relay reconcile` iterates **only** over non-superseded `dispatches` and eligible retryable `events` already recorded in `relay-ledger.json`. It does **not** scan `t3 thread list` to discover threads launched outside the relay.
  - **Consequence**: T3 threads started *before* this relay was deployed — or launched directly via plain `t3 thread start` / MCP `t3_thread_launch` without [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (`t3-dispatch`) or `t3-lane-relay register-dispatch` — **will NOT produce notifications automatically** (neither via `reconcile` nor via `lane-notify submit`) unless the orchestrator explicitly registers them with `t3-lane-relay register-dispatch`. Therefore, **orchestrators must always dispatch new/follow-up runs through `scripts/t3-dispatch.sh` (or `~/.local/bin/t3-dispatch`)**.
- **For ledger-registered dispatches, is `lane-notify submit` strictly mandatory?**
  - **Not strictly required to fire a notification**, because `scripts/t3-dispatch.sh` (`t3-dispatch-watch`) registers `run_id`, `--origin`, `--progress`, and repeatable `--artifact` paths and spawns a detached per-run watcher (`t3-dispatch-watch watch`, default lifetime `watchMaxSec = 14400` s / 4 hours) that monitors `t3 thread show --json` until a terminal status is reached; the periodic `reconcile` LaunchAgent (`local.muse-notify-relay.reconcile`) also sweeps registered dispatches every 10 minutes.
  - **However, `PROGRESS.md` finalization and/or updating the declared `--artifact` files are required for `完了` (`completed`) verification**:
    - T3 must report `completed`. Registered evidence must be fresh. Candidate-only artifacts inside the workspace must also be fresh. Missing evidence yields `completed_missing_evidence` (`証拠未確認`).
    - Calling `lane-notify submit` additionally records lane-declared `--progress` and `--artifact` paths under `candidates[run_id]` in the ledger. Even when called while the lane's own T3 run is still active (returning `deferred_still_running`), those declared paths are preserved and reused when the watcher or periodic `reconcile` verifies the finished run.
- **T3 status classification (terminal vs. non-terminal)**:
  - Events are created and sent **only** when `t3 thread show --json` reports a **true terminal status**:
    - `completed` → `完了` with evidence, otherwise `証拠未確認`
    - `failed`, `errored` → `失敗`
    - `cancelled`, `canceled`, `interrupted`, `stopped` → `停止`
  - **Non-terminal statuses** (`running`, `queued`, `pending`, `starting`, `in_progress`, `waiting`, `needs_input`) return `deferred_still_running` and **never create or send an event**. Both the per-run watcher and periodic `reconcile` keep polling until a true terminal status is reached.
  - Because `dedupKey` includes `terminalStatus` and `reconcile` treats only terminal `sent_acked` events as final, even if a legacy misclassified non-terminal (`waiting`) event already exists in the ledger for a run, it does **not** suppress a subsequent `completed` (`完了`) event and will not be retried by `reconcile`.
- **Periodic `reconcile` LaunchAgent & watchdog constraints**:
  - [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh) (also invoked by `scripts/install-launchd.sh`) installs a GUI-session LaunchAgent (`local.muse-notify-relay.reconcile`) that runs [`scripts/run-reconcile.sh`](./scripts/run-reconcile.sh) (`t3-lane-relay reconcile --ensure-service`) every **600 seconds (10 minutes)** and appends timestamped JSON records to `~/.muse-relay/logs/reconcile.log` (stderr: `reconcile.err.log`).
  - The periodic job runs `t3-lane-relay reconcile --ensure-service`. `KeepAlive=true` restarts a loaded service after exit. The sweep checks the GUI job and socket `status` before delivery. It uses `bootstrap` for an unloaded job and `kickstart -k` for a persistently unresponsive socket. Check `serviceHealth.state` in `~/.muse-relay/logs/reconcile.log` and `serviceRecoveries` in the ledger (last 100 recoveries or failures).
  - Only a responsive, loaded service counts as `healthy` or `recovered`. A `failed` sweep exits nonzero before consuming retries. Plain manual `reconcile` skips service control. `--dry-run` never restarts anything. Recovery requires a logged-in GUI session and the periodic job. Stop that job first for planned downtime. Run `npm run install:service` after upgrading to refresh both plists.
  - `reconcile` skips T3 queries for runs with a final non-downgraded event, and only retries events in `pending_send` or `retry_waiting` with `attempts < maxRetryAttempts` (default `3`). Events in `pending_watchdog_recovery` (retry cap reached), `send_unknown` (timeout / ambiguous ack), `rejected_permanent` (permanent 4xx), or `blocked_no_session_id` are **never auto-resent**; inspect them with `t3-lane-relay list-pending`.

The watcher and `reconcile` can follow a higher T3 run ordinal on the same open thread. They check the assigned provider and model, keep the original dispatch time, evidence requirements and destination, and mark the old run superseded. A separate registered run or a terminal event prevents automatic takeover. Once a higher ordinal is registered, periodic checks skip T3 queries for older ordinals while retaining their delivery history and eligible retries. A lane claim cannot advance the ledger. Use `t3-lane-relay show <eventRefId>` to inspect `dispatchSnapshot.threadId`, `runId`, `continuedFrom` and `originChannel`.

The service rejects unknown or mismatched ledger references (`unverified_ledger_event`). Only a matched dispatch without an origin UUID can use the fixed session. This includes legacy records and `verify --live` probes, which use a synthetic thread and persist as `originChannel=verify-live`. Probe files are temporary. Live verification uses a dry run for reconciliation to avoid sending unrelated events.

#### 2.2 Do tasks dispatched from another side chat deliver directly to that original chat? (Direct routing & fallback)

- **Direct delivery to `originSessionId` (when registered by the orchestrator)**:
  - At dispatch time, the trusted orchestrator passes `--origin-session-id "<origin-side-chat-uuid>"` via [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (`t3-dispatch`) or `t3-lane-relay register-dispatch`. The UUID is strictly validated and stored in `dispatches[runId].originSessionId` (and copied to `events[dedupKey].dispatchSnapshot.originSessionId`).
  - When a verified event is sent over `notify-relay.sock`, [`src/service.py`](./src/service.py) looks up `(eventRefId, dedupKey)` in the local `0600` ledger (`MUSE_RELAY_LEDGER`, default `~/.muse-relay/relay-ledger.json`), verifies the non-superseded dispatch linkage, and delivers the fixed alert beginning with `[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|証拠未確認|停止|失敗>` **directly to `originSessionId`** (`routing: "origin_session"`).
  - The receiving assistant in that originating side chat then runs `t3-lane-relay show <eventRefId>` to inspect verified artifacts and `PROGRESS.md` without needing a hop through another chat.
- **Fallback / audit fixed side-chat session**:
  - If `--origin-session-id` was not registered on the dispatch, delivery falls back to the configured fixed UUID side chat (`notifyRelay.sessionId` / `MUSE_RELAY_SESSION_ID`, `routing: "fallback_session"`).
  - `--origin "<chat-reference>"` (default `"main"`) continues to be stored as human-readable metadata in `dispatchSnapshot.originChannel` for `t3-lane-relay show`.
- **Security invariant (non-negotiable)**:
  - For `send_verified_event`, `notify-relay.sock` strictly accepts **only** `{op, eventRefId, category, dedupKey}`. Any socket payload containing `session_id`, `sessionId`, `originSessionId`, or any other extra field is immediately rejected with `forbidden_fields`.
  - `lane-notify submit` has no destination/session flags and rejects `--origin-session-id` / `--session-id`.
  - Destination UUIDs come **exclusively** from trusted orchestrator `register-dispatch` entries in the local `0600` ledger (or the local config fallback). Corrupted non-UUID values fail closed (`invalid_origin_session_id`).

---

### 3. Execution Lane Procedure

All coding-agent lanes handling Muse-dispatched tasks follow the bundled common skill [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md) (symlinked into each agent's skills directory by `scripts/install.sh`).

#### When to use / not use
- **Use** when finishing a turn at a terminal boundary (**completed**, **stopped / waiting for user**, or **failed**) on a Muse-dispatched task with `PROGRESS.md` and dispatch IDs (`task-id`, `thread-id`, `run-id`).
- **Do not use** for ad-hoc local work not dispatched by Muse, intermediate progress notes, or sessions without dispatch IDs.

#### Step 1: Finalize existing `PROGRESS.md` (Required before submitting)
Update and save the existing `PROGRESS.md` at the registered path (do not create a separate ledger file):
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

- Repeat `--artifact` for multiple outputs. External files require exact dispatch registration.
- Free-form message bodies and destination overrides are not accepted.

#### Step 3: Handle the JSON `outcome` and end your turn

| `outcome` | Meaning | Lane Action |
|---|---|---|
| `sent_acked` | Relay verified T3 + artifacts and Muse accepted the alert | End the turn (do not treat as user/orchestrator acceptance) |
| `deferred_still_running` | Current T3 run is still in a non-terminal state (`running`, `waiting`, etc.); candidate metadata was saved without emitting an event | Normal — do **not** retry or sleep; end the turn so the watcher / `reconcile` delivers once T3 marks the run terminal |
| `duplicate_suppressed` | Same `(taskId, runId, terminalStatus, revision)` already sent | End the turn without resending |
| `retry_waiting` / `pending_watchdog_recovery` / `send_unknown_requires_history_check` | Transient failure or ambiguous ack retained by relay | Do **not** retry-loop or use alternate channels; end the turn with `PROGRESS.md` saved |
| `rejected` / `rejected_permanent` / `blocked_no_session_id` / CLI error | Unregistered dispatch, stale revision, mismatched provider/model, invalid input, or permanent 4xx | Append a 1-line note of the reason to `PROGRESS.md` and end the turn |

#### Lane Prohibitions
- Never inspect, search for, or invoke SDK tokens, Keychain items, `pairing.json`, `notify-relay.sock`, or generic send commands.
- Never submit `completed` before updating `PROGRESS.md`, and never misreport failure/incomplete work as `completed`.
- Never run sleep/polling loops waiting for delivery.

---

### 4. Orchestrator (Muse Assistant) Procedure

#### Decision API before dispatch

Both `t3-dispatch start` and `send` check the brief locally before dispatch. Explicit Shiro production, prohibited DeepSeek routing and irreversible instructions without verifiable approval stop with `decision_blocked`. Missing fallback or exclusions and advice failures warn and continue. Match `checkId` against `~/.muse-relay/logs/decision-checks.jsonl`. [Checks, limits and remediation](./docs/decision-advice.md)

Use either generation command below. Set `id` to a returned record ID for `show`. From the checkout, `bin/decision-api` works with Node.js 22+ without installing the relay.

```sh
decision-api --request 'メモを検索したい' --decision 'タイトルと本文を検索し、新しい順に表示する'
decision-api --stdin < examples/decision-request.json
decision-api list
decision-api show "$id"
```

Supply nonempty strings for `request` (original summary) and `decision` (Shiro's plan). By default this returns local template todos without history. For approved input only, add `--classification public --allow-external` (or `personal`, JSON `classification` and `externalAllowed: true`). This enables history and sends only those two text fields to Gemini outside SSH via `~/.local/bin/gemini-api`. Use a logged-in GUI session for Keychain access on the mini. Keep secrets out of inputs. History is plaintext under `~/.decision-api/history/` (directory 0700, files 0600). Listing and lookup are local. `list` warns on unreadable entries and displays the remaining records. `show` fails for a damaged entry.

Use `decision-api --advise` with JSON on stdin for local advice only. SSH skips Gemini. See [local policy](docs/decision-advice.md). Check `source` before dispatch. A missing CLI, authentication error, 60-second timeout, provider failure or invalid response returns `source: "template"` and `fallbackReason` with exit code 0. Each nonblank plan line becomes one todo. Refine generic criteria before dispatch. Invalid input or failed storage exits nonzero.

For `source: "gemini"` also review each `todos[]` entry against the decision. Include the record ID if saved, `title`, `content` and `acceptanceCriteria` in the prompt file for §4.1. Use `recommendedLane` as advice. Shiro selects the provider and model and dispatches explicitly.

#### 4.1 Standard dispatch procedure (always use `scripts/t3-dispatch.sh` / `t3-dispatch`)

Always use [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (symlinked as `~/.local/bin/t3-dispatch` by `scripts/install.sh`) instead of raw `t3 thread start|send`. In one command it:
1. Calls `t3 thread start|send --json`
2. Immediately calls `register-dispatch` in `~/.muse-relay/relay-ledger.json` with `run_id`, `--origin`, `--origin-session-id` (direct or inherited UUID), `--progress`, and repeatable `--artifact`
3. Spawns the detached per-run watcher (`t3-dispatch-watch watch`), backed up by the periodic `local.muse-notify-relay.reconcile` LaunchAgent

```bash
# Start a new T3 thread (auto-generates --task-id if omitted)
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "Task brief (include PROGRESS.md path, expected outputs, and revision)..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "side-chat:<origin-chat-name>" \
  --origin-session-id "<origin-side-chat-uuid>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r1"

# Send a follow-up prompt to an existing T3 thread
t3-dispatch send \
  --task-id "task-20261229-01" \
  --thread-id "mcp:..." \
  --work-dir "/path/to/workspace" \
  --prompt "Follow-up instruction..." \
  --origin "side-chat:<origin-chat-name>" \
  --origin-session-id "<origin-side-chat-uuid>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r2"
```

Use the requester chat UUID for `--origin-session-id`. For scheduled work, save that UUID when scheduling or pass `--origin-from-run-id "<requester-run-id>"` to inherit it from one exact ledger record. Never infer it from a project or the latest chat. The wrapper rejects missing, invalid and fixed fallback UUIDs before T3 starts. Manual `register-dispatch` requires the requester UUID. The synthetic `verify-live` probe uses only `fallback_session`.

Register external evidence with absolute `--progress` or `--artifact` paths. Only the registered canonical files qualify, never neighboring files or redirected links. External evidence must be updated between dispatch and T3 completion (one second tolerance, upper bound when available). A completed run without evidence reports `証拠未確認` (awaiting evidence), remains eligible for reconciliation and does not count as verified completion. Restart the relay service after upgrading.

**Dispatch and recovery safeguards**

- New assignments require a requester UUID. Only live probes and legacy records without a requester use the fixed fallback. A duplicate run ID or older ordinal cannot replace an assignment. Missing or inconsistent T3 identities defer verification.
- Relative evidence paths start in the work directory. The registered journal takes precedence over a submitted path. Workspace files, including candidate artifacts, must meet the same time window as external evidence. When evidence arrives, an unsent warning becomes `superseded_evidence`. A verified completion stays final.
- The service claims each send before contacting Muse. A lost ACK requires a history check. A missing socket, offline connection or full queue increments `deferrals` without using the send budget. The watcher or next periodic sweep drains due deliveries after recovery.
- Ordinary verification sends no event. A failed preflight prevents a live send. Each successful `--live` check retains one labeled probe in the ledger. Periodic reconciliation never retries probes.
- Pass `--origin` as a human-readable label (omitting it stores `"main"`).
- Pass `--progress` (defaults to `<workspace>/PROGRESS.md`) and repeatable `--artifact` for expected outputs. `--prompt-file <path>` (or `--prompt -` via stdin) is also supported for longer briefs.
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
  --origin "side-chat:<origin-chat-name>" \
  --origin-session-id "<origin-side-chat-uuid>" \
  --work-dir "/path/to/workspace" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --revision "r1"
```

Then either start a single-run watcher (`t3-dispatch-watch watch --task-id ... --thread-id ... --run-id ...`) or run `t3-lane-relay reconcile`.

#### 4.3 Receiving, inspecting, and acknowledging events

Keep parsing the first line unchanged. The second line identifies the task and the original UTC end time. For example, a delivery at least 600 seconds late reads

```text
[MUSE-RELAY-EVENT] ref=evt-20261229010000-123456789abc status=完了
task=phase-2 completedAt=2026-12-29T01:00:00Z 【遅延配達】
```

The timestamp comes from the verified run. When the CLI omits it, the relay optionally reads only the matching thread/run's `completed_at` from the local T3 run projection (`$T3CODE_HOME/userdata/statev2.sqlite`, default home `~/.t3`, read-only). If unavailable, `observedAt` identifies the first ledger observation and supplies the lower bound for delay. Neither time authorizes delivery. `【検証プローブ】 provider=verify-probe` marks a live check. Neither a probe nor a recovery requires task review.

After a successful watchdog repair, the fixed chat receives one `[MUSE-RELAY-RECOVERY]` with `reason` (unloaded or socket_unresponsive), `actions` and `recoveredAt`. Overlapping checks serialize. The socket accepts only `op=send_recovery` and a pending ledger `recoveryId` for this operation. Disconnected notices stay pending until another sweep. An ambiguous send stays `send_unknown` without automatic replay. Inspect `serviceRecoveries[].notice` for delivery status.

When `[MUSE-RELAY-EVENT] ref=evt-... status=<完了|証拠未確認|停止|失敗>` arrives in the originating side chat (or the fixed fallback side chat if `originSessionId` was unset):

```bash
# 1. Inspect verified T3 status, artifact hashes, originChannel, originSessionId, and delivery.routing
t3-lane-relay show evt-20261229...

# 2. Verify actual artifacts / PROGRESS.md, report the result in the chat, then mark inspected
t3-lane-relay mark-inspected evt-20261229... --note "verified and reported"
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

### 5. Role of Side-Chat Routing & the Fallback/Audit Session

- **Direct per-dispatch side-chat routing (`originSessionId`)**: When the orchestrator registers `--origin-session-id <uuid>`, `MuseRelayService` resolves that trusted UUID from the local `0600` ledger and delivers the alert directly to the originating side chat (`routing: "origin_session"`).
- **Fixed fallback & audit UUID (`notifyRelay.sessionId`)**: Muse VM enforces UUID format (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`) for side-chat `session_id` (non-UUID slugs fail permanently with HTTP 400 `invalid_params: invalid session_id`). On first install/setup, `muse-relay` auto-generates a UUIDv4 and persists it to `~/.muse-relay/config.json` (`notifyRelay.sessionId`), or accepts a user-chosen UUID via `muse-relay setup --notify-session <uuid>`. Dispatches without `originSessionId` (including registered `verify --live` probes) deliver to this fallback session (`routing: "fallback_session"`).
- **Fail-closed safety**: If neither a valid ledger `originSessionId` nor a valid fallback `notifyRelay.sessionId` is available (or if a ledger `originSessionId` is corrupted/non-UUID), `MuseRelayService` refuses the send (`blocked_no_session_id` / `invalid_origin_session_id`) rather than falling back to the main chat.
- **Local evidence**. Full details (`workDir`, `progressPath`, `artifactVerification`, `originChannel`, `originSessionId`) remain in the local ledger and are fetched via `t3-lane-relay show <eventRefId>`.

---

### 6. Troubleshooting & Health-Check Commands

#### Quick diagnostic commands

```bash
# 1. Check LaunchAgent, WSS connection, Keychain token source, BLE identity, and fixed side-chat UUID
muse-relay status
muse-relay status --json

# 2. Non-destructive 7-point preflight check (Keychain codesign, socket perms, security probes, t3 CLI, reconcile)
muse-relay verify

# 3. Live end-to-end check (sends 1 controlled test event with a persistent ledger reference)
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
| `blocked_no_session_id` / `invalid_origin_session_id` / `invalid_notify_session_id_format` | `notifyRelay.sessionId` is empty/non-UUID, or registered `originSessionId` is invalid | Pass a valid UUID to `--origin-session-id` (or run `muse-relay setup --skip-token --skip-pair --skip-verify` to fix fallback `notifyRelay.sessionId`), then `muse-relay verify --live` |
| `rejected` (`unregistered_dispatch`) | Thread was started without `t3-dispatch-watch` / `register-dispatch` | Register via `t3-lane-relay register-dispatch`, then run `t3-lane-relay reconcile` |
| No alert fired while T3 shows `waiting` / `running` | Expected — `waiting`, `needs_input`, `running`, etc. are non-terminal states (`deferred_still_running`) | Wait for T3 to reach a true terminal status (`completed`, `failed`, `cancelled`, etc.); the watcher or 10-minute `reconcile` will fire once terminal |
| `証拠未確認` (`completed_missing_evidence`) | T3 finished but evidence is missing or stale | Inspect `artifactVerification` and check the registered path and timestamp before accepting |
| `rejected_permanent` (HTTP 4xx) | Muse VM permanently rejected the request (e.g., invalid `session_id` or revoked auth) | Inspect `t3-lane-relay list-pending` and `service.err.log` for `httpStatus` and `error`; fix config/auth before re-testing with `muse-relay verify --live` |
| `send_unknown` | Timeout waiting for Muse acknowledgement | Check Muse side-chat history manually. Only if absent, run `t3-lane-relay confirm-undelivered <eventRefId>` then `t3-lane-relay reconcile` |
| `pending_watchdog_recovery` | Transient transport failure hit `maxRetryAttempts` (3) | After confirming recovery and non-delivery, run `confirm-undelivered <eventRefId>` then `reconcile` for one more attempt. See `delivery.lastRecovery` for the previous error. |

---

<a id="日本語"></a>
## 日本語

### 1. 全体構成と役割分担

`muse-notify-relay` は、実行レーンへ認証情報や自由文送信権限を渡さないために、責務を次の 3 層に分離しています。

| 役割 | 入口（CLI／スキル） | 責務 | 禁止事項 |
|---|---|---|---|
| **発注側（Muse アシスタント／オーケストレーター）** | `scripts/t3-dispatch.sh`（`t3-dispatch`）, `t3-lane-relay` | 標準ラッパーで発注（`--origin`・`--origin-session-id`・`--progress`・`--artifact`・`--revision` を一括登録）、受信イベントの `show` 照会・検収記録（`mark-inspected`）、同チャットでの結果報告 | 生の `t3 thread start` で未登録のまま発注すること、独立照合なしでレーンの自己申告のみを鵜呑みにすること |
| **実行レーン（T3 コーディングエージェント）** | `skills/lane-completion-notify/SKILL.md`, `lane-notify submit` | `PROGRESS.md` の確定・保存、区切り（`completed` / `stopped` / `failed`）到達時の候補メタデータ 1 回提出 | トークン・Keychain・ペアリング情報・ソケット参照、自由文送信、配達先セッション指定、到達待ちポーリング |
| **ローカル中継（`local.muse-notify-relay`）** | `notify-relay.sock` (`0600`), `MuseRelayKeychainHelper` | `t3 thread show --json` と `PROGRESS.md`／成果物の独立照合、重複排除、台帳登録済み `originSessionId` への直接定型 WSS 通知（未登録時は固定 UUID サイドチャットへフォールバック） | 任意本文の受理、ソケット経由での `session_id`／`originSessionId` 上書き、リモートシェル／ファイル操作の実行 |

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
    - T3 の `completed` に加え、発注後に更新した登録証拠、または作業フォルダ内で発注後に更新した候補の成果物が必要です。証拠不足時は `completed_missing_evidence`（証拠未確認）になります。
    - レーンが `lane-notify submit` を呼ぶと、`--progress` と `--artifact` の一覧が台帳の `candidates[run_id]` へ保存されます。レーン実行中に提出して `deferred_still_running` となった場合でも候補は保持され、後続のウォッチャーまたは定期 `reconcile` が終了検知時に引き継いで照合に使います。
- **T3 状態の分類ルール（終端状態 vs 非終端状態）**：
  - イベントの作成・送信を行うのは、`t3 thread show --json` が **真の終端状態** を返したときだけです：
    - `completed` → 証拠ありなら `完了`、不足なら `証拠未確認`
    - `failed` / `errored` → `失敗`
    - `cancelled` / `canceled` / `interrupted` / `stopped` → `停止`
  - **非終端状態**（`running` / `queued` / `pending` / `preparing` / `starting` / `in_progress` / `waiting` / `needs_input`）では `deferred_still_running` を返し、**イベントを作成せず送信もしません**。単発ウォッチャーおよび定期 `reconcile` は真の終端状態に達するまで継続待機します。
  - `dedupKey` には `terminalStatus` が含まれており、`reconcile` も終端状態の `sent_acked` のみを完了済みとみなすため、過去に誤判定で送られた非終端（`waiting`）イベントが台帳に残っているランであっても、後続の真の `completed`（`完了`）イベントを潰さず改めて発火できます（また、未送信の旧 `waiting` イベントを `reconcile` が再送することもありません）。
- **定期 `reconcile` LaunchAgent と Watchdog まわりの制約**：
  - [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh)（`scripts/install-launchd.sh` からも自動呼出し）により、常駐リレーと同じ GUI セッション（`gui/<uid>`）で動作する LaunchAgent `local.muse-notify-relay.reconcile` が導入されます。**600 秒（10 分）間隔**で [`scripts/run-reconcile.sh`](./scripts/run-reconcile.sh)（`t3-lane-relay reconcile --ensure-service`）を実行し、タイムスタンプ付き JSON ログを `~/.muse-relay/logs/reconcile.log`（標準エラー：`reconcile.err.log`）へ出力します。
  - 定期ジョブは `t3-lane-relay reconcile --ensure-service` を実行します。登録済みサービスの終了時は `KeepAlive=true` で再起動します。巡回時には配達前に GUI ドメインとソケットの `status` 応答を確認し、未ロードなら `bootstrap`、無応答が続けば `kickstart -k` で復旧します。`~/.muse-relay/logs/reconcile.log` の `serviceHealth.state` と台帳の `serviceRecoveries`（復旧・失敗の直近100件）で結果を確認できます。
  - 登録と応答を確認すると `healthy`（正常）または `recovered`（復旧）になります。`failed`（失敗）の巡回は再送枠を消費せず異常終了します。手動の `reconcile` 単独や `--dry-run` はサービスを操作しません。自動復旧には GUI ログインと定期ジョブの稼働が必要です。計画停止時は先に定期ジョブを停止してください。更新時は `npm run install:service` で両方の plist を反映します。
  - `reconcile` は格下げのない終端イベントを記録済みのランでは T3 への再照会を省き、`pending_send` または `retry_waiting` かつ `attempts < maxRetryAttempts`（既定 3 回）のイベントだけを再送します。再送上限超過（`pending_watchdog_recovery`）、タイムアウトによる受理不明（`send_unknown`）、恒久 4xx（`rejected_permanent`）、宛先未設定（`blocked_no_session_id`）は自動再送されないため、`t3-lane-relay list-pending` で確認してください。

単発ウォッチャーと `reconcile` は、追跡中の同一スレッドで T3 の run ordinal が増えると、担当プロバイダー・モデルを照合し、旧 run を superseded にします。発注日時・証拠条件・宛先は引き継ぎます。別の後続登録や終端イベントがある場合、またはレーンの自己申告だけでは切り替えません。後続の ordinal が登録済みなら、旧世代の配達履歴と再送対象を保持したまま、定期巡回での旧世代への T3 照会を省きます。`t3-lane-relay show <eventRefId>` の `dispatchSnapshot` で `threadId`・`runId`・`continuedFrom`・`originChannel` を確認できます。

サービスは台帳にない参照や照合不一致を `unverified_ledger_event` で拒否します。固定セッションを使えるのは発注元 UUID のない照合済みの旧登録やライブ検証などに限ります。`verify --live` は合成スレッドを使い、`originChannel=verify-live` として台帳に記録します。検証用ファイルは一時保存です。他の案件を送信しないよう巡回確認は dry-run で行います。

#### 2.2 他のサイドチャットから発注したレーンでも、元のサイドチャットへ直接届くか？（直接配達とフォールバック）

- **台帳登録済み `originSessionId` への直接配達（発注側のみが登録可能）**：
  - 発注時に [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh)（`t3-dispatch`）または `t3-lane-relay register-dispatch` で `--origin-session-id "<発注元サイドチャットのUUID>"` を指定すると、UUID 形式を検証したうえで台帳 `dispatches[runId].originSessionId`（およびイベントの `dispatchSnapshot.originSessionId`）へ記録されます。
  - 検証済みイベントの送信時、[`src/service.py`](./src/service.py) はローカル `0600` 台帳（`MUSE_RELAY_LEDGER`、既定 `~/.muse-relay/relay-ledger.json`）から `(eventRefId, dedupKey)` に対応する有効（非 `superseded`）dispatch の `originSessionId` を参照し、従来の先頭行 `[MUSE-RELAY-EVENT] ref=<eventRefId> status=<完了|証拠未確認|停止|失敗>` を維持して **発注元のサイドチャットへ直接配達**します（`routing: "origin_session"`）。
  - 通知を直接受けたそのサイドチャット側のアシスタントが `t3-lane-relay show <eventRefId>` で詳細を引き、そのまま同じチャットで検収・報告できます（固定セッション経由の転送は不要）。
- **登録済みイベントのフォールバック兼監査セッション**：
  - 発注元 UUID がない旧登録やライブ検証では、照合後に固定 UUID サイドチャット（`routing: "fallback_session"`）へ配達します。
  - `--origin "<元の依頼先チャット名>"`（省略時 `"main"`）も引き続き人間向けメタデータとして `dispatchSnapshot.originChannel` に保存されます。
- **セキュリティ不変条件**：
  - `notify-relay.sock` の `send_verified_event` は引き続き `op`・`eventRefId`・`category`・`dedupKey` の 4 キーのみを受理し、ペイロードに `session_id`・`sessionId`・`originSessionId` 等の余剰キーが含まれる場合は `forbidden_fields` で即座に拒否します。
  - レーン向け CLI `lane-notify submit` にもセッション指定引数は存在せず、`--origin-session-id` / `--session-id` は拒否されます。
  - 配達先 UUID は **発注側 `register-dispatch` がローカル `0600` 台帳へ登録した値（またはローカル設定の固定フォールバック値）のみ** を使用し、不正・破損した非 UUID 値は fail-closed（`invalid_origin_session_id`）で遮断します。

---

### 3. レーン側の手順（実行エージェントの義務）

Muse からの発注タスクを担当する全レーンは、同梱の共通スキル [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md)（`scripts/install.sh` により各エージェントのスキルディレクトリへリンク済み）に従って動作します。

#### 適用条件
- **使うとき**：Muse からの発注タスクで、対象作業フォルダに `PROGRESS.md` と発注 ID（`task-id` / `thread-id` / `run-id`）があり、**完了・停止（本人操作待ち等）・失敗** のいずれかでターンを終えるとき。
- **使わないとき**：Muse 依頼ではない単独作業、途中経過のメモのみ、または発注 ID がない雑談・単発質問。

#### 手順 1：既存の `PROGRESS.md` を確定・保存する（提出前の必須条件）
新しい別名台帳は作らず、登録済みの既存 `PROGRESS.md` へ追記して保存します。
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

- `--artifact` は複数指定できます。外部ファイルは発注時に登録したパスだけが対象です。
- 任意本文や送信先チャットは渡せません。

#### 手順 3：JSON の `outcome` に従ってターンを終了する

| `outcome` | 意味 | レーンの次の動作 |
|---|---|---|
| `sent_acked` | 中継が T3・成果物を独立照合し Muse が受理済み | そのままターンを終了する（検収合格とはみなさない） |
| `deferred_still_running` | 現ランが T3 上で非終端状態（`running` / `waiting` 等）のためイベントは発火せず候補メタデータのみ保留保存 | 正常。再試行・待機せずそのまま終了する（真の終端確定後にウォッチャーまたは `reconcile` が確定通知する） |
| `duplicate_suppressed` | 同一 `(taskId, runId, terminalStatus, revision)` で既報 | 再送せずそのまま終了する |
| `retry_waiting` / `pending_watchdog_recovery` / `send_unknown_requires_history_check` | 一時障害または応答不明のため中継側で保留 | 再送ループや別経路送信を試みず、`PROGRESS.md` 確定済みのまま終了する |
| `rejected` / `rejected_permanent` / `blocked_no_session_id` / コマンド失敗 | 未登録の発注・旧版・担当不一致・入力不正・恒久 4xx | 理由を `PROGRESS.md` に 1 行追記して終了する |

#### レーン側の禁止事項
- SDK トークン、Keychain、`pairing.json`、`notify-relay.sock`、汎用送信コマンドを参照・探索・呼び出ししない。
- `PROGRESS.md` を更新せずに `completed` 候補を提出しない。また、失敗や未完了を `completed` として提出しない。
- 通知到達を待つためのポーリングや `sleep` ループを行わない。

---

### 4. 発注側（Muse アシスタント／オーケストレーター）の手順

#### Decision API 発注前の手順

`t3-dispatch` は新規・追加発注の直前にローカルで照合します。シロによる制作、DeepSeek 系への顧客案件の混入、本人確認を照合できない送信・購入・削除・公開指示は `decision_blocked` で停止します。代替先や禁止事項の不足、助言障害は警告して続行します。`checkId` で `~/.muse-relay/logs/decision-checks.jsonl` を照合できます。[判定範囲と対処](./docs/decision-advice.md)

生成は先頭の2コマンドのどちらかを使います。照会時は返された ID をシェル変数 `id` に設定します。Node.js 22 以上ならリレー未導入でもリポジトリ直下の `bin/decision-api` を実行できます。

```sh
decision-api --request 'メモを検索したい' --decision 'タイトルと本文を検索し、新しい順に表示する'
decision-api --stdin < examples/decision-request.json
decision-api list
decision-api show "$id"
```

`request` は元の依頼要旨、`decision` はシロが決めた方針です。空でない文字列が必要です。既定では履歴なしのローカルテンプレートを返します。許可済みの場合のみ `--classification public --allow-external`（個人開発は `personal`、JSON は `classification` と `externalAllowed: true`）を指定すると履歴が有効になり、SSH 以外ではこの2項目を `~/.local/bin/gemini-api` 経由で Gemini に送信します。mini では Keychain を利用できる GUI ログインセッションで実行してください。秘密情報は入力しないでください。履歴は `~/.decision-api/history/`（ディレクトリ 0700、ファイル 0600）に平文で保存します。一覧と照会はローカルで完結します。`list` は破損した履歴を警告して他の履歴を表示します。破損した履歴の `show` は失敗します。

助言のみなら JSON を `decision-api --advise` の標準入力に渡します。SSH では Gemini を呼びません。[判定表と運用手順](docs/decision-advice.md)を参照し、`source` を確認します。CLI 不在、認証失敗、60秒のタイムアウト、API エラー、応答形式不備の場合は `source: "template"` と `fallbackReason` を返し、正常終了します。決定内容の空行を除く1行につき1件に分解するため、発注前に完了条件を具体化してください。入力不備や保存失敗では異常終了します。

`source: "gemini"` の場合も、シロが `todos[]` を決定内容と照合します。履歴 ID（保存時のみ）と各項目の `title`、`content`、`acceptanceCriteria` を次節の発注文ファイルに入れます。`recommendedLane` を参考にシロが発注先を選び、次節の手順で発注します。CLI は自動発注しません。

#### 4.1 発注の標準手順（必須：`scripts/t3-dispatch.sh`／`t3-dispatch` を使用）

新規・追加発注は生の `t3 thread start|send` を使わず、必ず [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh)（`scripts/install.sh` により `~/.local/bin/t3-dispatch` へリンク済み）を使用してください。1 コマンドで次を一括実行します：
1. `t3 thread start|send --json` でスレッド起動／追加指示
2. 直後に `run_id`・`--origin`・`--origin-session-id`（直接指定または引き継いだ UUID）・`--progress`・`--artifact`（複数可）を `~/.muse-relay/relay-ledger.json` へ自動登録（`register-dispatch`）
3. 単発デタッチウォッチャー（`t3-dispatch-watch watch`）を起動（万一取りこぼしても定期 `local.muse-notify-relay.reconcile` が 10 分間隔で回収）

```bash
# 新規スレッドを発注（--task-id は省略すると自動採番）
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "作業指示（PROGRESS.md パス・成果物・revision・完了時の共通スキル提出指示を含める）..." \
  --provider "antigravity" \
  --model "gemini-4-neon" \
  --origin "side-chat:<元の依頼先チャット名>" \
  --origin-session-id "<発注元サイドチャットのUUID>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r1"

# 既存スレッドへ追加発注
t3-dispatch send \
  --task-id "task-20261229-01" \
  --thread-id "mcp:..." \
  --work-dir "/path/to/workspace" \
  --prompt "追加指示..." \
  --origin "side-chat:<元の依頼先チャット名>" \
  --origin-session-id "<発注元サイドチャットのUUID>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/OUTPUT.md" \
  --revision "r2"
```

発注時は `--origin-session-id` に依頼元チャットの UUID を渡します。定期発注では予約時にその UUID を保存するか、`--origin-from-run-id "<依頼元のrun_id>"` で指定した台帳の1件から引き継ぎます。プロジェクト名や直近のチャットからは推測しません。未指定・形式不正・固定フォールバック UUID は T3 起動前に拒否します。手動の `register-dispatch` は依頼元 UUID が必須です。合成ラン `verify-live` は `fallback_session` 専用です。

作業フォルダ外の証拠は `--progress` または `--artifact` に絶対パスで登録します。登録時の正規化済みパスだけが対象で、同じフォルダの別ファイルやリンク先の差し替えは認めません。更新時刻は発注から T3 終了まで（前後1秒の許容、終了時刻が取得できる場合に上限を適用）です。T3 が完了しても証拠不足なら `証拠未確認` として再照合を続け、検証済みの完了には数えません。更新後は中継サービスを再起動してください。

**発注・復旧時の注意点**

- 新規発注は依頼元 UUID が必須です。固定宛先は検証プローブと依頼元のない旧台帳用です。run ID の重複登録や古い ordinal への巻き戻しを拒否します。T3 の識別情報が欠落・矛盾した場合は照合を保留します。
- 証拠の相対パスは作業フォルダ基準です。進捗ファイルは登録先を優先します。候補として提出した成果物を含め、作業フォルダ内にも外部と同じ更新時刻の条件を適用します。完了確定時に未送信の「証拠未確認」は `superseded_evidence` になり、以後のファイル削除で完了を取り消しません。
- サービスは送信直前に台帳に送信中の記録を残します。応答不明なら履歴を確認してください。ソケット不通・未接続・キュー満杯は `deferrals` に数え、送信枠を消費しません。復旧後はウォッチャーまたは定期巡回が期限到来分を順次配達します。
- 通常検証では通知しません。事前検査が失敗するとライブ送信も止まります。`--live` 成功時は識別表示付きのプローブ1件が台帳に残ります。定期巡回ではプローブを再送しません。
- `--origin` には元の依頼先チャット名などの人間向け識別子を指定してください（省略時は `"main"`）。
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
  --origin "side-chat:<元の依頼先チャット名>" \
  --origin-session-id "<発注元サイドチャットのUUID>" \
  --work-dir "/path/to/workspace" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --revision "r1"
```

登録後、単発ウォッチャー（`t3-dispatch-watch watch --task-id ... --thread-id ... --run-id ...`）を起動するか、完了後に `t3-lane-relay reconcile` を実行します。

#### 4.3 通知受信・照会・検収記録

受信側は従来どおり先頭行を解析できます。2行目にタスクIDと元の終了時刻（UTC）を表示します。終了から600秒以上経過した通知の例です。

```text
[MUSE-RELAY-EVENT] ref=evt-20261229010000-123456789abc status=完了
task=phase-2 completedAt=2026-12-29T01:00:00Z 【遅延配達】
```

CLI が終了時刻を返さない場合、ローカル T3 の `$T3CODE_HOME/userdata/statev2.sqlite`（既定のホームは `~/.t3`）からスレッドIDと実行IDが一致する `completed_at` だけを読み取り専用で参照します。取得できなければ台帳での初回確認時刻を `observedAt` として示し、そこからの経過時間で遅延を判定します。時刻は配達可否の判定には使いません。`【検証プローブ】 provider=verify-probe` は疎通確認です。プローブと復旧通知は検収不要です。

自動復旧に成功すると固定セッションに `[MUSE-RELAY-RECOVERY]` が1件届きます。`reason` は未ロード（unloaded）または無応答（socket_unresponsive）、`actions` は復旧手段、`recoveredAt` は復旧時刻です。同時巡回の復旧処理は直列化します。復旧用ソケット要求は `op=send_recovery` と台帳で送信待ちの `recoveryId` だけを受け付けます。未接続なら次回巡回へ持ち越し、送信結果不明（`send_unknown`）なら自動再送しません。配達状態は `serviceRecoveries[].notice` で確認できます。

発注元サイドチャット（`originSessionId` 未登録時は固定フォールバックセッション）に `[MUSE-RELAY-EVENT] ref=evt-... status=<完了|証拠未確認|停止|失敗>` が届いたら、参照 ID で証跡を照会して検収します。

```bash
# 1. T3 実行結果・成果物ハッシュ・originChannel・originSessionId・delivery.routing を照会
t3-lane-relay show evt-20261229...

# 2. 実物と PROGRESS.md を検収し、同チャットで報告したあと検収済みを記録
t3-lane-relay mark-inspected evt-20261229... --note "検収完了・報告済み"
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

### 5. サイドチャット直接配達と固定フォールバックセッションの役割

- **発注元サイドチャットへの直接配達（`originSessionId`）**：発注側が `--origin-session-id <uuid>` を台帳へ登録した場合、`MuseRelayService` がローカル `0600` 台帳からその UUID を引き、定型通知を発注元サイドチャットへ直接届けます（`routing: "origin_session"`）。
- **固定フォールバック兼監査セッション（`notifyRelay.sessionId`）**：Muse VM はサイドチャット `session_id` に UUID 形式（`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`）を要求し、非 UUID スラッグは HTTP 400（`invalid_params: invalid session_id`）で恒久拒否されます。初回インストール／セットアップ時に UUIDv4 が自動生成され `~/.muse-relay/config.json` の `notifyRelay.sessionId` へ保存されます（明示指定する場合は `muse-relay setup --notify-session <uuid>`）。`originSessionId` 未登録の発注や登録済みの `verify --live` はここへフォールバック配達されます（`routing: "fallback_session"`）。
- **Fail-Closed 保護**：有効な台帳 `originSessionId` も固定 `notifyRelay.sessionId` も得られない場合（または台帳内 `originSessionId` が非 UUID 破損している場合）、`MuseRelayService` はメインチャットへフォールバックせず、`blocked_no_session_id`／`invalid_origin_session_id` として送信を遮断します。
- **証跡の参照**　成果物パス・ハッシュ・`originChannel`・`originSessionId` はローカル台帳に留め、受信側が `t3-lane-relay show <eventRefId>` で参照します。

---

### 6. トラブル時の確認コマンド

#### 基本の確認コマンド一覧

```bash
# 1. 常駐サービス・WSS 接続・Keychain トークン読込元・BLE 名・固定サイドチャット UUID を確認
muse-relay status
muse-relay status --json

# 2. 非破壊の 7 項目点検（Keychain 署名・ソケット権限・セキュリティ検証・t3 CLI・reconcile 接続）
muse-relay verify

# 3. 実機ライブ配達テスト（本番台帳に検証記録を残し、定型通知を 1 件送信。show で参照可能）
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
| `blocked_no_session_id` / `invalid_origin_session_id` / `invalid_notify_session_id_format` | 固定 `notifyRelay.sessionId` が空・非 UUID、または登録済み `originSessionId` が不正 | `--origin-session-id` へ正しい UUID を指定（または `muse-relay setup --skip-token --skip-pair --skip-verify` で固定 UUID を再設定）し、`muse-relay verify --live` で確認 |
| `rejected`（`unregistered_dispatch`） | `t3-dispatch-watch` / `register-dispatch` を通さずに起動されたスレッド | `t3-lane-relay register-dispatch` で台帳へ登録してから `t3-lane-relay reconcile` を実行 |
| T3 が `waiting` / `running` の間に通知が届かない | 正常仕様（`waiting` / `needs_input` / `running` 等の非終端状態では `deferred_still_running` としてイベントを作らない） | スレッドが真の終端状態（`completed` / `failed` / `cancelled` 等）に達するのを待つ（到達後にウォッチャーまたは 10 分間隔 `reconcile` が発火） |
| `証拠未確認`（`completed_missing_evidence`） | T3 終了済みで証拠が未確認 | 検収前に `artifactVerification` で登録先と更新時刻を確認 |
| `rejected_permanent`（HTTP 4xx） | Muse VM による恒久拒否（`session_id` 不正・トークン失効等） | `t3-lane-relay list-pending` と `service.err.log` で `httpStatus` と `error` を確認し、設定／トークン修正後に `muse-relay verify --live` で再確認 |
| `send_unknown` | Muse 応答タイムアウトによる受理不明 | Muse 側サイドチャット履歴を目視確認し、未着と確定できた場合のみ `t3-lane-relay confirm-undelivered <eventRefId>` → `t3-lane-relay reconcile` |
| `pending_watchdog_recovery` | 一時障害で再送上限（3 回）到達 | 接続復旧と未着を確認後、`confirm-undelivered <eventRefId>` → `reconcile` で追加の 1 回を許可。前回のエラーは `delivery.lastRecovery` に保存。 |
