#!/usr/bin/env python3
"""Independent T3 verification, deduplication, retry control, and restricted Muse relay client.

Design guarantees:
- Never reads or handles the Muse Gadget SDK token, Keychain, or pairing.json.
- Never sends arbitrary message bodies or arbitrary destinations to Muse.
- Independently verifies every completion candidate via public `t3 thread show --json`
  and local artifact / PROGRESS.md inspection before emitting a fixed-template event
  (`eventRefId` + category 完了/証拠未確認/停止/失敗) to `notify-relay.sock`.
- Deduplicates strictly by `(taskId, runId, terminalStatus, revision)` persisted in an
  atomic, flock-protected ledger (`~/.muse-relay/relay-ledger.json`, mode 0600).
- Never blindly resends on `send_unknown` (timeout / ambiguous ack); caps retries on
  definite transport failures and hands remaining undelivered events to an external
  watchdog / periodic reconciliation job via `t3-lane-relay reconcile`.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_HOME_DIR = Path.home() / ".muse-relay"
DEFAULT_NOTIFY_SOCKET = DEFAULT_HOME_DIR / "notify-relay.sock"
DEFAULT_LEDGER_PATH = DEFAULT_HOME_DIR / "relay-ledger.json"

TERMINAL_STATUS_TO_CATEGORY: dict[str, str] = {
    "completed": "完了",
    "failed": "失敗",
    "errored": "失敗",
    "cancelled": "停止",
    "canceled": "停止",
    "interrupted": "停止",
    "stopped": "停止",
}
NON_TERMINAL_STATUSES = frozenset({
    "running",
    "queued",
    "pending",
    "starting",
    "preparing",
    "in_progress",
    "waiting",
    "needs_input",
})
VALID_CANDIDATE_STATUSES = frozenset({"completed", "stopped", "failed"})
_ID_RE = re.compile(r"^[A-Za-z0-9:._/@%-]{1,160}$")
_SESSION_ID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def is_valid_session_id(val: str | None) -> bool:
    return bool(val and isinstance(val, str) and _SESSION_ID_RE.fullmatch(val.strip()))


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_ts(val: str | None) -> float | None:
    if not val or not isinstance(val, str):
        return None
    try:
        return datetime.fromisoformat(val.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        elif v is not None:
            out[k] = v
    return out


def resolve_relay_config() -> dict[str, Any]:
    """Load non-secret settings from config.example.json -> ~/.muse-relay/config.json -> config.local.json -> env."""
    cfg: dict[str, Any] = {}
    ignore_local = os.environ.get("MUSE_RELAY_IGNORE_LOCAL_CONFIG") == "1"
    candidates: list[Path] = [PROJECT_ROOT / "config.example.json"]
    if not ignore_local:
        candidates.extend([
            Path.home() / ".muse-relay" / "config.json",
            PROJECT_ROOT / "config.json",
            PROJECT_ROOT / "config.local.json",
        ])
    explicit = os.environ.get("MUSE_RELAY_CONFIG", "").strip()
    if explicit:
        ep = Path(explicit).expanduser()
        candidates.append(ep if ep.is_absolute() else (PROJECT_ROOT / ep))

    for p in candidates:
        if p.exists():
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    cfg = _deep_merge(cfg, data)
            except (OSError, ValueError):
                pass

    nr = cfg.get("notifyRelay") if isinstance(cfg.get("notifyRelay"), dict) else {}

    def expand(p: str | None, fallback: Path) -> Path:
        if not p:
            return fallback
        path = Path(p).expanduser()
        return path if path.is_absolute() else (PROJECT_ROOT / path)

    notify_socket = expand(
        os.environ.get("MUSE_RELAY_SOCKET") or cfg.get("socketPath"),
        DEFAULT_NOTIFY_SOCKET,
    )
    ledger_path = expand(
        os.environ.get("MUSE_RELAY_LEDGER") or cfg.get("ledgerPath"),
        DEFAULT_LEDGER_PATH,
    )
    logs_dir = expand(
        os.environ.get("MUSE_RELAY_LOGS_DIR") or cfg.get("logsDir"),
        DEFAULT_HOME_DIR / "logs",
    )
    session_id = (
        os.environ["MUSE_RELAY_SESSION_ID"]
        if "MUSE_RELAY_SESSION_ID" in os.environ
        else str(nr.get("sessionId") or "")
    )
    t3_bin_cfg = str(os.environ.get("T3_BIN") or nr.get("t3Bin") or "t3").strip()
    return {
        "socketPath": notify_socket,
        "ledgerPath": ledger_path,
        "logsDir": logs_dir,
        "sessionId": session_id,
        "t3Bin": t3_bin_cfg,
        "maxRetryAttempts": max(1, int(nr.get("maxRetryAttempts", 3))),
        "retryBaseSec": max(1, int(nr.get("retryBaseSec", 5))),
        "watchMaxSec": max(60, int(nr.get("watchMaxSec", 14400))),
    }


def resolve_t3_bin() -> str:
    cfg_bin = resolve_relay_config().get("t3Bin") or "t3"
    if Path(cfg_bin).is_absolute():
        return cfg_bin
    found = shutil.which(cfg_bin)
    if found:
        return found
    return str(Path.home() / ".local" / "bin" / cfg_bin)


def make_dedup_key(task_id: str, run_id: str, terminal_status: str, revision: str) -> str:
    raw = f"{task_id}|{run_id}|{terminal_status}|{revision}"
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]
    return f"dk-{digest}"


def make_event_ref_id(dedup_key: str, created_epoch: float) -> str:
    stamp = datetime.fromtimestamp(created_epoch, tz=timezone.utc).strftime("%Y%m%d%H%M%S")
    digest = hashlib.sha256(f"{dedup_key}|{created_epoch:.6f}".encode("utf-8")).hexdigest()[:12]
    return f"evt-{stamp}-{digest}"


def sha256_file_prefix(path: Path, chars: int = 16) -> str | None:
    try:
        h = hashlib.sha256()
        with path.open("rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()[:chars]
    except OSError:
        return None


def is_within_dir(target: Path, base: Path) -> bool:
    try:
        target.resolve().relative_to(base.resolve())
        return True
    except (ValueError, OSError):
        return False


def run_ordinal(thread_id: str, run_id: str) -> int:
    prefix = "run:thread:" + quote(thread_id, safe="") + ":ordinal:"
    match = re.fullmatch(re.escape(prefix) + r"([1-9][0-9]{0,17})", run_id)
    return int(match[1]) if match else 0


def origin_error(session_id: str, fallback: str) -> str | None:
    if not session_id:
        return "missing_originSessionId"
    if not is_valid_session_id(session_id):
        return "invalid_originSessionId"
    if session_id.lower() == fallback.strip().lower():
        return "reserved_fallback_session"
    return None


class RelayLedger:
    """Atomic, flock-serialized JSON ledger for dispatches, candidates, and verified events."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.lock_path = path.parent / f".{path.name}.lock"

    @contextlib.contextmanager
    def locked(self, *, watchdog: bool = False, purpose: str = ""):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock_path = self.lock_path.with_suffix(".watchdog.lock") if watchdog else self.lock_path
        if purpose:
            lock_path = self.lock_path.with_suffix(f".{purpose}.lock")
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {"version": 1, "dispatches": {}, "latestTaskRun": {}, "candidates": {}, "events": {}, "eventByRef": {}}
        # A live probe also writes here. Never replace an unreadable ledger with
        # an empty one, which would orphan every previously issued reference.
        data = json.loads(self.path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("invalid relay ledger")
        for key in ("dispatches", "latestTaskRun", "candidates", "events", "eventByRef"):
            if not isinstance(data.setdefault(key, {}), dict):
                raise ValueError(f"invalid relay ledger field: {key}")
        return data

    def save(self, data: dict[str, Any]) -> None:
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = self.path.parent / f".{self.path.name}.{os.getpid()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
            os.chmod(self.path, 0o600)
        except BaseException:
            with contextlib.suppress(OSError):
                tmp.unlink()
            raise


def local_run_completion(thread_id: str, run_id: str) -> str | None:
    """Optional display metadata only. Never use the projection to authorize delivery."""
    home = Path(os.environ.get("T3CODE_HOME") or Path.home() / ".t3").expanduser()
    db = home / "userdata/statev2.sqlite"
    if not db.is_file():
        return None
    try:
        with contextlib.closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro",
                                               uri=True, timeout=0.2)) as conn:
            row = conn.execute(
                "SELECT completed_at FROM orchestration_v2_projection_runs "
                "WHERE thread_id=? AND run_id=?", (thread_id, run_id)
            ).fetchone()
            return row[0] if row else None
    except (sqlite3.Error, OSError):
        return None


