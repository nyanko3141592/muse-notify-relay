#!/usr/bin/env python3
"""Standalone single-purpose macOS resident service for muse-notify-relay.

Acts as a verified reverse-webhook / push-notification bridge into Muse via Meta's
official `musegadget` SDK:
- Receives the SDK token strictly in memory over an anonymous pipe FD (`--sdk-token-fd`)
  injected by the signed `MuseRelayKeychainHelper` (default: macOS Keychain with self-only ACL;
  optional override: MUSE_RELAY_SDK_TOKEN / MUSEGADGET_SDK_TOKEN env var or 0600 env file).
- Scrubs raw token env vars immediately upon startup.
- Blocks ALL remote shell/file execution commands (`system.run`, `file.read`, `file.write`),
  exposing only read-only `device.health`.
- Exposes ONLY a single 0600 restricted notification relay Unix socket (`notify-relay.sock`)
  accepting ONLY `status`, `relay_status`, ledger-backed `send_recovery`, and `send_verified_event` (verified eventRefId +
  category 完了/証拠未確認/停止/失敗). Arbitrary message bodies, arbitrary `session_id` overrides,
  `subscribe_chat`, `wait`, and `device` hints are strictly rejected.
- Delivers verified events to the dispatch's trusted `originSessionId` (registered in the local
  0600 relay ledger solely by the orchestrator's `register-dispatch`), falling back to the
  configured fixed side-chat `session_id` when unset (fail-closed if neither is configured).
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import signal
import stat
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from notify_relay import RelayLedger, local_run_completion, parse_iso_ts, _ID_RE

from musegadget import __version__, config, error_report, identity, reaper
from musegadget.executor import Account, COMMAND_SPECS, Executor
from musegadget.service import Service

log = logging.getLogger("muse_notify_relay.service")

RESTRICTED_BUILTINS = frozenset({"system.run", "file.read", "file.write"})
_SESSION_ID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
_EVENT_REF_RE = re.compile(r"^evt-[A-Za-z0-9_-]{8,64}$")
_DEDUP_KEY_RE = re.compile(r"^[A-Za-z0-9:._-]{8,160}$")
_ALLOWED_NOTIFY_CATEGORIES = frozenset({"完了", "証拠未確認", "停止", "失敗"})
_ALLOWED_NOTIFY_REQUEST_KEYS = frozenset({"op", "eventRefId", "category", "dedupKey"})
_SDK_TOKEN_RE = re.compile(r"^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")
NOTIFY_SEND_TIMEOUT_S = 15.0
NOTIFY_MAX_QUEUE_INFLIGHT = 32


def _read_sdk_token_from_env_file(env_file_raw: str | None) -> tuple[str | None, str | None]:
    """Read optional opt-in 0600 env file when MUSE_RELAY_ENV_FILE is explicitly set."""
    if not env_file_raw:
        return None, None
    raw = env_file_raw.strip()
    if not raw or raw in ("none", "disabled"):
        return None, None
    p = Path(raw).expanduser()
    try:
        st = os.lstat(p)
    except OSError:
        return None, None
    if not stat.S_ISREG(st.st_mode):
        return None, "env file must be a regular file (not symlink)"
    if (st.st_mode & 0o077) != 0:
        return None, "env file permissions are too open (require chmod 600)"
    try:
        text = p.read_text(encoding="utf-8")
    except OSError:
        return None, "unable to read env file"
    primary = fallback = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
            v = v[1:-1]
        if not v:
            continue
        if k == "MUSE_RELAY_SDK_TOKEN":
            primary = v
        elif k == "MUSEGADGET_SDK_TOKEN":
            fallback = v
    return primary or fallback, None


def read_sdk_token_from_fd(fd: int | None) -> tuple[str | None, str, str | None]:
    """Read SDK token once from anonymous pipe FD (or direct env/env_file fallback) and scrub env vars."""
    helper_source = os.environ.pop("MUSE_RELAY_TOKEN_SOURCE", "").strip()
    helper_problem = os.environ.pop("MUSE_RELAY_TOKEN_PROBLEM", "").strip() or None
    env_primary = os.environ.pop("MUSE_RELAY_SDK_TOKEN", "").strip()
    env_fallback = os.environ.pop(config.SDK_TOKEN_ENV, "").strip()
    direct_env = env_primary or env_fallback

    if fd is not None:
        try:
            chunks: list[bytes] = []
            while True:
                data = os.read(fd, 4096)
                if not data:
                    break
                chunks.append(data)
                if sum(len(c) for c in chunks) > 1024:
                    break
        except OSError as exc:
            return None, "fd_error", f"failed to read sdk token fd: {type(exc).__name__}"
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

        token = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not token:
            return None, "unset", helper_problem
        if not _SDK_TOKEN_RE.fullmatch(token):
            return None, "invalid", "SDK token from credential pipe has invalid format"
        src = helper_source if helper_source in ("env", "env_file", "keychain_fd") else "keychain_fd"
        return token, src, helper_problem

    if direct_env:
        if not _SDK_TOKEN_RE.fullmatch(direct_env):
            return None, "env", "environment variable SDK token has invalid format"
        return direct_env, "env", None

    env_file_val = os.environ.get("MUSE_RELAY_ENV_FILE")
    file_tok, file_err = _read_sdk_token_from_env_file(env_file_val)
    if file_err:
        return None, "env_file", file_err
    if file_tok:
        if not _SDK_TOKEN_RE.fullmatch(file_tok):
            return None, "env_file", "env file SDK token has invalid format"
        return file_tok, "env_file", None

    return None, "unset", helper_problem


DELAY_SECONDS = 600


def format_fixed_notify_template(event_ref_id: str, category: str, event: dict, now: float) -> str:
    """Strictly construct the fixed relay message template with zero arbitrary user text."""
    if not _EVENT_REF_RE.fullmatch(event_ref_id):
        raise ValueError("invalid eventRefId format")
    if category not in _ALLOWED_NOTIFY_CATEGORIES:
        raise ValueError("invalid category")
    snap = event["dispatchSnapshot"]
    task = snap["taskId"]
    if not _ID_RE.fullmatch(task):
        raise ValueError("invalid taskId")
    verification = event.get("t3Verification", {})
    stamp = parse_iso_ts(verification.get("completedAt"))
    label = "completedAt"
    if stamp is None:
        stamp = parse_iso_ts(event.get("createdAt"))
        label = "observedAt"
    when = datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if stamp is not None else "unknown"
    detail = f"task={task} {label}={when}"
    if event.get("dedupTuple", {}).get("terminalStatus") == "completed_missing_evidence":
        # Older watchers and retries may still carry the legacy stopped category.
        category = "証拠未確認"
        detail += " T3=completed 証拠照合待ち"
    if stamp is not None and now - stamp >= DELAY_SECONDS:
        detail += " 【遅延配達】"
    if (snap.get("assignedProvider") == "verify-probe" or verification.get("providerInstanceId") == "verify-probe"
            or (snap.get("originChannel") == "verify-live" and snap.get("assignedModel") == "verify-probe")):
        detail += " 【検証プローブ】 provider=verify-probe"
    return f"[MUSE-RELAY-EVENT] ref={event_ref_id} status={category}\n{detail}"


def _extract_muse_error(ack: object) -> str:
    """Extract a sanitized, human-readable error description from LinkSession.send_chat()."""
    if not isinstance(ack, dict):
        return "unknown_muse_error"

    top_err = ack.get("error")
    if isinstance(top_err, str) and top_err.strip():
        return top_err.strip()[:300]
    if isinstance(top_err, dict):
        parts = [str(top_err.get(k)).strip() for k in ("code", "message") if top_err.get(k)]
        if parts:
            return ": ".join(parts)[:300]

    resp = ack.get("response")
    if isinstance(resp, dict):
        resp_err = resp.get("error")
        if isinstance(resp_err, dict):
            parts = [str(resp_err.get(k)).strip() for k in ("code", "message") if resp_err.get(k)]
            if parts:
                return ": ".join(parts)[:300]
        elif isinstance(resp_err, str) and resp_err.strip():
            return resp_err.strip()[:300]
        resp_msg = resp.get("message")
        if isinstance(resp_msg, str) and resp_msg.strip():
            return resp_msg.strip()[:300]
    elif isinstance(resp, str) and resp.strip():
        return resp.strip()[:300]

    status = ack.get("status")
    if isinstance(status, int):
        return f"http_{status}"
    return "unknown_muse_error"


def _extract_muse_message_id(ack: object) -> str | None:
    """Extract the acknowledged user message ID from LinkSession.send_chat() response shapes."""
    if not isinstance(ack, dict):
        return None
    resp = ack.get("response") if isinstance(ack.get("response"), dict) else {}
    resp_result = resp.get("result") if isinstance(resp.get("result"), dict) else {}
    ack_result = ack.get("result") if isinstance(ack.get("result"), dict) else {}
    for container in (resp_result, resp, ack_result, ack):
        for key in ("message_id", "reply_to_message_id", "id"):
            val = container.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


class HealthOnlyExecutor(Executor):
    """Minimal read-only executor blocking all remote shell/file commands."""

    def __init__(self, account: Account) -> None:
        super().__init__(account, ())

    def specs(self, **kwargs) -> dict:
        self.drop_ins = {}
        return {k: v for k, v in COMMAND_SPECS.items() if k not in RESTRICTED_BUILTINS}

    async def run(self, command: str, params: dict, *args, **kwargs):
        if command in RESTRICTED_BUILTINS:
            return {"ok": False, "error": f"{command} is disabled by muse-notify-relay safety policy"}
        return await super().run(command, params, *args, **kwargs)


class MuseRelayService(Service):
    """Single-purpose restricted notification relay service."""

    def __init__(
        self,
        *,
        sdk_token_source: str = "unset",
        sdk_token_problem: str | None = None,
        notify_session_id: str | None = None,
        notify_socket_path: Path | None = None,
        ledger_path: Path | None = None,
        **kwargs,
    ) -> None:
        super().__init__(**kwargs)
        self.sdk_token_source = sdk_token_source
        self.sdk_token_problem = sdk_token_problem
        raw_notify_sid = (notify_session_id or "").strip()
        if raw_notify_sid and _SESSION_ID_RE.fullmatch(raw_notify_sid):
            self.notify_session_id: str | None = raw_notify_sid
            self.notify_session_problem: str | None = None
        elif raw_notify_sid:
            self.notify_session_id = None
            self.notify_session_problem = "invalid_notify_session_id_format (UUID required)"
        else:
            self.notify_session_id = None
            self.notify_session_problem = "notify_session_id_not_configured"

        self.notify_socket_path = notify_socket_path
        self.ledger_path = ledger_path
        self._notify_lock = asyncio.Lock()
        self._notify_inflight = 0
        self._notify_sent_count = 0
        self._notify_rejected_count = 0

    async def serve_notify_relay(self, path: Path) -> asyncio.AbstractServer:
        """Serve the strictly restricted 0600 notification relay Unix domain socket."""
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
        if path.exists():
            path.unlink()
        server = await asyncio.start_unix_server(self._handle_notify_local, str(path), limit=64 * 1024)
        if os.geteuid() == 0:
            os.chown(path, 0, self.executor.account.gid)
            os.chmod(path, 0o660)
        else:
            os.chmod(path, 0o600)
        log.info(
            "accepting restricted relay events on %s (mode=%s, fixed_session=%s)",
            path,
            "0660" if os.geteuid() == 0 else "0600",
            self.notify_session_id or "UNSET/FAIL-CLOSED",
        )
        return server

    def _status_payload(self) -> dict:
        pairing = config.load_json(config.PAIRING_FILE)
        has_pairing = bool(pairing)
        pairing_problem = config.pairing_problem(pairing) if has_pairing else "not_paired"
        has_sdk_token = bool(self.sdk_token)
        plaintext_present = (config.state_dir() / config.SDK_TOKEN_FILE).exists()

        session = self._routable()
        connected = session is not None
        if connected:
            state = "connected"
        elif has_pairing and pairing_problem is None:
            state = "connecting"
        else:
            state = "unpaired"

        return {
            "state": state,
            "connected": connected,
            "paired": has_pairing and pairing_problem is None,
            "pairingProblem": pairing_problem if has_pairing else None,
            "hasSdkToken": has_sdk_token,
            "sdkTokenSource": self.sdk_token_source,
            "sdkTokenFingerprint": config.sdk_token_fingerprint(self.sdk_token),
            "sdkTokenProblem": self.sdk_token_problem,
            "plaintextSdkTokenPresent": plaintext_present,
            "museName": session.muse_name if session else None,
            "nodeId": self.identity.node_id if has_pairing else self.identity.setup_node_id,
            "bleName": "MG-mac" if sys.platform == "darwin" else self.identity.ble_name,
            "displayName": self.display_name,
            "stateDir": str(config.state_dir()),
            "notifySocketPath": str(self.notify_socket_path) if self.notify_socket_path else None,
            "ledgerPath": str(self.ledger_path) if self.ledger_path else None,
            "notifySessionConfigured": bool(self.notify_session_id),
            "notifySessionId": self.notify_session_id,
            "notifySessionProblem": self.notify_session_problem,
            "inflight": self._notify_inflight,
            "sentCount": self._notify_sent_count,
            "rejectedCount": self._notify_rejected_count,
            "sdkVersion": __version__,
            "pid": os.getpid(),
        }

    async def _handle_notify_local(self, reader, writer) -> None:
        try:
            line = await asyncio.wait_for(reader.readline(), 10)
            if not line:
                reply = {"ok": False, "error": "empty_request"}
            else:
                request = json.loads(line)
                reply = await self._dispatch_notify_request(request)
        except Exception as exc:
            self._notify_rejected_count += 1
            reply = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

        writer.write(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")
        try:
            await writer.drain()
        except (OSError, asyncio.TimeoutError):
            pass
        finally:
            writer.close()

    def _resolve_target_session(
        self, event_ref_id: str, dedup_key: str, category: str
    ) -> tuple[str | None, str, str | None, dict | None]:
        """Only a matched, current dispatch may use either destination."""
        blocked = (None, "blocked", "unverified_ledger_event", None)
        if not self.ledger_path:
            return blocked
        try:
            st = os.lstat(self.ledger_path)
            if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o022:
                return blocked
            data = json.loads(self.ledger_path.read_text(encoding="utf-8"))
            if data["eventByRef"][event_ref_id] != dedup_key:
                return blocked
            ev = data["events"][dedup_key]
            snap = ev["dispatchSnapshot"]
            run_id = snap["runId"]
            dispatch = data["dispatches"][run_id]
            if (
                ev["eventRefId"] != event_ref_id or ev["dedupKey"] != dedup_key
                or ev["category"] != category or dispatch["superseded"]
                or data["latestTaskRun"][snap["taskId"]] != run_id
                or any(dispatch[k] != snap[k] for k in ("runId", "threadId", "taskId", "revision"))
                or dispatch.get("originSessionId") != snap.get("originSessionId")
            ):
                return blocked
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return blocked

        origin = dispatch.get("originSessionId")
        if origin or dispatch.get("originRequired"):
            if (isinstance(origin, str) and _SESSION_ID_RE.fullmatch(origin)
                    and origin.lower() != (self.notify_session_id or "").lower()):
                return origin, "origin_session", None, ev
            return None, "origin_session", "invalid_origin_session_id", None
        if self.notify_session_id:
            return self.notify_session_id, "fallback_session", None, ev
        return None, "fallback_session", self.notify_session_problem or "notify_session_id_not_configured", None

    def _recovery_notice(self, ref: str, outcome: str | None = None) -> str | None:
        """Claim before sending. A lost ACK must never trigger a duplicate."""
        if not self.ledger_path:
            return None
        st = os.lstat(self.ledger_path)
        if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o022:
            return None
        ledger = RelayLedger(self.ledger_path)
        with ledger.locked():
            data = ledger.load()
            for record in data.get("serviceRecoveries", []):
                if record.get("recoveryId") != ref or record.get("state") != "recovered":
                    continue
                if outcome is not None:
                    if record.get("notice") == "send_unknown":
                        record["notice"] = outcome
                        ledger.save(data)
                    return None
                if record.get("notice") != "pending":
                    return None
                reason, actions, at = record["reason"], record["actions"], record["recoveredAt"]
                if (reason not in ("unloaded", "socket_unresponsive")
                        or actions not in (["bootstrap"], ["kickstart"], ["bootstrap", "kickstart"])
                        or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", at)):
                    return None
                record["notice"] = "send_unknown"
                ledger.save(data)
                return (f"[MUSE-RELAY-RECOVERY] 自動復旧 reason={reason} "
                        f"actions={','.join(actions)} recoveredAt={at}")
        return None

    async def _dispatch_notify_request(self, request: object) -> dict:
        if not isinstance(request, dict):
            self._notify_rejected_count += 1
            return {"ok": False, "error": "request must be a JSON object"}

        op = request.get("op")
        if op == "status":
            return {"ok": True, "status": self._status_payload()}
        if op == "relay_status":
            return {"ok": True, "relay": self._status_payload()}

        if op == "send_recovery":
            ref = request.get("recoveryId")
            if (set(request) != {"op", "recoveryId"} or not isinstance(ref, str)
                    or not re.fullmatch("[0-9a-f]{24}", ref) or not self.notify_session_id):
                return {"ok": False, "error": "invalid_recovery_request"}
            # The local socket usually starts before the outbound Muse link.
            for _ in range(16):
                if self._routable():
                    break
                await asyncio.sleep(0.5)
            if not self._routable():
                return {"ok": False, "deliveryState": "pending"}
            body = self._recovery_notice(ref)
            if not body:
                return {"ok": False, "error": "unverified_recovery"}
            reply = await self._send_fixed(ref, "復旧", self.notify_session_id, "fixed_session", body)
            state = reply["deliveryState"]
            self._recovery_notice(ref, "pending" if state in ("not_connected", "queue_full") else state)
            return reply

        if op != "send_verified_event":
            self._notify_rejected_count += 1
            return {
                "ok": False,
                "error": "operation_not_allowed_on_notify_relay",
                "allowedOps": ["status", "relay_status", "send_verified_event", "send_recovery"],
            }

        extra_keys = sorted(set(request.keys()) - _ALLOWED_NOTIFY_REQUEST_KEYS)
        if extra_keys:
            self._notify_rejected_count += 1
            return {
                "ok": False,
                "error": f"forbidden_fields: {', '.join(extra_keys)}",
            }

        event_ref_id = request.get("eventRefId")
        category = request.get("category")
        dedup_key = request.get("dedupKey")

        if not isinstance(event_ref_id, str) or not _EVENT_REF_RE.fullmatch(event_ref_id):
            self._notify_rejected_count += 1
            return {"ok": False, "error": "invalid_event_ref_id"}
        if not isinstance(category, str) or category not in _ALLOWED_NOTIFY_CATEGORIES:
            self._notify_rejected_count += 1
            return {"ok": False, "error": "invalid_category"}
        if not isinstance(dedup_key, str) or not _DEDUP_KEY_RE.fullmatch(dedup_key):
            self._notify_rejected_count += 1
            return {"ok": False, "error": "invalid_dedup_key"}

        target_session_id, routing, resolve_err, event = self._resolve_target_session(
            event_ref_id, dedup_key, category
        )
        if not target_session_id:
            self._notify_rejected_count += 1
            dstate = resolve_err if resolve_err in (
                "invalid_origin_session_id", "unverified_ledger_event"
            ) else "blocked_no_session_id"
            return {
                "ok": False,
                "deliveryState": dstate,
                "routing": routing,
                "error": resolve_err or "notify_session_id_not_configured",
            }

        # Older queued events predate the completedAt field.
        verification = event.get("t3Verification", {})
        if "completedAt" not in verification:
            snap = event["dispatchSnapshot"]
            verification["completedAt"] = await asyncio.to_thread(
                local_run_completion, snap["threadId"], snap["runId"]
            )
        body = format_fixed_notify_template(event_ref_id, category, event, time.time())
        return await self._send_fixed(event_ref_id, category, target_session_id, routing, body, dedup_key)

    async def _send_fixed(self, event_ref_id, category, target_session_id, routing, fixed_body, dedup_key=None):
        if self._notify_inflight >= NOTIFY_MAX_QUEUE_INFLIGHT:
            return {
                "ok": False,
                "deliveryState": "queue_full",
                "error": "notify relay queue full",
            }

        self._notify_inflight += 1
        try:
            async with self._notify_lock:
                session = self._routable()
                if session is None:
                    return {
                        "ok": False,
                        "deliveryState": "not_connected",
                        "error": "not connected to the Muse",
                        "eventRefId": event_ref_id,
                        "sessionId": target_session_id,
                        "routing": routing,
                    }

                if dedup_key:
                    # Claim at the last possible moment, after waiting for the queue.
                    # If the client or service dies after send, require a history check.
                    ledger = RelayLedger(self.ledger_path)
                    with ledger.locked():
                        target, _, _, event = self._resolve_target_session(event_ref_id, dedup_key, category)
                        delivery = event["delivery"] if event else {}
                        if (target != target_session_id
                                or delivery.get("state") not in ("pending_send", "retry_waiting")
                                or delivery["attempts"] >= delivery["maxAttempts"]
                                or (delivery.get("nextRetryAt") or 0) > time.time()):
                            return {"ok": False, "deliveryState": "unverified_ledger_event"}
                        data = ledger.load()
                        data["events"][dedup_key]["delivery"].update(state="send_unknown", nextRetryAt=None)
                        ledger.save(data)

                log.info(
                    "relaying verified event ref=%s category=%s to side-chat session=%s routing=%s",
                    event_ref_id,
                    category,
                    target_session_id,
                    routing,
                )
                try:
                    # Dedicated side-chat send: NO device hint, NO reply wait
                    ack = await asyncio.wait_for(
                        session.send_chat(fixed_body, target_session_id),
                        timeout=NOTIFY_SEND_TIMEOUT_S,
                    )
                except asyncio.TimeoutError:
                    return {
                        "ok": False,
                        "deliveryState": "send_unknown",
                        "error": "Muse did not acknowledge relay notification before timeout",
                        "eventRefId": event_ref_id,
                        "sessionId": target_session_id,
                        "routing": routing,
                    }
                except Exception as exc:
                    return {
                        "ok": False,
                        "deliveryState": "send_unknown",
                        "error": type(exc).__name__,
                        "eventRefId": event_ref_id,
                        "sessionId": target_session_id,
                        "routing": routing,
                    }

                resp_body = ack.get("response") if isinstance(ack, dict) else None
                http_status = ack.get("status") if isinstance(ack, dict) and isinstance(ack.get("status"), int) else None
                ack_rejected = (
                    not isinstance(ack, dict)
                    or ack.get("ok") is not True
                    or (http_status is not None and not 200 <= http_status < 300)
                    or (isinstance(resp_body, dict) and resp_body.get("ok") is False)
                )
                if not isinstance(ack, dict) or not isinstance(ack.get("ok"), bool):
                    return {"ok": False, "deliveryState": "send_unknown", "error": "invalid Muse ACK"}
                if ack_rejected:
                    err_detail = _extract_muse_error(ack)
                    log.warning(
                        "Muse rejected relay event ref=%s session=%s routing=%s status=%s error=%s",
                        event_ref_id,
                        target_session_id,
                        routing,
                        http_status,
                        err_detail,
                    )
                    reply = {
                        "ok": False,
                        "deliveryState": "rejected_by_muse",
                        "error": err_detail,
                        "eventRefId": event_ref_id,
                        "sessionId": target_session_id,
                        "routing": routing,
                    }
                    if http_status is not None:
                        reply["httpStatus"] = http_status
                    return reply

                self._notify_sent_count += 1
                msg_id = _extract_muse_message_id(ack)
                log.info(
                    "delivered verified event ref=%s session=%s routing=%s status=%s message_id=%s",
                    event_ref_id,
                    target_session_id,
                    routing,
                    http_status,
                    msg_id or "-",
                )
                reply = {
                    "ok": True,
                    "deliveryState": "sent_acked",
                    "eventRefId": event_ref_id,
                    "category": category,
                    "sessionId": target_session_id,
                    "routing": routing,
                    "messageId": msg_id,
                    "template": fixed_body,
                }
                if http_status is not None:
                    reply["httpStatus"] = http_status
                return reply
        finally:
            self._notify_inflight -= 1


def run_relay_service(service: MuseRelayService, notify_sock: Path) -> None:
    """Run MuseRelayService serving strictly the restricted notify-relay socket."""
    async def runner() -> None:
        loop = asyncio.get_running_loop()
        for signum in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(signum, service.stop)
        notify_server = await service.serve_notify_relay(notify_sock)
        try:
            await service.run()
        finally:
            notify_server.close()

    reaper.start_child_reaper()
    with error_report.watch_run(__version__):
        asyncio.run(runner())


def main() -> int:
    ap = argparse.ArgumentParser(description="muse-notify-relay standalone macOS resident service")
    ap.add_argument(
        "--sdk-token-fd",
        type=int,
        default=None,
        help="Private pipe file descriptor supplying the SDK token from MuseRelayKeychainHelper",
    )
    args = ap.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    state_dir_env = os.environ.get("MUSE_RELAY_STATE_DIR") or os.environ.get("MUSEGADGET_STATE_DIR")
    if state_dir_env:
        os.environ["MUSEGADGET_STATE_DIR"] = str(Path(state_dir_env).expanduser())
    else:
        os.environ["MUSEGADGET_STATE_DIR"] = str(Path.home() / ".muse-relay" / "state")

    state_dir = config.state_dir()
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(state_dir, 0o700)
    except OSError:
        pass

    sdk_token, sdk_token_source, sdk_token_problem = read_sdk_token_from_fd(args.sdk_token_fd)
    if sdk_token_problem:
        log.warning("SDK token warning (%s); continuing without token until configured", sdk_token_problem)

    display_name = os.environ.get("MUSE_RELAY_DISPLAY_NAME") or "MuseRelay-Mac"
    notify_session_id = os.environ.get("MUSE_RELAY_SESSION_ID", "").strip()
    notify_sock_env = os.environ.get("MUSE_RELAY_SOCKET", "").strip()
    notify_sock = (
        Path(notify_sock_env).expanduser()
        if notify_sock_env
        else (Path.home() / ".muse-relay" / "notify-relay.sock")
    )
    ledger_env = os.environ.get("MUSE_RELAY_LEDGER", "").strip()
    ledger_path = (
        Path(ledger_env).expanduser()
        if ledger_env
        else (Path.home() / ".muse-relay" / "relay-ledger.json")
    )

    ident = identity.load_or_create()
    exe = HealthOnlyExecutor(Account.current())
    guide_text = (
        f"muse-notify-relay ({display_name}) — verified completion notification bridge "
        f"delivering fixed-template events to origin side chat or fallback '{notify_session_id or 'unset'}'."
    )
    service = MuseRelayService(
        identity=ident,
        executor=exe,
        sdk_token=sdk_token,
        sdk_token_source=sdk_token_source,
        sdk_token_problem=sdk_token_problem,
        display_name=display_name,
        guide=guide_text,
        notify_session_id=notify_session_id,
        notify_socket_path=notify_sock,
        ledger_path=ledger_path,
    )

    log.info(
        "starting muse-notify-relay service node=%s ble=%s sock=%s ledger=%s notify_session=%s token_src=%s",
        ident.setup_node_id,
        "MG-mac" if sys.platform == "darwin" else ident.ble_name,
        notify_sock,
        ledger_path,
        service.notify_session_id or "UNSET",
        sdk_token_source,
    )
    run_relay_service(service, notify_sock)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
