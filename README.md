# muse-notify-relay

[English](./README.md) | [日本語](./README.ja.md) | [Usage Guide (EN/JA)](./USAGE.md)

A standalone macOS relay that turns [Meta's Muse Gadget SDK](https://github.com/meta/muse-gadget-sdk) into a **verified reverse-webhook / push-notification bridge** from coding-agent lanes (T3 Code, Codex, Claude, Antigravity, OpenCode, etc.) back to Muse.

---

## Why This Exists (The Problem It Solves)

You can already dispatch coding tasks **from Muse to execution lanes** (such as Codex or Claude via T3 Code).
However, there is **no built-in return notification path** when a lane finishes, stops for input, or fails. As a result, finished tasks often sit unnoticed until you manually check back.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/problem-solution-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/problem-solution-en-light.svg" />
    <img alt="Before and after comparison: one-way dispatch leaves finished tasks sitting idle vs. muse-notify-relay closing the loop with independent verification and fixed-template WSS push" src="./docs/assets/problem-solution-en-light.svg" width="100%" />
  </picture>
</p>

`muse-notify-relay` fills that missing return direction safely:

- **Clone-and-run bundled package**: Includes the lane skill (`skills/lane-completion-notify`), dispatch/watch wrapper, signed macOS Keychain helper, CoreBluetooth pairing shim, LaunchAgent scripts, and config/env samples. All you supply are your **Muse Gadget SDK token** and a **one-time BLE pairing**.
- **Independent verification & fixed-template alerts only**: Execution lanes never receive SDK tokens or free-form messaging access. Every completion candidate is independently verified via public `t3 thread show --json` plus local `PROGRESS.md` / artifact checks; events are emitted **only on true terminal T3 states** (`completed`, `failed`, `errored`, `cancelled`/`interrupted`/`stopped` — non-terminal states such as `running` and `waiting` are deferred without sending), and delivered as a fixed alert beginning with (`[MUSE-RELAY-EVENT] ref=<id> status=<完了|証拠未確認|停止|失敗>`) directly to the ledger-registered originating side chat (`originSessionId`), falling back to the configured fixed UUID side chat when unset.
- **BLE is for one-time pairing only; normal delivery uses WSS to the Muse VM**: Once paired (`MG-mac` / `macOS-Network`), BLE advertising stops and the macOS LaunchAgent connects directly to the Muse VM over outbound WSS/Noise. Live BLE pairing, outbound WSS connection, and both direct `originSessionId` and fallback fixed-session deliveries are verified on hardware *(away-from-home cellular/locked-phone push and long-idle reconnect remain in [Verification Status](#verification-status))*.

---

## Architecture & Flow

### 1. Initial Registration (One-Time BLE)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/initial-ble-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/initial-ble-en-light.svg" />
    <img alt="Initial registration flow: one-time CoreBluetooth GATT pairing between Mac and Muse mobile app saves pairing.json locally, then BLE stops and LaunchAgent connects via outbound WSS" src="./docs/assets/initial-ble-en-light.svg" width="100%" />
  </picture>
</p>

### 2. Normal Operation (Mac → Outbound WSS → Muse VM)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/normal-wss-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/normal-wss-en-light.svg" />
    <img alt="Normal operation flow: unprivileged T3 execution lane submits metadata to local verification layer, passes verified eventRefId over restricted Unix socket to LaunchAgent with Keychain helper and HealthOnlyExecutor, then pushes fixed-template alert over outbound WSS to Muse VM" src="./docs/assets/normal-wss-en-light.svg" width="100%" />
  </picture>
</p>

---

## What Is Bundled

| Component | Path | Purpose |
|---|---|---|
| Unified CLI | [`bin/muse-relay`](./bin/muse-relay) | `setup` / `status` / `token` / `pair` / `test-ble` / `verify` / `install` / `uninstall`, etc. |
| Lane-facing CLI | [`bin/lane-notify`](./bin/lane-notify) | Restricted `submit`-only interface exposed to execution lanes |
| Verification & recovery CLI | [`bin/t3-lane-relay`](./bin/t3-lane-relay) | `show` / `list-pending` / `reconcile` / `mark-inspected` / `confirm-undelivered` |
| Dispatch & watch wrapper | [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh), [`bin/t3-dispatch-watch`](./bin/t3-dispatch-watch) | Standard orchestrator dispatch wrapper (`t3 thread start\|send` → `register-dispatch` → detached per-run watcher) |
| Common lane skill | [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md) | Standard procedure for lanes to finalize `PROGRESS.md` and submit a candidate |
| Keychain helper | [`swift/MuseRelayKeychainHelper.swift`](./swift/MuseRelayKeychainHelper.swift) | Self-only ACL Keychain storage & anonymous-pipe launcher (no token dump/get commands) |
| BLE pairing bridge | [`swift/MuseBLEBridge.swift`](./swift/MuseBLEBridge.swift) | macOS CoreBluetooth GATT peripheral shim for one-time pairing |
| Install & LaunchAgent scripts | [`scripts/install.sh`](./scripts/install.sh), [`scripts/install-launchd.sh`](./scripts/install-launchd.sh), [`scripts/install-reconcile-launchd.sh`](./scripts/install-reconcile-launchd.sh), [`scripts/uninstall-launchd.sh`](./scripts/uninstall-launchd.sh) | Builds `.venv` and Swift apps, links CLIs/skills, manages resident relay & periodic `reconcile` LaunchAgents |
| Config & env templates | [`config.example.json`](./config.example.json), [`examples/muse.env.example`](./examples/muse.env.example) | Non-secret defaults and optional env override template |

---

## Prerequisites

- **macOS** (Apple Silicon or Intel, with CoreBluetooth, Keychain, `launchd`, and `swiftc` via `xcode-select --install`)
- **Node.js 22+** (zero external npm dependencies; standard library only)
- **`uv`** ([Astral uv](https://docs.astral.sh/uv/), used to build `.venv` with `meta/muse-gadget-sdk`)
- **T3 Code (public `t3` CLI)** available in `PATH` (or configured via `T3_BIN` / `notifyRelay.t3Bin`)
- **Muse account** & **Muse Gadget SDK token** (`mgst_...`, 48 characters)
- **Mobile device running the Muse app** for the one-time BLE pairing (official SDK docs target iOS/Android; iPad pairing UI is not yet verified on hardware)

---

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/nyanko3141592/muse-notify-relay.git
cd muse-notify-relay
```

### 2. Install & run interactive setup (1 command)

```bash
bash scripts/install.sh --setup
```

Or run install and setup in two steps:

```bash
# 2a. Install (.venv, Swift app builds, CLI/skill symlinks, LaunchAgent)
bash scripts/install.sh

# Add ~/.local/bin to PATH if not already present (or use ./bin/muse-relay)
export PATH="$HOME/.local/bin:$PATH"

# 2b. Interactive setup (Keychain token -> LaunchAgent -> BLE pairing -> live check)
muse-relay setup
```

> To use a specific Muse side-chat UUID up front instead of auto-generating a fresh UUIDv4 into `~/.muse-relay/config.json`:
> ```bash
> muse-relay setup --notify-session "<side-chat-uuid>"
> ```
> To complete registration without sending a live verification notification yet:
> ```bash
> muse-relay setup --skip-verify
> ```

### 3. The only two manual steps during setup

1. **Register your SDK token (once)**
   - Create a `mgst_...` token at `https://gadgets.muse.ai/settings/sdk-tokens` and paste it into the hidden prompt.
   - Stored persistently in macOS Keychain (`local.muse-notify-relay.sdk-token`, self-only ACL). Automatically skipped if already configured.
2. **Pair over BLE (once)**
   - Click **Allow** if macOS prompts for Bluetooth access for `MuseBLEPair` (or enable it under *System Settings > Privacy & Security > Bluetooth*).
   - In the Muse app, open **Settings > Devices > Developer mode > Allow community devices → Add Device** and select **`MG-mac`**.
   - [Meta’s macOS pairing implementation](https://github.com/meta/muse-gadget-sdk/pull/702) uses this short name to fit the service UUID and name within the 31-byte BLE advertising limit.
   - If the app stalls on "Connecting", force-quitting other BLE scanner apps (such as nRF Connect) and toggling iPhone Bluetooth **OFF → ON** before selecting `MG-mac` again was observed to clear the stall *(observed sequence during live pairing on 2026-12-29; root causality is not definitively established)*.
   - On the Wi-Fi screen during pairing, select **`macOS-Network`**. Any dummy password passes (no Wi-Fi credential validation is performed; the Mac uses its own network connection).
   - Once pairing completes, BLE stops and the LaunchAgent reloads to connect directly to the Muse VM over outbound WSS.

### 4. Verify operation

```bash
# Check service, Keychain token, pairing, and WSS connection state
muse-relay status

# Run 7 non-destructive preflight checks (works even before pairing)
muse-relay verify

# Post-pairing live check (sends 1 controlled fixed-template event with a persistent ledger reference)
muse-relay verify --live
```

---

## Decision API

Both `t3-dispatch start` and `send` check the brief locally before dispatch. Explicit Shiro production, prohibited DeepSeek routing and irreversible instructions without verifiable approval stop with `decision_blocked`. Missing fallback or exclusions and advice failures warn and continue. Match `checkId` against `~/.muse-relay/logs/decision-checks.jsonl`. [Checks, limits and remediation](./docs/decision-advice.md)

Before dispatch, Shiro passes the request summary and chosen plan to a standalone Node.js CLI. Run `bin/decision-api --stdin < examples/decision-request.json` from the checkout or use the installed `decision-api` command. Review the returned todos before handing them to a selected lane via `t3-dispatch`. [Usage and history](./USAGE.md#decision-api-before-dispatch)

With an eligible classification and explicit permission, generation outside SSH sends both fields to Gemini through `~/.local/bin/gemini-api`. The CLI opens no listener. It saves permitted records locally and explicitly reports template fallback when generation fails. A damaged entry triggers a warning in `list` and leaves other records accessible.

## Daily Operations

> For the full operational reference (coverage constraints, status classification, direct `originSessionId` routing, and troubleshooting), see **[`USAGE.md`](./USAGE.md)**.

### 1. Orchestrator: standard dispatch wrapper (required) + detached per-run watcher

Use the requester chat UUID for `--origin-session-id`. For scheduled work, save that UUID when scheduling or pass `--origin-from-run-id "<requester-run-id>"` to inherit it from one exact ledger record. Never infer it from a project or the latest chat. The wrapper rejects missing, invalid and fixed fallback UUIDs before T3 starts. Manual `register-dispatch` requires the requester UUID. The synthetic `verify-live` probe uses only `fallback_session`.

Register external evidence with absolute `--progress` or `--artifact` paths. Only the registered canonical files qualify, never neighboring files or redirected links. External evidence must be updated between dispatch and T3 completion (one second tolerance, upper bound when available). A completed run without evidence reports `証拠未確認` (awaiting evidence), remains eligible for reconciliation and does not count as verified completion. Restart the relay service after upgrading.

**Dispatch and recovery safeguards**

- New assignments require a requester UUID. Only live probes and legacy records without a requester use the fixed fallback. A duplicate run ID or older ordinal cannot replace an assignment. Missing or inconsistent T3 identities defer verification.
- Relative evidence paths start in the work directory. The registered journal takes precedence over a submitted path. Workspace files, including candidate artifacts, must meet the same time window as external evidence. When evidence arrives, an unsent warning becomes `superseded_evidence`. A verified completion stays final.
- The service claims each send before contacting Muse. A lost ACK requires a history check. A missing socket, offline connection or full queue increments `deferrals` without using the send budget. The watcher or next periodic sweep drains due deliveries after recovery.
- Ordinary verification sends no event. A failed preflight prevents a live send. Each successful `--live` check retains one labeled probe in the ledger. Periodic reconciliation never retries probes.

**Ledger registration is a strict prerequisite for all notifications** — threads launched via raw `t3 thread start|send` without registration are ignored by `reconcile` and rejected by `lane-notify submit`. Always dispatch via [`scripts/t3-dispatch.sh`](./scripts/t3-dispatch.sh) (symlinked as `~/.local/bin/t3-dispatch`) so `run_id`, `--origin`, `--origin-session-id` (required origin UUID, checked before launch), `--progress`, and `--artifact` are registered immediately before the watcher starts:

```bash
t3-dispatch start \
  --project "/path/to/workspace" \
  --prompt "Implement feature..." \
  --provider "claudeAgent" \
  --origin "side-chat:<origin-chat-name>" \
  --origin-session-id "<origin-side-chat-uuid>" \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/REPORT.md" \
  --revision "r1"
```

The watcher and `reconcile` can follow a higher T3 run ordinal on the same open thread. They check the assigned provider and model, keep the original dispatch time, evidence requirements and destination, and mark the old run superseded. A separate registered run or a terminal event prevents automatic takeover. Once a higher ordinal is registered, periodic checks skip T3 queries for older ordinals while retaining their delivery history and eligible retries. A lane claim cannot advance the ledger. Use `t3-lane-relay show <eventRefId>` to inspect `dispatchSnapshot.threadId`, `runId`, `continuedFrom` and `originChannel`.

The service rejects unknown or mismatched ledger references (`unverified_ledger_event`). Only a matched dispatch without an origin UUID can use the fixed session. This includes legacy records and `verify --live` probes, which use a synthetic thread and persist as `originChannel=verify-live`. Probe files are temporary. Live verification uses a dry run for reconciliation to avoid sending unrelated events.

- For follow-up prompts on an existing thread, use `t3-dispatch send --thread-id "<id>" --work-dir "/path/to/workspace" --origin-session-id "<uuid>" --prompt "..."`.
- The per-run watcher stays alive through non-terminal states (`running`, `waiting`, etc.) and exits as soon as its run reaches a true terminal status (`completed`, `failed`, `cancelled`, etc.) or is superseded. Periodic recovery runs every **10 minutes** via the `local.muse-notify-relay.reconcile` LaunchAgent (`scripts/install-reconcile-launchd.sh`).
- The periodic job runs `t3-lane-relay reconcile --ensure-service`. `KeepAlive=true` restarts a loaded service after exit. The sweep checks the GUI job and socket `status` before delivery. It uses `bootstrap` for an unloaded job and `kickstart -k` for a persistently unresponsive socket. Check `serviceHealth.state` in `~/.muse-relay/logs/reconcile.log` and `serviceRecoveries` in the ledger (last 100 recoveries or failures).

### 2. Execution lane: submit a completion / stop / failure candidate

Following the bundled [`skills/lane-completion-notify/SKILL.md`](./skills/lane-completion-notify/SKILL.md), the lane updates `PROGRESS.md` first and calls `lane-notify submit` once:

```bash
lane-notify submit \
  --task-id "task-001" \
  --thread-id "mcp:..." \
  --run-id "run:..." \
  --status completed \
  --progress "/path/to/workspace/PROGRESS.md" \
  --artifact "/path/to/workspace/REPORT.md" \
  --revision "r1"
```

### 3. Receiver (Muse assistant): inspect verified evidence & record inspection

Keep parsing the first line unchanged. The second line identifies the task and the original UTC end time. For example, a delivery at least 600 seconds late reads

```text
[MUSE-RELAY-EVENT] ref=evt-20261229010000-123456789abc status=完了
task=phase-2 completedAt=2026-12-29T01:00:00Z 【遅延配達】
```

The timestamp comes from the verified run. When the CLI omits it, the relay optionally reads only the matching thread/run's `completed_at` from the local T3 run projection (`$T3CODE_HOME/userdata/statev2.sqlite`, default home `~/.t3`, read-only). If unavailable, `observedAt` identifies the first ledger observation and supplies the lower bound for delay. Neither time authorizes delivery. `【検証プローブ】 provider=verify-probe` marks a live check. Neither a probe nor a recovery requires task review.

After a successful watchdog repair, the fixed chat receives one `[MUSE-RELAY-RECOVERY]` with `reason` (unloaded or socket_unresponsive), `actions` and `recoveredAt`. Overlapping checks serialize. The socket accepts only `op=send_recovery` and a pending ledger `recoveryId` for this operation. Disconnected notices stay pending until another sweep. An ambiguous send stays `send_unknown` without automatic replay. Inspect `serviceRecoveries[].notice` for delivery status.

When `[MUSE-RELAY-EVENT] ref=evt-... status=完了` arrives in the originating side chat (or the fixed fallback side chat if `originSessionId` was unset), inspect the verified evidence and mark it reviewed:

```bash
t3-lane-relay show evt-20261225...
t3-lane-relay mark-inspected evt-20261225... --note "verified"
```

### 4. Periodic watchdog recovery

```bash
# Re-verify active dispatches and retry eligible unsent events
t3-lane-relay reconcile

# Read-only inspection without mutating ledger state
t3-lane-relay reconcile --dry-run
```

> Events that hit the retry cap (`pending_watchdog_recovery`) or timed out with ambiguous acknowledgement (`send_unknown`) are never blindly resent. Inspect them via `t3-lane-relay list-pending`; for either state, only call `t3-lane-relay confirm-undelivered <eventRefId>` after confirming the event is absent from Muse chat history.

---

## Configuration Reference

Store persistent user settings outside the repository in `~/.muse-relay/config.json` so reinstalls and reboots preserve them. Config sources merge in this order:

1. [`config.example.json`](./config.example.json) (defaults)
2. `~/.muse-relay/config.json` (persistent user config, recommended)
3. `config.local.json` (optional repo-local override, gitignored)
4. JSON file at `MUSE_RELAY_CONFIG`
5. Environment variables below

| Config Key | Environment Variable | Default | Description |
|---|---|---|---|
| `displayName` | `MUSE_RELAY_DISPLAY_NAME` | `MuseRelay-Mac` | Host name displayed in Muse |
| `stateDir` | `MUSE_RELAY_STATE_DIR` | `~/.muse-relay/state` | Directory for `identity.json` / `pairing.json` (`0700`) |
| `socketPath` | `MUSE_RELAY_SOCKET` | `~/.muse-relay/notify-relay.sock` | Restricted relay Unix socket (`0600`) |
| `ledgerPath` | `MUSE_RELAY_LEDGER` | `~/.muse-relay/relay-ledger.json` | Dispatch & deduplication ledger (`0600`, `flock`-locked) |
| `logsDir` | `MUSE_RELAY_LOGS_DIR` | `~/.muse-relay/logs` | LaunchAgent and watcher log directory (`0700`) |
| `keychainService` | `MUSE_RELAY_KEYCHAIN_SERVICE` | `local.muse-notify-relay.sdk-token` | macOS Keychain service name (default token store) |
| `sdkTokenEnvFile` | `MUSE_RELAY_ENV_FILE` | `""` (disabled) | Optional opt-in `0600` env file path |
| `notifyRelay.sessionId` | `MUSE_RELAY_SESSION_ID` | `""` (auto-generated UUIDv4 on first install/setup) | Fallback/audit fixed side-chat UUID used when a dispatch has no `originSessionId` (Muse VM requires UUID format; fail-closed if unset or invalid) |
| `notifyRelay.t3Bin` | `T3_BIN` | `t3` | Path to public `t3` CLI |
| `notifyRelay.maxRetryAttempts` | — | `3` | Max send attempts including initial try |
| `notifyRelay.retryBaseSec` | — | `5` | Exponential backoff base in seconds (5s → 10s) |
| `notifyRelay.watchMaxSec` | — | `14400` | Max lifetime for a single per-run watcher (4 hours) |
| — | `MUSE_RELAY_CODESIGN_IDENTITY` | Auto-detect (`Apple Development`) | Signing identity for Swift helpers (falls back to ad-hoc) |
| — | `MUSE_RELAY_LAUNCHD_LABEL` | `local.muse-notify-relay` | LaunchAgent label |

### SDK Token Resolution Priority (Keychain Default + Optional Override)

**macOS Keychain (`local.muse-notify-relay.sdk-token`) is the default storage.** Optional overrides are supported for testing or special setups (all sources pass the token to the service solely over an anonymous pipe FD and scrub token env vars before `execv`):

1. Environment variable `MUSE_RELAY_SDK_TOKEN` (or `MUSEGADGET_SDK_TOKEN`)
2. Explicitly configured `0600` regular file at `MUSE_RELAY_ENV_FILE` / `sdkTokenEnvFile` (see [`examples/muse.env.example`](./examples/muse.env.example))
3. **Default: macOS Keychain** (`muse-relay setup` / `muse-relay token`)

---

## Security Design

- **Centralized Keychain storage; no keys given to lanes**: The signed `MuseRelayKeychainHelper.app` stores the SDK token in macOS Keychain with a self-only `SecAccess` ACL, injects it at startup only via an anonymous pipe FD (`--sdk-token-fd`), and scrubs env vars immediately. No `get`/`dump`/`export` command exists, and neither `lane-notify` nor the lane skill receives credentials or raw sockets.
- **Safe migration of legacy plaintext tokens**: If a legacy `stateDir/sdk_token` file exists, it is imported into Keychain and verified via `SecItemCopyMatching` read-back **before** the legacy file is removed.
- **No arbitrary message bodies or destination overrides**: `notify-relay.sock` (`0600`) accepts only `send_verified_event` (strictly validated `eventRefId`, `category`, `dedupKey`), ledger-backed `send_recovery` and status queries. Free-form text, `session_id` / `originSessionId` overrides in payloads, and `subscribe_chat` are rejected; destinations are resolved strictly from orchestrator-trusted `register-dispatch` records in the local `0600` ledger (or fallback `notifyRelay.sessionId`), failing closed when unset.
- **Remote execution commands disabled**: `HealthOnlyExecutor` blocks `system.run`, `file.read`, and `file.write`, exposing only read-only `device.health`.
- **Same-UID limitation**: Under a normal user `LaunchAgent`, POSIX `0600`/`0700` permissions cannot completely isolate `~/.muse-relay/state/pairing.json` from arbitrary shell commands running as the same OS user. If strict process isolation is required, run the relay under a dedicated service account via `/Library/LaunchDaemons/` and expose only `notify-relay.sock` to a restricted group (`0660`).

---

## Verification Status

To avoid overstating readiness, live hardware results, automated coverage, and remaining gaps are listed separately.

### Verified on live hardware (2026-12-29)
- End-to-end initial BLE pairing on macOS (`ble=MG-mac`) with the iPhone Muse app, passing the Wi-Fi step via `macOS-Network` (dummy password accepted without validation)
- Post-pairing LaunchAgent connection to the live Muse VM over outbound WSS/Noise (`muse-relay status`: `Paired: yes`, `State: connected`, SDK token loaded via `keychain_fd`) and `muse-relay verify --live` passing `live_connection`
- Live end-to-end delivery of fixed-template alerts (`[MUSE-RELAY-EVENT] ref=evt-... status=完了`) via **both** routes:
  - Fallback fixed UUID side chat via `muse-relay verify --live` (`routing=fallback_session`, `outcome=sent_acked`, HTTP 200 with acknowledged `messageId`, `dupSuppressed=true`, `showOk=true`, `reconcileOk=true`)
  - Direct originating side-chat delivery via ledger-registered `--origin-session-id` (`routing=origin_session`, HTTP 200 with acknowledged `messageId`, `t3-lane-relay show` / `mark-inspected` verified)
- Standard dispatch wrapper (`scripts/t3-dispatch.sh` / `~/.local/bin/t3-dispatch`) and 10-minute periodic `reconcile` LaunchAgent (`local.muse-notify-relay.reconcile`) active in live operation

### Verified via automated tests & preflight checks
- Signed `MuseRelayKeychainHelper.app` Keychain self-only ACL, read-back verification, safe legacy plaintext migration, ACL preservation across rebuild checks, optional env overrides, and `0644` env file rejection
- Real OS process launch via `exec-service` (`--sdk-token-fd` delivery, zero leakage in `ps`, logs, or status responses)
- `HealthOnlyExecutor` blocking of `system.run` / `file.read` / `file.write`, plus `notify-relay.sock` rejection of arbitrary text / `session_id` / `originSessionId` overrides, trusted ledger `originSessionId` routing + fallback, UUID validation, and fail-closed behavior
- Independent `t3 thread show --json` + local artifact verification, non-terminal deferral for `running` / `waiting` / `needs_input` (emitting only the final `完了` event when `waiting` → `completed`, and ensuring legacy `waiting` events do not suppress subsequent `completed` events), false-completion override, missing-evidence reporting, deduplication, non-resend on `send_unknown`, immediate `rejected_permanent` handling for permanent 4xx errors, bounded retries for transient errors, `scripts/t3-dispatch.sh` wrapper, and `reconcile --dry-run`
- Fresh isolated-HOME install & `setup --dry-run`, simulated `--wait-for-pairing` → `--live` auto-verification, and `audit:dist` distribution safety checks

### Not Yet Verified (remaining Step 4 live checks)
- Away-from-home delivery (cellular network, Bluetooth off, locked phone) while the pairing device is left at home, sleeping, or powered off, as well as cross-device sync and mobile push notifications
- Long-idle reconnection and network-drop recovery behavior *(note: the current implementation does not auto-flush all pending events immediately upon reconnect; pending events are recovered on the next watcher retry or periodic 10-minute `reconcile`)*
- iPad Muse app pairing UI, Developer mode availability, and permission persistence across restarts

---

## Testing & Distribution Audit

```bash
# Full automated test suite
npm test

# Non-destructive 7-point preflight check (safe before pairing)
npm run verify

# Pre-publication privacy, secret, and local-state exclusion audit
npm run audit:dist
```

---

## License & Distribution Policy

- **This repository**: **Apache License 2.0** ([`LICENSE`](./LICENSE))
- **Dependency SDK**: [`meta/muse-gadget-sdk`](https://github.com/meta/muse-gadget-sdk) (Apache License 2.0)
- **Distribution policy**: This repository distributes local adapter code, skills, and documentation only. It never distributes SDK tokens, paired credentials (`pairing.json`), or any hosted cloud relay service. Each user runs the adapter locally with their own Muse account and SDK token.
- **SDK Terms of Use**: Using a Muse Gadget SDK token is governed by Meta's [Gadget SDK Token Terms of Use](https://gadgets.muse.ai/sdk-terms) (personal, non-commercial use, etc.). Review both the Apache-2.0 source license and Meta's SDK terms before use.