def default_t3_show_runner(thread_id: str) -> dict[str, Any]:
    """Query public `t3 thread show --json <threadId>` independently."""
    t3_bin = resolve_t3_bin()
    if not Path(t3_bin).exists():
        raise FileNotFoundError(f"t3 CLI not found at {t3_bin}")
    proc = subprocess.run(
        [t3_bin, "thread", "show", "--messages", "1", "--json", thread_id],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"t3 thread show failed: exit {proc.returncode}")
    parsed = json.loads(proc.stdout)
    if not isinstance(parsed, dict):
        raise ValueError("unexpected non-object output from t3 thread show --json")
    if "thread" in parsed and isinstance(parsed["thread"], dict):
        parsed = parsed["thread"]
    if (parsed.get("status") in TERMINAL_STATUS_TO_CATEGORY and parsed.get("threadId") == thread_id
            and parsed.get("latestRunId") and not parsed.get("completedAt")):
        parsed["completedAt"] = local_run_completion(thread_id, parsed["latestRunId"])
    return parsed


def default_relay_socket_rpc(socket_path: Path, payload: dict[str, Any], timeout_s: float = 20.0) -> dict[str, Any]:
    """Send a single JSON line to notify-relay.sock and read one JSON line reply."""
    if not socket_path.exists():
        return {"ok": False, "deliveryState": "socket_unavailable", "error": f"relay socket not found: {socket_path}"}
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connected = False
    sock.settimeout(timeout_s)
    try:
        sock.connect(str(socket_path))
        connected = True
        sock.sendall((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf += chunk
            if len(buf) > 512 * 1024:
                break
        if not buf:
            return {"ok": False, "deliveryState": "send_unknown", "error": "empty reply from notify relay socket"}
        line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace")
        reply = json.loads(line)
        if not isinstance(reply, dict) or not isinstance(reply.get("ok"), bool):
            raise ValueError("invalid reply")
        return reply
    except (ValueError, OSError) as exc:
        return {"ok": False, "deliveryState": "send_unknown" if connected else "socket_unavailable",
                "error": type(exc).__name__}
    finally:
        sock.close()


def _extract_t3_fields(t3_data: dict[str, Any]) -> dict[str, Any]:
    thread_id = str(t3_data.get("threadId") or t3_data.get("id") or "")
    latest_run_id = str(
        t3_data.get("latestRunId")
        or t3_data.get("runId")
        or (t3_data.get("latestRun", {}).get("runId") if isinstance(t3_data.get("latestRun"), dict) else "")
        or ""
    )
    status = str(
        t3_data.get("status")
        or (t3_data.get("latestRun", {}).get("status") if isinstance(t3_data.get("latestRun"), dict) else "")
        or ""
    ).strip().lower()
    provider = str(
        t3_data.get("providerInstanceId")
        or t3_data.get("provider")
        or (t3_data.get("latestRun", {}).get("providerInstanceId") if isinstance(t3_data.get("latestRun"), dict) else "")
        or ""
    ).strip()
    model = str(
        t3_data.get("executedModel")
        or t3_data.get("model")
        or (t3_data.get("latestRun", {}).get("model") if isinstance(t3_data.get("latestRun"), dict) else "")
        or ""
    ).strip()
    latest = t3_data.get("latestRun") or {}
    completed = t3_data.get("completedAt") or t3_data.get("endedAt")
    if isinstance(latest, dict) and latest.get("runId") == latest_run_id:
        completed = latest.get("completedAt") or latest.get("endedAt") or completed
    error = t3_data.get("error")
    if isinstance(error, dict):
        error = error.get("message") or json.dumps(error, ensure_ascii=False)
    elif error is not None:
        error = str(error)
    return {
        "threadId": thread_id,
        "latestRunId": latest_run_id,
        "status": status,
        "completedAt": completed,
        "providerInstanceId": provider,
        "model": model,
        "error": error,
        "branch": t3_data.get("branch"),
        "worktreePath": t3_data.get("worktreePath"),
        "linkedPullRequest": t3_data.get("linkedPullRequest"),
    }


def _verify_artifacts(
    dispatch: dict[str, Any],
    *,
    completed_at: str | None = None,
    progress_override: str | None = None,
    declared_artifacts: list[str] | None = None,
    expected_artifacts: list[str] | None = None,
) -> dict[str, Any]:
    work_dir_str = dispatch.get("workDir") or ""
    work_dir = Path(work_dir_str).expanduser().resolve() if work_dir_str else None
    dispatched_epoch = parse_iso_ts(dispatch.get("dispatchedAt"))

    completed_epoch = parse_iso_ts(completed_at)

    def fresh(mtime: float) -> bool:
        # Shared journals may be updated by another run before a later reconcile.
        return dispatched_epoch is not None and mtime >= dispatched_epoch - 1.0 and (
            completed_epoch is None or mtime <= completed_epoch + 1.0
        )

    # Registration stores canonical paths. Never re-resolve the allowlist itself:
    # a link swapped after dispatch must not authorize a new target.
    registered = dispatch.get("progressPath") or (str(work_dir / "PROGRESS.md") if work_dir else "")
    progress_path = Path(registered) if registered else None
    if progress_override and not registered:
        candidate = Path(progress_override).expanduser()
        if work_dir and is_within_dir(candidate, work_dir):
            progress_path = candidate
    progress_within = bool(progress_path and work_dir and is_within_dir(progress_path, work_dir))
    progress_allowed = progress_within
    if progress_path and str(progress_path) == registered:
        progress_allowed = progress_path.is_absolute() and str(progress_path.resolve()) == registered

    progress_exists = False
    progress_mtime = None
    progress_updated = False
    progress_sha = None

    if progress_path and progress_allowed and progress_path.is_file():
        st = progress_path.stat()
        progress_exists = True
        progress_mtime = st.st_mtime
        progress_updated = fresh(st.st_mtime)
        progress_sha = sha256_file_prefix(progress_path)

    combined: list[tuple[str, str]] = []
    seen_raw: dict[str, int] = {}
    for src, raw_list in (("candidate", declared_artifacts or []), ("dispatch", expected_artifacts or [])):
        for raw_art in raw_list:
            if not raw_art or not isinstance(raw_art, str):
                continue
            cleaned = raw_art.strip()
            if not cleaned:
                continue
            if cleaned in seen_raw:
                idx = seen_raw[cleaned]
                prev_path, prev_src = combined[idx]
                if prev_src != src and prev_src != "candidate+dispatch":
                    combined[idx] = (prev_path, "candidate+dispatch")
                continue
            seen_raw[cleaned] = len(combined)
            combined.append((cleaned, src))

    verified_artifacts: list[dict[str, Any]] = []
    rejected_artifacts: list[str] = []
    for raw_art, art_source in combined:
        p = Path(raw_art).expanduser()
        if not p.is_absolute() and work_dir:
            p = work_dir / p
        external = not work_dir or not is_within_dir(p, work_dir)
        pinned = raw_art in dispatch.get("expectedArtifacts", [])
        if (external and not pinned) or (pinned and str(p.resolve()) != raw_art):
            rejected_artifacts.append(raw_art)
            continue
        if p.is_file():
            st = p.stat()
            verified_artifacts.append({
                "path": str(p.resolve()),
                "external": external,
                "source": art_source,
                "exists": True,
                "sizeBytes": st.st_size,
                "sha256Prefix": sha256_file_prefix(p),
                "updatedSinceDispatch": fresh(st.st_mtime),
            })
        else:
            verified_artifacts.append({
                "path": str(p),
                "source": art_source,
                "exists": False,
                "sizeBytes": 0,
                "sha256Prefix": None,
                "updatedSinceDispatch": False,
            })

    has_verified_artifact = any(
        a["exists"] and a["updatedSinceDispatch"]
        for a in verified_artifacts
    )
    evidence_ok = bool((progress_exists and progress_updated) or has_verified_artifact)
    return {
        "progressPath": str(progress_path) if progress_path else None,
        "progressWithinWorkDir": progress_within,
        "progressExists": progress_exists,
        "progressUpdatedSinceDispatch": progress_updated,
        "progressMtime": progress_mtime,
        "progressSha256Prefix": progress_sha,
        "artifacts": verified_artifacts,
        "rejectedOutsideWorkDir": rejected_artifacts,
        "evidenceOk": evidence_ok,
    }


def launchctl(*args: str) -> int:
    # Never log launchctl print output (includes the service environment).
    try:
        return subprocess.run(
            ["/bin/launchctl", *args], stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=15, check=False,
        ).returncode
    except subprocess.TimeoutExpired:
        return 124
    except OSError:
        return 127


def ensure_service(path: Path, rpc: Callable, *, control=launchctl, sleep=time.sleep) -> dict:
    label = os.environ.get("MUSE_RELAY_LAUNCHD_LABEL") or "local.muse-notify-relay"
    domain = f"gui/{os.getuid()}"
    target = f"{domain}/{label}"
    plist = Path.home() / "Library/LaunchAgents" / f"{label}.plist"

    def responsive() -> bool:
        try:
            reply = rpc(path, {"op": "status"}, 2.0)
            return (isinstance(reply, dict) and reply.get("ok") is True
                    and isinstance(reply.get("status"), dict))
        except (ValueError, OSError):
            return False

    def ready(attempts: int) -> bool:
        for i in range(attempts):
            if i:
                sleep(1)
            if responsive():
                return True
        return False

    loaded = control("print", target)
    if loaded == 0 and ready(3):
        return {"state": "healthy"}

    result = {"at": utc_now_iso(), "state": "failed", "target": target, "actions": []}
    if loaded not in (0, 113):
        return dict(result, reason="launchctl_print_failed", exitCode=loaded)
    result["reason"] = "unloaded" if loaded else "socket_unresponsive"
    if loaded:
        result["actions"].append("bootstrap")
        rc = control("bootstrap", domain, str(plist))
        # A concurrent login or install may have loaded the job first.
        if rc and control("print", target):
            return dict(result, exitCode=rc)
        if ready(8) and control("print", target) == 0:
            return dict(result, state="recovered")

    result["actions"].append("kickstart")
    rc = control("kickstart", "-k", target)
    if ready(12) and control("print", target) == 0:
        result["state"] = "recovered"
    else:
        result.update(exitCode=rc, error="service_not_ready")
    return result


class NotifyRelayController:
    """Orchestrates dispatch registration, independent T3 verification, dedup, and relay delivery."""

    def __init__(
        self,
        *,
        ledger_path: Path | None = None,
        notify_socket_path: Path | None = None,
        max_retry_attempts: int | None = None,
        retry_base_sec: int | None = None,
        t3_show_runner: Callable[[str], dict[str, Any]] = default_t3_show_runner,
        socket_rpc: Callable[[Path, dict[str, Any], float], dict[str, Any]] = default_relay_socket_rpc,
        clock: Callable[[], float] = time.time,
    ) -> None:
        cfg = resolve_relay_config()
        self.fallback_session = cfg["sessionId"]
        self.ledger = RelayLedger(ledger_path or cfg["ledgerPath"])
        self.notify_socket_path = notify_socket_path or cfg["socketPath"]
        self.max_retry_attempts = max_retry_attempts if max_retry_attempts is not None else cfg["maxRetryAttempts"]
        self.retry_base_sec = retry_base_sec if retry_base_sec is not None else cfg["retryBaseSec"]
        self.t3_show_runner = t3_show_runner
        self.socket_rpc = socket_rpc
        self.clock = clock

    def register_dispatch(
        self,
        *,
        task_id: str,
        thread_id: str,
        run_id: str,
        assigned_provider: str = "",
        assigned_model: str = "",
        origin_channel: str = "main",
        origin_session_id: str = "",
        work_dir: str = "",
        progress_path: str = "",
        expected_artifacts: list[str] | None = None,
        revision: str = "r1",
        watcher_pid: int | None = None,
    ) -> dict[str, Any]:
        for label, val in (("taskId", task_id), ("threadId", thread_id), ("runId", run_id), ("revision", revision)):
            if not val or not _ID_RE.fullmatch(val):
                return {"ok": False, "error": f"invalid_{label}"}

        raw_origin_sid = (origin_session_id or "").strip()
        if raw_origin_sid:
            error = origin_error(raw_origin_sid, self.fallback_session)
            if error:
                return {"ok": False, "error": error}
        probe = (origin_channel.strip() == "verify-live", thread_id == "mcp:step4-live-verify",
                 assigned_provider.strip() == "verify-probe", assigned_model.strip() == "verify-probe")
        if any(probe) and (not all(probe) or raw_origin_sid):
            return {"ok": False, "error": "invalid_verify_dispatch"}

        if not all(probe) and not raw_origin_sid:
            return {"ok": False, "error": "missing_originSessionId"}
        if all(probe) and (not re.fullmatch(r"step4-verify-[0-9]+", task_id)
                           or run_id != "run:step4-live-verify:" + task_id.removeprefix("step4-verify-")):
            return {"ok": False, "error": "invalid_verify_dispatch"}
        ordinal = run_ordinal(thread_id, run_id)
        if run_id.startswith("run:thread:") and not ordinal:
            return {"ok": False, "error": "invalid_runId"}

        now_iso = utc_now_iso()
        resolved_work_dir = str(Path(work_dir).expanduser().resolve()) if work_dir else ""
        progress = Path(progress_path or "PROGRESS.md").expanduser()
        if resolved_work_dir and not progress.is_absolute():
            progress = Path(resolved_work_dir) / progress
        resolved_progress = str(progress.resolve()) if progress_path or resolved_work_dir else ""
        normalized_artifacts: list[str] = []
        for raw_art in (expected_artifacts or []):
            if not raw_art or not isinstance(raw_art, str):
                continue
            cleaned = raw_art.strip()
            if not cleaned:
                continue
            p = Path(cleaned).expanduser()
            if not p.is_absolute() and resolved_work_dir:
                p = Path(resolved_work_dir) / p
            resolved_art = str(p.resolve())
            if resolved_art not in normalized_artifacts:
                normalized_artifacts.append(resolved_art)

        with self.ledger.locked():
            data = self.ledger.load()
            prev_run_id = data["latestTaskRun"].get(task_id)
            if run_id in data["dispatches"]:
                return {"ok": False, "error": "run_already_registered"}
            if ordinal and any(run_ordinal(thread_id, rid) > ordinal for rid in data["dispatches"]):
                return {"ok": False, "error": "stale_run_ordinal"}
            if prev_run_id and (all(probe) or data["dispatches"].get(prev_run_id, {}).get("originChannel") == "verify-live"):
                return {"ok": False, "error": "invalid_verify_dispatch"}
            superseded_prev = None
            if prev_run_id and prev_run_id != run_id and prev_run_id in data["dispatches"]:
                data["dispatches"][prev_run_id]["superseded"] = True
                data["dispatches"][prev_run_id]["supersededBy"] = run_id
                data["dispatches"][prev_run_id]["supersededAt"] = now_iso
                superseded_prev = prev_run_id

            record = {
                "taskId": task_id,
                "threadId": thread_id,
                "runId": run_id,
                "assignedProvider": assigned_provider.strip(),
                "assignedModel": assigned_model.strip(),
                "originChannel": origin_channel.strip() or "main",
                "originSessionId": raw_origin_sid or None,
                "originRequired": not all(probe),
                "workDir": resolved_work_dir,
                "progressPath": resolved_progress,
                "expectedArtifacts": normalized_artifacts,
                "revision": revision.strip(),
                "dispatchedAt": now_iso,
                "superseded": False,
                "supersededBy": None,
                "watcherPid": watcher_pid,
            }
            data["dispatches"][run_id] = record
            data["latestTaskRun"][task_id] = run_id
            self.ledger.save(data)

        return {"ok": True, "dispatch": record, "supersededRunId": superseded_prev}

    def set_watcher_pid(self, run_id: str, pid: int) -> None:
        with self.ledger.locked():
            data = self.ledger.load()
            if run_id in data["dispatches"]:
                data["dispatches"][run_id]["watcherPid"] = pid
                self.ledger.save(data)

    def is_run_superseded(self, run_id: str) -> bool:
        with self.ledger.locked():
            data = self.ledger.load()
            d = data["dispatches"].get(run_id)
            return bool(d and d.get("superseded"))

    def submit_candidate(
        self,
        *,
        task_id: str,
        thread_id: str,
        run_id: str,
        claimed_status: str,
        progress_path: str | None = None,
        artifacts: list[str] | None = None,
        revision: str | None = None,
    ) -> dict[str, Any]:
        if claimed_status not in VALID_CANDIDATE_STATUSES:
            return {"ok": False, "outcome": "rejected", "error": "invalid_claimed_status"}

        return self.verify_and_relay(
            task_id=task_id,
            thread_id=thread_id,
            run_id=run_id,
            source="lane_skill",
            claimed_status=claimed_status,
            progress_override=progress_path,
            declared_artifacts=artifacts or [],
            revision_override=revision,
        )

    def _follow_successor(self, dispatch: dict, latest: str) -> dict | None:
        """Move an open dispatch forward only within its canonical T3 run namespace."""
        old = dispatch["runId"]
        thread = dispatch["threadId"]
        task = dispatch["taskId"]
        before = run_ordinal(thread, old)
        if not before or run_ordinal(thread, latest) <= before:
            return None
        with self.ledger.locked():
            data = self.ledger.load()
            runs = data["dispatches"]
            if (data["latestTaskRun"].get(task) != old or runs.get(old) != dispatch
                    or latest in runs):
                return None
            # Never absorb another explicit assignment or lose a terminal delivery.
            for rid in runs:
                if run_ordinal(thread, rid) > before:
                    return None
            if any(ev["dispatchSnapshot"]["runId"] == old and
                   (ev.get("evidenceDowngrade") or
                    ev["dedupTuple"]["terminalStatus"] in TERMINAL_STATUS_TO_CATEGORY)
                   for ev in data["events"].values()):
                return None
            now = utc_now_iso()
            runs[old].update(superseded=True, supersededBy=latest, supersededAt=now)
            successor = dict(dispatch, runId=latest, continuedFrom=old, followedAt=now)
            runs[latest] = successor
            data["latestTaskRun"][task] = latest
            self.ledger.save(data)
            return successor

    def verify_and_relay(
        self,
        *,
        task_id: str,
        thread_id: str,
        run_id: str,
        source: str = "dispatch_watcher",
        claimed_status: str | None = None,
        progress_override: str | None = None,
        declared_artifacts: list[str] | None = None,
        revision_override: str | None = None,
    ) -> dict[str, Any]:
        with self.ledger.locked():
            data = self.ledger.load()
            dispatch = data["dispatches"].get(run_id)
            if not dispatch:
                return {"ok": False, "outcome": "rejected", "error": "unregistered_dispatch"}
            if dispatch.get("taskId") != task_id:
                return {"ok": False, "outcome": "rejected", "error": "task_id_mismatch"}
            if dispatch.get("threadId") != thread_id:
                return {"ok": False, "outcome": "rejected", "error": "thread_id_mismatch"}
            if dispatch.get("superseded") or data["latestTaskRun"].get(task_id) != run_id:
                return {
                    "ok": False,
                    "outcome": "rejected",
                    "error": "superseded_run",
                    "supersededBy": dispatch.get("supersededBy"),
                }
            if revision_override and revision_override != dispatch.get("revision"):
                return {"ok": False, "outcome": "rejected", "error": "revision_mismatch"}

            if source == "lane_skill":
                data["candidates"][run_id] = {
                    "taskId": task_id,
                    "threadId": thread_id,
                    "runId": run_id,
                    "claimedStatus": claimed_status,
                    "progressPath": progress_override,
                    "artifacts": list(declared_artifacts or []),
                    "submittedAt": utc_now_iso(),
                }
                self.ledger.save(data)
            prev_candidate = data["candidates"].get(run_id)

        try:
            raw_t3 = self.t3_show_runner(thread_id)
        except Exception as exc:
            return {"ok": False, "outcome": "t3_query_failed", "error": type(exc).__name__}

        t3_info = _extract_t3_fields(raw_t3)
        nested = raw_t3.get("latestRun")
        if isinstance(nested, dict):
            if nested.get("runId") and nested["runId"] != t3_info["latestRunId"]:
                return {"ok": False, "outcome": "t3_query_failed", "error": "conflicting_t3_identity"}
            if nested.get("status") and str(nested["status"]).strip().lower() != t3_info["status"]:
                return {"ok": False, "outcome": "t3_query_failed", "error": "conflicting_t3_status"}
        if not t3_info["threadId"] or not t3_info["latestRunId"]:
            return {"ok": False, "outcome": "t3_query_failed", "error": "missing_t3_identity"}
        if t3_info["threadId"] != thread_id:
            return {"ok": False, "outcome": "rejected", "error": "t3_thread_id_mismatch"}
        assigned_provider = dispatch.get("assignedProvider") or ""
        assigned_model = dispatch.get("assignedModel") or ""
        if assigned_provider and t3_info["providerInstanceId"] and t3_info["providerInstanceId"] != assigned_provider:
            return {
                "ok": False,
                "outcome": "rejected",
                "error": "assigned_provider_mismatch",
                "expectedProvider": assigned_provider,
                "actualProvider": t3_info["providerInstanceId"],
            }
        if assigned_model and t3_info["model"] and t3_info["model"] != assigned_model:
            return {
                "ok": False,
                "outcome": "rejected",
                "error": "assigned_model_mismatch",
                "expectedModel": assigned_model,
                "actualModel": t3_info["model"],
            }

        t3_status = t3_info["status"]
        latest = t3_info["latestRunId"]
        if latest and latest != run_id:
            successor = None
            if (source in ("dispatch_watcher", "reconcile")
                    and t3_info["threadId"] == thread_id
                    and (not assigned_provider or t3_info["providerInstanceId"] == assigned_provider)
                    and (not assigned_model or t3_info["model"] == assigned_model)
                    and (t3_status in NON_TERMINAL_STATUSES or t3_status in TERMINAL_STATUS_TO_CATEGORY)):
                with self.ledger.locked(purpose="dispatch"):
                    successor = self._follow_successor(dispatch, latest)
            if not successor:
                return {"ok": False, "outcome": "rejected", "error": "run_id_not_latest",
                        "latestRunId": latest}
            dispatch = successor
            run_id = latest
            prev_candidate = None

        if t3_status in NON_TERMINAL_STATUSES or not t3_status:
            return {
                "ok": True,
                "outcome": "deferred_still_running",
                "t3Status": t3_status or "unknown",
                "taskId": task_id,
                "runId": run_id,
            }

        if t3_status not in TERMINAL_STATUS_TO_CATEGORY:
            return {"ok": False, "outcome": "rejected", "error": f"unrecognized_t3_status:{t3_status}"}

        merged_artifacts = list(declared_artifacts or [])
        merged_progress = progress_override
        if prev_candidate:
            if not merged_artifacts and isinstance(prev_candidate.get("artifacts"), list):
                merged_artifacts = list(prev_candidate["artifacts"])
            if not merged_progress and prev_candidate.get("progressPath"):
                merged_progress = prev_candidate["progressPath"]

        try:
            artifact_info = _verify_artifacts(
                dispatch,
                completed_at=t3_info.get("completedAt"),
                progress_override=merged_progress,
                declared_artifacts=merged_artifacts,
                expected_artifacts=list(dispatch.get("expectedArtifacts") or []),
            )
        except (OSError, RuntimeError, ValueError):
            # A vanished file or symlink loop must not abort the rest of the sweep.
            artifact_info = {"evidenceOk": False, "error": "evidence_unreadable"}

        category = TERMINAL_STATUS_TO_CATEGORY[t3_status]
        terminal_status = t3_status
        evidence_downgrade = False
        if t3_status == "completed" and not artifact_info["evidenceOk"]:
            terminal_status = "completed_missing_evidence"
            category = "証拠未確認"
            evidence_downgrade = True

        lane_claim_mismatch = bool(
            claimed_status
            and (
                (claimed_status == "completed" and category != "完了")
                or (claimed_status == "failed" and category == "完了")
            )
        )

        revision = dispatch["revision"]
        dedup_key = make_dedup_key(task_id, run_id, terminal_status, revision)
        now_epoch = self.clock()
        should_deliver = False
        event_ref_id = ""

        with self.ledger.locked():
            data = self.ledger.load()
            if data["dispatches"].get(run_id, {}).get("superseded"):
                return {"ok": False, "outcome": "rejected", "error": "superseded_run"}

            # A later file deletion must not generate a second, weaker verdict.
            final_key = make_dedup_key(task_id, run_id, "completed", revision)
            if evidence_downgrade and final_key in data["events"]:
                dedup_key, category = final_key, "完了"
            existing = data["events"].get(dedup_key)
            if existing:
                event_ref_id = existing["eventRefId"]
                dstate = existing["delivery"]["state"]
                if dstate == "sent_acked":
                    return {
                        "ok": True,
                        "outcome": "duplicate_suppressed",
                        "eventRefId": event_ref_id,
                        "dedupKey": dedup_key,
                        "category": existing["category"],
                        "deliveryState": dstate,
                    }
                if dstate == "send_unknown":
                    return {
                        "ok": True,
                        "outcome": "send_unknown_requires_history_check",
                        "eventRefId": event_ref_id,
                        "dedupKey": dedup_key,
                        "category": existing["category"],
                        "deliveryState": dstate,
                    }
                if dstate in ("rejected_permanent", "blocked_no_session_id", "invalid_origin_session_id"):
                    out = {
                        "ok": False,
                        "outcome": dstate,
                        "eventRefId": event_ref_id,
                        "dedupKey": dedup_key,
                        "category": existing["category"],
                        "deliveryState": dstate,
                        "sessionId": existing["delivery"].get("sessionId"),
                        "routing": existing["delivery"].get("routing"),
                        "error": existing["delivery"].get("lastError"),
                    }
                    if existing["delivery"].get("lastHttpStatus") is not None:
                        out["httpStatus"] = existing["delivery"]["lastHttpStatus"]
                    return out
                if dstate == "pending_watchdog_recovery" or existing["delivery"]["attempts"] >= existing["delivery"]["maxAttempts"]:
                    return {
                        "ok": True,
                        "outcome": "retry_exhausted_pending_watchdog",
                        "eventRefId": event_ref_id,
                        "dedupKey": dedup_key,
                        "category": existing["category"],
                        "deliveryState": existing["delivery"]["state"],
                    }
                next_retry = existing["delivery"].get("nextRetryAt")
                if next_retry is not None and now_epoch < float(next_retry):
                    return {
                        "ok": True,
                        "outcome": "retry_backoff_active",
                        "eventRefId": event_ref_id,
                        "dedupKey": dedup_key,
                        "nextRetryAt": next_retry,
                        "deliveryState": dstate,
                    }
                should_deliver = True
            else:
                event_ref_id = make_event_ref_id(dedup_key, now_epoch)
                event_rec = {
                    "eventRefId": event_ref_id,
                    "dedupKey": dedup_key,
                    "dedupTuple": {
                        "taskId": task_id,
                        "runId": run_id,
                        "terminalStatus": terminal_status,
                        "revision": revision,
                    },
                    "category": category,
                    "evidenceDowngrade": evidence_downgrade,
                    "laneClaimMismatch": lane_claim_mismatch,
                    "claimedStatus": claimed_status,
                    "candidateSource": source,
                    "createdAt": utc_now_iso(),
                    "t3Verification": {**t3_info, "verifiedAt": utc_now_iso()},
                    "artifactVerification": artifact_info,
                    "dispatchSnapshot": {
                        "taskId": dispatch["taskId"],
                        "threadId": dispatch["threadId"],
                        "runId": dispatch["runId"],
                        "continuedFrom": dispatch.get("continuedFrom"),
                        "assignedProvider": dispatch["assignedProvider"],
                        "assignedModel": dispatch["assignedModel"],
                        "originChannel": dispatch["originChannel"],
                        "originSessionId": dispatch.get("originSessionId") or None,
                        "workDir": dispatch["workDir"],
                        "progressPath": dispatch["progressPath"],
                        "expectedArtifacts": list(dispatch.get("expectedArtifacts") or []),
                        "revision": dispatch["revision"],
                        "dispatchedAt": dispatch["dispatchedAt"],
                    },
                    "delivery": {
                        "state": "pending_send",
                        "attempts": 0,
                        "maxAttempts": self.max_retry_attempts,
                        "nextRetryAt": None,
                        "lastError": None,
                        "lastHttpStatus": None,
                        "sentAt": None,
                        "sessionId": None,
                        "routing": None,
                        "museMessageId": None,
                    },
                    "inspection": {
                        "inspected": False,
                        "inspectedAt": None,
                        "inspectorNote": None,
                    },
                }
                if terminal_status == "completed":
                    prior = data["events"].get(make_dedup_key(task_id, run_id, "completed_missing_evidence", revision))
                    if prior and prior["delivery"]["state"] in ("pending_send", "retry_waiting"):
                        prior["delivery"].update(state="superseded_evidence", nextRetryAt=None)
                data["events"][dedup_key] = event_rec
                data["eventByRef"][event_ref_id] = dedup_key
                self.ledger.save(data)
                should_deliver = True

        if not should_deliver:
            return {"ok": False, "outcome": "internal_noop", "eventRefId": event_ref_id}

        return {**self._attempt_deliver(dedup_key, event_ref_id, category), "runId": run_id}

    def _attempt_deliver(self, dedup_key: str, event_ref_id: str, category: str) -> dict[str, Any]:
        # Serialize the check/RPC/ACK cycle without holding the ledger during I/O.
        with self.ledger.locked(purpose="delivery"):
            with self.ledger.locked():
                data = self.ledger.load()
                ev = data["events"][dedup_key]
                delivery = ev["delivery"]
                snap = ev["dispatchSnapshot"]
                if (data["latestTaskRun"].get(snap["taskId"]) != snap["runId"]
                        or data["dispatches"][snap["runId"]].get("superseded")):
                    return {"ok": False, "outcome": "rejected", "error": "superseded_run"}
                if (delivery["state"] not in ("pending_send", "retry_waiting")
                        or delivery["attempts"] >= delivery["maxAttempts"]
                        or (delivery.get("nextRetryAt") or 0) > self.clock()):
                    return {"ok": True, "outcome": "duplicate_suppressed", "eventRefId": event_ref_id,
                            "deliveryState": delivery["state"]}
            return self._send_and_record(dedup_key, event_ref_id, category)

    def _send_and_record(self, dedup_key: str, event_ref_id: str, category: str) -> dict[str, Any]:
        rpc_res = self.socket_rpc(
            self.notify_socket_path,
            {
                "op": "send_verified_event",
                "eventRefId": event_ref_id,
                "category": category,
                "dedupKey": dedup_key,
            },
            20.0,
        )

        now_epoch = self.clock()
        now_iso = utc_now_iso()

        with self.ledger.locked():
            data = self.ledger.load()
            ev = data["events"].get(dedup_key)
            if not ev:
                return {"ok": False, "outcome": "missing_event", "eventRefId": event_ref_id}

            delivery = ev["delivery"]
            if delivery["state"] == "superseded_evidence":
                return {"ok": True, "outcome": "superseded_evidence", "eventRefId": event_ref_id}
            # No Muse request was made during a local outage. Preserve the send budget.
            if rpc_res.get("deliveryState") in ("socket_unavailable", "not_connected", "queue_full"):
                delivery["deferrals"] = delivery.get("deferrals", 0) + 1
            else:
                delivery["attempts"] += 1

            if rpc_res.get("ok") and rpc_res.get("deliveryState") == "sent_acked":
                delivery["state"] = "sent_acked"
                delivery["sentAt"] = now_iso
                delivery["sessionId"] = rpc_res.get("sessionId")
                delivery["routing"] = rpc_res.get("routing")
                delivery["museMessageId"] = rpc_res.get("messageId")
                delivery["lastError"] = None
                delivery["lastHttpStatus"] = (
                    rpc_res.get("httpStatus") if isinstance(rpc_res.get("httpStatus"), int) else 200
                )
                delivery["nextRetryAt"] = None
                self.ledger.save(data)
                out = {
                    "ok": True,
                    "outcome": "sent_acked",
                    "eventRefId": event_ref_id,
                    "dedupKey": dedup_key,
                    "category": category,
                    "sessionId": delivery["sessionId"],
                    "routing": delivery.get("routing"),
                    "messageId": delivery["museMessageId"],
                    "template": rpc_res.get("template"),
                    "attempts": delivery["attempts"],
                }
                if delivery["lastHttpStatus"] is not None:
                    out["httpStatus"] = delivery["lastHttpStatus"]
                return out

            dstate = str(rpc_res.get("deliveryState") or "send_unknown")
            http_status = rpc_res.get("httpStatus") if isinstance(rpc_res.get("httpStatus"), int) else None
            delivery["lastError"] = str(rpc_res.get("error") or dstate)
            delivery["lastHttpStatus"] = http_status
            if rpc_res.get("sessionId"):
                delivery["sessionId"] = rpc_res.get("sessionId")
            if rpc_res.get("routing"):
                delivery["routing"] = rpc_res.get("routing")

            is_permanent_4xx = (
                dstate == "rejected_by_muse"
                and http_status is not None
                and 400 <= http_status < 500
                and http_status not in (408, 429)
            )

            if dstate == "send_unknown":
                delivery["state"] = "send_unknown"
                delivery["nextRetryAt"] = None
            elif dstate == "blocked_no_session_id":
                delivery["state"] = "blocked_no_session_id"
                delivery["nextRetryAt"] = None
            elif dstate == "invalid_origin_session_id":
                delivery["state"] = "invalid_origin_session_id"
                delivery["nextRetryAt"] = None
            elif is_permanent_4xx or dstate == "unverified_ledger_event":
                delivery["state"] = "rejected_permanent"
                delivery["nextRetryAt"] = None
            elif delivery["attempts"] >= delivery["maxAttempts"]:
                delivery["state"] = "pending_watchdog_recovery"
                delivery["nextRetryAt"] = None
            else:
                backoff = self.retry_base_sec * (2 ** max(0, delivery["attempts"] - 1))
                if dstate in ("socket_unavailable", "not_connected", "queue_full"):
                    backoff = min(60, self.retry_base_sec * 2 ** min(4, delivery["deferrals"] - 1))
                delivery["state"] = "retry_waiting"
                delivery["nextRetryAt"] = now_epoch + backoff

            self.ledger.save(data)
            out = {
                "ok": False,
                "outcome": delivery["state"],
                "eventRefId": event_ref_id,
                "dedupKey": dedup_key,
                "category": category,
                "sessionId": delivery.get("sessionId"),
                "routing": delivery.get("routing"),
                "attempts": delivery["attempts"],
                "maxAttempts": delivery["maxAttempts"],
                "nextRetryAt": delivery["nextRetryAt"],
                "error": delivery["lastError"],
            }
            if http_status is not None:
                out["httpStatus"] = http_status
            return out

    def show_event(self, event_ref_id: str) -> dict[str, Any]:
        with self.ledger.locked():
            data = self.ledger.load()
            dk = data["eventByRef"].get(event_ref_id)
            if not dk or dk not in data["events"]:
                return {"ok": False, "error": "event_not_found", "eventRefId": event_ref_id}
            ev = data["events"][dk]
            run_id = ev["dispatchSnapshot"]["runId"]
            latest_run = data["latestTaskRun"].get(ev["dispatchSnapshot"]["taskId"])
            is_current = (latest_run == run_id) and not data["dispatches"].get(run_id, {}).get("superseded", False)
            return {"ok": True, "isCurrentRevision": is_current, "event": ev}

    def list_pending(self) -> dict[str, Any]:
        with self.ledger.locked():
            data = self.ledger.load()
            unsent = []
            uninspected = []
            for ev in data["events"].values():
                if ev["delivery"]["state"] == "superseded_evidence":
                    continue
                if ev["delivery"]["state"] != "sent_acked":
                    unsent.append(ev)
                if not ev["inspection"]["inspected"]:
                    uninspected.append(ev)
            return {"ok": True, "unsentCount": len(unsent), "uninspectedCount": len(uninspected), "unsent": unsent, "uninspected": uninspected}

    def mark_inspected(self, event_ref_id: str, note: str = "") -> dict[str, Any]:
        with self.ledger.locked():
            data = self.ledger.load()
            dk = data["eventByRef"].get(event_ref_id)
            if not dk or dk not in data["events"]:
                return {"ok": False, "error": "event_not_found"}
            ev = data["events"][dk]
            ev["inspection"]["inspected"] = True
            ev["inspection"]["inspectedAt"] = utc_now_iso()
            ev["inspection"]["inspectorNote"] = note[:500]
            self.ledger.save(data)
            return {"ok": True, "eventRefId": event_ref_id, "inspection": ev["inspection"]}

    def confirm_undelivered(self, event_ref_id: str) -> dict[str, Any]:
        with self.ledger.locked():
            data = self.ledger.load()
            dk = data["eventByRef"].get(event_ref_id)
            if not dk or dk not in data["events"]:
                return {"ok": False, "error": "event_not_found"}
            ev = data["events"][dk]
            if ev["dispatchSnapshot"].get("threadId") == "mcp:step4-live-verify":
                return {"ok": False, "error": "probe_not_retryable"}
            if ev["delivery"]["state"] not in ("send_unknown", "pending_watchdog_recovery"):
                return {"ok": False, "error": f"event_state_is_{ev['delivery']['state']}"}
            if data["dispatches"][ev["dispatchSnapshot"]["runId"]].get("superseded"):
                return {"ok": False, "error": "superseded_run"}
            delivery = ev["delivery"]
            delivery["lastRecovery"] = {
                "confirmedAt": utc_now_iso(), "previousState": delivery["state"],
                "previousError": delivery.get("lastError"), "attempts": delivery["attempts"],
            }
            ev["delivery"]["state"] = "retry_waiting"
            ev["delivery"]["nextRetryAt"] = self.clock()
            if ev["delivery"]["attempts"] >= ev["delivery"]["maxAttempts"]:
                ev["delivery"]["maxAttempts"] = ev["delivery"]["attempts"] + 1
            self.ledger.save(data)
            return {"ok": True, "eventRefId": event_ref_id, "delivery": ev["delivery"]}

    def _check_service(self) -> dict:
        # Serialize concurrent watchdogs across the probe and repair, independently
        # of the delivery lock. A second sweep sees the now healthy service.
        with self.ledger.locked(watchdog=True):
            report = ensure_service(self.notify_socket_path, self.socket_rpc)
            if report["state"] == "recovered":
                report.update(recoveredAt=utc_now_iso(), notice="pending", recoveryId=os.urandom(12).hex())
            with self.ledger.locked():
                data = self.ledger.load()
                history = data.get("serviceRecoveries", [])
                if report["state"] != "healthy":
                    history = data["serviceRecoveries"] = (history + [report])[-100:]
                    self.ledger.save(data)
                pending = [r["recoveryId"] for r in history if r.get("notice") == "pending"]
            if report["state"] != "failed":
                for ref in pending:
                    try:
                        reply = self.socket_rpc(self.notify_socket_path,
                                                {"op": "send_recovery", "recoveryId": ref}, 25.0)
                    except (OSError, ValueError):
                        break
                    if not isinstance(reply, dict):
                        break
                    if ref == report.get("recoveryId"):
                        report["notice"] = reply.get("deliveryState", "pending")
                    if reply.get("deliveryState") == "pending":
                        break
            return report

    def reconcile_once(self, *, dry_run: bool = False, check_service: bool = False) -> dict[str, Any]:
        health = {}
        if check_service and not dry_run:
            report = self._check_service()
            health["serviceHealth"] = report
            if report["state"] == "failed":
                return {"ok": False, "dryRun": False, **health,
                        "checkedDispatches": [], "retriedEvents": []}

        checked_dispatches = []
        retried_events = []

        with self.ledger.locked():
            data = self.ledger.load()
            final_runs = {
                ev["dispatchSnapshot"]["runId"]
                for ev in data["events"].values()
                if not ev.get("evidenceDowngrade", False)
                and ev.get("dedupTuple", {}).get("terminalStatus") in TERMINAL_STATUS_TO_CATEGORY
            }
            # T3 show only exposes the latest run. Once a newer assignment is
            # registered, older ordinals cannot be followed or verified via show.
            # Keep their event history and eligible delivery retries independent.
            highest = {}
            ordinals = {}
            for rid, record in data["dispatches"].items():
                thread = record["threadId"]
                ordinals[rid] = run_ordinal(thread, rid)
                highest[thread] = max(highest.get(thread, 0), ordinals[rid])
            active_dispatches = [
                d
                for d in data["dispatches"].values()
                if not d.get("superseded") and d.get("runId") not in final_runs
                and d.get("threadId") != "mcp:step4-live-verify"
                and ordinals[d["runId"]] in (0, highest[d["threadId"]])
            ]
            retryable = [
                ev
                for ev in data["events"].values()
                if not data["dispatches"].get(ev["dispatchSnapshot"]["runId"], {}).get("superseded")
                and ev["dispatchSnapshot"].get("threadId") != "mcp:step4-live-verify"
                and not ev.get("evidenceDowngrade")
                and ev["delivery"]["state"] in ("pending_send", "retry_waiting")
                and ev["delivery"]["attempts"] < ev["delivery"]["maxAttempts"]
                and ev.get("dedupTuple", {}).get("terminalStatus") in TERMINAL_STATUS_TO_CATEGORY
                and (ev["delivery"].get("nextRetryAt") is None or self.clock() >= float(ev["delivery"]["nextRetryAt"]))
            ]

        if dry_run:
            return {
                "ok": True,
                "dryRun": True,
                "activeDispatchesCount": len(active_dispatches),
                "retryableEventsCount": len(retryable),
                "checkedDispatches": [
                    {"taskId": d["taskId"], "runId": d["runId"], "threadId": d["threadId"]}
                    for d in active_dispatches
                ],
                "retriedEvents": [
                    {"eventRefId": ev["eventRefId"], "state": ev["delivery"]["state"], "attempts": ev["delivery"]["attempts"]}
                    for ev in retryable
                ],
            }

        for ev in retryable:
            res = self._attempt_deliver(ev["dedupKey"], ev["eventRefId"], ev["category"])
            retried_events.append(res)

        for d in active_dispatches:
            res = self.verify_and_relay(
                task_id=d["taskId"],
                thread_id=d["threadId"],
                run_id=d["runId"],
                source="reconcile",
            )
            checked_dispatches.append({
                "taskId": d["taskId"],
                "runId": res.get("runId", d["runId"]),
                **{k: res[k] for k in ("latestRunId", "eventRefId") if k in res},
                **({"error": res["error"]} if res.get("outcome") == "rejected" else {}),
                "outcome": res.get("outcome"),
                "ok": res.get("ok"),
            })

        return {
            "ok": True,
            "dryRun": False,
            **health,
            "checkedDispatches": checked_dispatches,
            "retriedEvents": retried_events,
        }

    def status(self) -> dict[str, Any]:
        sock_status = self.socket_rpc(self.notify_socket_path, {"op": "relay_status"}, 3.0)
        with self.ledger.locked():
            data = self.ledger.load()
            counts: dict[str, int] = {}
            for ev in data["events"].values():
                st = ev["delivery"]["state"]
                counts[st] = counts.get(st, 0) + 1
            summary = {
                "ledgerPath": str(self.ledger.path),
                "dispatchesTotal": len(data["dispatches"]),
                "eventsTotal": len(data["events"]),
                "deliveryCounts": counts,
            }
        return {"ok": True, "ledger": summary, "socket": sock_status}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="muse-notify-relay CLI for verified lane notifications")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_reg = sub.add_parser("register-dispatch", help="Register a task dispatch record")
    p_reg.add_argument("--task-id", required=True)
    p_reg.add_argument("--thread-id", required=True)
    p_reg.add_argument("--run-id", required=True)
    p_reg.add_argument("--provider", default="")
    p_reg.add_argument("--model", default="")
    p_reg.add_argument("--origin", default="main")
    p_reg.add_argument(
        "--origin-session-id",
        default="",
        help="Required requester UUID, distinct from the fixed fallback",
    )
    p_reg.add_argument("--work-dir", default="")
    p_reg.add_argument("--progress", default="")
    p_reg.add_argument("--artifact", action="append", default=[], help="Expected output artifact path (repeatable)")
    p_reg.add_argument("--revision", default="r1")

    p_sub = sub.add_parser("submit-candidate", help="Submit a lane completion/stop/failure candidate")
    p_sub.add_argument("--task-id", required=True)
    p_sub.add_argument("--thread-id", required=True)
    p_sub.add_argument("--run-id", required=True)
    p_sub.add_argument("--status", required=True, choices=["completed", "stopped", "failed"])
    p_sub.add_argument("--progress", default=None)
    p_sub.add_argument("--artifact", action="append", default=[])
    p_sub.add_argument("--revision", default=None)

    p_ver = sub.add_parser("verify-run", help="Independently verify a T3 run and relay if terminal")
    p_ver.add_argument("--task-id", required=True)
    p_ver.add_argument("--thread-id", required=True)
    p_ver.add_argument("--run-id", required=True)
    p_ver.add_argument("--source", default="dispatch_watcher")

    p_show = sub.add_parser("show", help="Trusted read-only lookup of a verified event by eventRefId")
    p_show.add_argument("event_ref_id")

    sub.add_parser("list-pending", help="List unsent or uninspected verified events")
    p_rec = sub.add_parser("reconcile", help="One-shot sweep for watchdog / periodic recovery")
    p_rec.add_argument("--ensure-service", action="store_true", help="Check and recover the GUI LaunchAgent before delivery")
    p_rec.add_argument("--dry-run", action="store_true", help="Inspect pending dispatches/events without mutating state")
    sub.add_parser("status", help="Show relay ledger and socket status")

    p_ins = sub.add_parser("mark-inspected", help="Mark an event as inspected by the receiving assistant")
    p_ins.add_argument("event_ref_id")
    p_ins.add_argument("--note", default="")

    p_conf = sub.add_parser("confirm-undelivered", help="Confirm a send_unknown or exhausted event did not arrive before retrying")
    p_conf.add_argument("event_ref_id")

    args = ap.parse_args(argv)
    ctrl = NotifyRelayController()

    if args.cmd == "register-dispatch":
        error = origin_error(args.origin_session_id.strip(), ctrl.fallback_session)
        if error:
            print(json.dumps({"ok": False, "error": error}))
            return 1
        res = ctrl.register_dispatch(
            task_id=args.task_id,
            thread_id=args.thread_id,
            run_id=args.run_id,
            assigned_provider=args.provider,
            assigned_model=args.model,
            origin_channel=args.origin,
            origin_session_id=args.origin_session_id,
            work_dir=args.work_dir,
            progress_path=args.progress,
            expected_artifacts=args.artifact,
            revision=args.revision,
        )
    elif args.cmd == "submit-candidate":
        res = ctrl.submit_candidate(
            task_id=args.task_id,
            thread_id=args.thread_id,
            run_id=args.run_id,
            claimed_status=args.status,
            progress_path=args.progress,
            artifacts=args.artifact,
            revision=args.revision,
        )
    elif args.cmd == "verify-run":
        res = ctrl.verify_and_relay(
            task_id=args.task_id,
            thread_id=args.thread_id,
            run_id=args.run_id,
            source=args.source,
        )
    elif args.cmd == "show":
        res = ctrl.show_event(args.event_ref_id)
    elif args.cmd == "list-pending":
        res = ctrl.list_pending()
    elif args.cmd == "reconcile":
        res = ctrl.reconcile_once(dry_run=args.dry_run, check_service=args.ensure_service)
    elif args.cmd == "mark-inspected":
        res = ctrl.mark_inspected(args.event_ref_id, args.note)
    elif args.cmd == "confirm-undelivered":
        res = ctrl.confirm_undelivered(args.event_ref_id)
    elif args.cmd == "status":
        res = ctrl.status()
    else:
        res = {"ok": False, "error": "unknown_cmd"}

    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
