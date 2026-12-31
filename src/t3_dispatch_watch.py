#!/usr/bin/env python3
"""Public-CLI T3 dispatch wrapper and detached per-run terminal watcher.

Uses ONLY public `t3 thread start|send|show --json` commands (no internal WS or SQLite).
- Launches the T3 run, immediately records the dispatch in the relay ledger (with run_id,
  --origin, --progress, and repeatable --artifact), spawns a single bounded per-run watcher
  that exits as soon as that run reaches a terminal status (or is superseded), and returns
  immediately to the caller with `{taskId, threadId, runId, originChannel, watcherPid, ...}`.
- Periodic recovery for long runs (>4h) or crashed watchers is handled by the periodic
  `t3-lane-relay reconcile` LaunchAgent (`local.muse-notify-relay.reconcile`).
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
import secrets
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

SRC_DIR = Path(__file__).resolve().parent
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from dispatch_gate import preflight
from notify_relay import (  # noqa: E402
    NotifyRelayController,
    _ID_RE,
    default_t3_show_runner,
    origin_error,
    resolve_relay_config,
    resolve_t3_bin,
)


def _auto_task_id() -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"task-{stamp}-{secrets.token_hex(3)}"


def _resolve_prompt(prompt: str | None, prompt_file: str | None) -> str:
    if prompt_file:
        text = Path(prompt_file).expanduser().read_text(encoding="utf-8")
    elif prompt == "-":
        text = sys.stdin.read()
    else:
        text = prompt or ""
    if not text.strip():
        raise ValueError("prompt must not be empty (pass --prompt or --prompt-file)")
    return text


def _run_t3_dispatch(cmd: list[str]) -> dict[str, Any]:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"t3 dispatch failed: exit {proc.returncode}")
    parsed = json.loads(proc.stdout)
    if not isinstance(parsed, dict):
        raise ValueError("unexpected non-object output from t3 dispatch")
    if isinstance(parsed.get("thread"), dict):
        merged = dict(parsed["thread"])
        for k, v in parsed.items():
            if k != "thread" and v is not None:
                merged.setdefault(k, v)
        return merged
    return parsed


def spawn_detached_watcher(
    *,
    task_id: str,
    thread_id: str,
    run_id: str,
    max_sec: int,
) -> int:
    cfg = resolve_relay_config()
    log_dir = cfg["logsDir"]
    log_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    log_path = log_dir / "relay-watch.log"
    py = sys.executable
    script = str(Path(__file__).resolve())
    cmd = [
        py,
        script,
        "watch",
        "--task-id",
        task_id,
        "--thread-id",
        thread_id,
        "--run-id",
        run_id,
        "--max-sec",
        str(max_sec),
    ]
    clean_env = {k: v for k, v in os.environ.items() if k not in ("MUSEGADGET_SDK_TOKEN", "MUSE_RELAY_SDK_TOKEN")}
    with log_path.open("a", encoding="utf-8") as log_f:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log_f,
            stderr=log_f,
            start_new_session=True,
            close_fds=True,
            env=clean_env,
        )
    return proc.pid


def watch_single_run(
    *,
    task_id: str,
    thread_id: str,
    run_id: str,
    max_sec: int,
    ctrl: NotifyRelayController | None = None,
    sleep_fn=time.sleep,
    clock_fn=time.monotonic,
) -> dict[str, Any]:
    ctrl = ctrl or NotifyRelayController()
    deadline = clock_fn() + max(1, max_sec)
    intervals = [3.0, 5.0, 10.0, 15.0]
    step = 0
    consecutive_errors = 0

    while clock_fn() < deadline:
        if ctrl.is_run_superseded(run_id):
            return {"ok": True, "outcome": "watcher_exited_superseded", "taskId": task_id, "runId": run_id}

        res = ctrl.verify_and_relay(
            task_id=task_id,
            thread_id=thread_id,
            run_id=run_id,
            source="dispatch_watcher",
        )
        run_id = res.get("runId", run_id)
        outcome = res.get("outcome")

        if outcome == "deferred_still_running":
            consecutive_errors = 0
            wait_s = intervals[min(step, len(intervals) - 1)]
            step += 1
            remaining = deadline - clock_fn()
            if remaining <= 0:
                break
            sleep_fn(min(wait_s, remaining))
            continue

        if outcome in ("retry_waiting", "retry_backoff_active"):
            next_at = res.get("nextRetryAt")
            delay = max(1.0, float(next_at) - time.time()) if next_at else 5.0
            remaining = deadline - clock_fn()
            if remaining <= 0:
                break
            sleep_fn(min(delay, remaining, 30.0))
            continue

        if outcome == "t3_query_failed":
            consecutive_errors += 1
            if consecutive_errors >= 5:
                return {
                    "ok": False,
                    "outcome": "watcher_aborted_t3_errors",
                    "error": res.get("error"),
                    "taskId": task_id,
                    "runId": run_id,
                }
            sleep_fn(min(10.0, max(1.0, deadline - clock_fn())))
            continue

        return res

    return {
        "ok": False,
        "outcome": "watcher_timeout_hand_off_to_watchdog",
        "taskId": task_id,
        "runId": run_id,
    }


def main(argv: list[str] | None = None) -> int:
    cfg = resolve_relay_config()
    ap = argparse.ArgumentParser(description="T3 public-CLI dispatch wrapper & per-run terminal watcher")
    sub = ap.add_subparsers(dest="cmd", required=True)

    for action in ("start", "send"):
        p = sub.add_parser(action, help=f"Dispatch a T3 run via `t3 thread {action}` and track to terminal status")
        p.add_argument("--task-id", default="", help="Task ID (auto-generated if omitted)")
        if action == "start":
            p.add_argument("--project", required=True, help="Project / workspace directory")
            p.add_argument("--title", default="", help="Optional thread title passed to `t3 thread start`")
            p.add_argument("--option", action="append", default=[], help="Model option id=value (repeatable; passed to `t3 thread start`)")
            p.add_argument("--worktree", default="", help="Optional git ref for `--worktree` in `t3 thread start`")
            p.add_argument("--branch", default="", help="Optional branch name for `--branch` in `t3 thread start`")
        else:
            p.add_argument("--thread-id", required=True, help="Existing T3 threadId (e.g. mcp:...)")
            p.add_argument("--work-dir", default="", help="Working directory for PROGRESS.md/artifact check")
        p.add_argument("--advice-json", default="{}", help="Local classification and brief metadata (never sent to T3)")
        p.add_argument("--prompt", default="", help="Prompt text to send to the lane (or '-' to read stdin)")
        p.add_argument("--prompt-file", default="", help="Read prompt text from UTF-8 file")
        p.add_argument("--provider", default="", help="Expected providerInstanceId (e.g. claudeAgent, codex, antigravity)")
        p.add_argument("--model", default="", help="Expected model identifier")
        p.add_argument("--origin", default="main", help="Original requester channel/chat reference")
        origin = p.add_mutually_exclusive_group()
        origin.add_argument("--origin-from-run-id", help="Inherit the requester UUID from this exact registered run")
        origin.add_argument(
            "--origin-session-id",
            default="",
            help="Origin side-chat session UUID for direct completion delivery",
        )
        p.add_argument("--progress", default="", help="Expected PROGRESS.md path (defaults to <work-dir>/PROGRESS.md)")
        p.add_argument("--artifact", action="append", default=[], help="Expected output artifact path (repeatable)")
        p.add_argument("--revision", default="r1", help="Dispatch revision identifier")
        p.add_argument("--max-sec", type=int, default=cfg["watchMaxSec"])
        p.add_argument("--no-watch", action="store_true", help="Register dispatch without spawning detached watcher")

    pw = sub.add_parser("watch", help="Watch a single dispatched run until terminal status, then exit")
    pw.add_argument("--task-id", required=True)
    pw.add_argument("--thread-id", required=True)
    pw.add_argument("--run-id", required=True)
    pw.add_argument("--max-sec", type=int, default=cfg["watchMaxSec"])
    pw.add_argument("--detach", action="store_true", help="Spawn detached watcher in background and print its PID")

    args = ap.parse_args(argv)
    ctrl = NotifyRelayController()

    if args.cmd == "watch":
        if args.detach:
            pid = spawn_detached_watcher(
                task_id=args.task_id,
                thread_id=args.thread_id,
                run_id=args.run_id,
                max_sec=args.max_sec,
            )
            ctrl.set_watcher_pid(args.run_id, pid)
            print(json.dumps({"ok": True, "taskId": args.task_id, "threadId": args.thread_id, "runId": args.run_id, "watcherPid": pid}, ensure_ascii=False))
            return 0
        res = watch_single_run(
            task_id=args.task_id,
            thread_id=args.thread_id,
            run_id=args.run_id,
            max_sec=args.max_sec,
            ctrl=ctrl,
        )
        print(json.dumps(res, ensure_ascii=False))
        return 0 if res.get("ok") else 1

    try:
        prompt_text = _resolve_prompt(args.prompt, args.prompt_file)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1

    origin_session_id = (args.origin_session_id or "").strip()
    if args.origin_from_run_id:
        with ctrl.ledger.locked():
            parent = ctrl.ledger.load()["dispatches"].get(args.origin_from_run_id)
        if (not parent or parent.get("originChannel") == "verify-live"
                or parent.get("threadId") == "mcp:step4-live-verify"
                or parent.get("assignedProvider") == "verify-probe"):
            print(json.dumps({"ok": False, "error": "invalid_origin_run"}))
            return 1
        origin_session_id = parent.get("originSessionId") or ""
    error = origin_error(origin_session_id, ctrl.fallback_session)
    if (args.origin.strip() == "verify-live" or "verify-probe" in (args.provider.strip(), args.model.strip())
            or getattr(args, "thread_id", "") == "mcp:step4-live-verify"):
        error = "invalid_verify_dispatch"
    if error:
        print(json.dumps({"ok": False, "error": error}))
        return 1

    task_id = args.task_id.strip() or _auto_task_id()
    for label, value in (("taskId", task_id), ("revision", args.revision),
                         ("threadId", getattr(args, "thread_id", "start"))):
        if not _ID_RE.fullmatch(value):
            print(json.dumps({"ok": False, "error": f"invalid_{label}"}))
            return 1
    try:
        with ctrl.ledger.locked():
            ctrl.ledger.load()
    except (OSError, ValueError):
        print(json.dumps({"ok": False, "error": "ledger_unavailable"}))
        return 1
    t3 = resolve_t3_bin()
    if args.cmd == "start":
        work_dir = str(Path(args.project).expanduser().resolve())
        cmd = [t3, "thread", "start", work_dir, prompt_text, "--json"]
        if args.title:
            cmd.extend(["--title", args.title])
        if args.provider:
            cmd.extend(["--provider", args.provider])
        if args.model:
            cmd.extend(["--model", args.model])
        for opt in args.option:
            cmd.extend(["--option", opt])
        if args.worktree:
            cmd.extend(["--worktree", args.worktree])
        if args.branch:
            cmd.extend(["--branch", args.branch])
    else:
        work_dir = str(Path(args.work_dir).expanduser().resolve()) if args.work_dir else ""
        # `t3 thread send` does not take --provider/--model; those are kept as expected ledger metadata.
        cmd = [t3, "thread", "send", args.thread_id, prompt_text, "--json"]

    check = preflight(args, work_dir, prompt_text, cfg["logsDir"], default_t3_show_runner)
    args.check_id = check["checkId"]
    if check["blocks"]:
        print(json.dumps({"ok": False, "error": "decision_blocked", "checkId": args.check_id, "blocks": check["blocks"]}))
        return 1

    # A watcher must not adopt a newly sent run before explicit registration.
    with ctrl.ledger.locked(purpose="dispatch"):
        return dispatch_and_register(ctrl, args, cmd, task_id, origin_session_id, work_dir)


def dispatch_and_register(ctrl, args, cmd, task_id, origin_session_id, work_dir):
    try:
        dispatched = _run_t3_dispatch(cmd)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "t3_dispatch_failed", "reason": type(exc).__name__}))
        return 1

    thread_id = str(dispatched.get("threadId") or getattr(args, "thread_id", "") or "")
    run_id = str(dispatched.get("runId") or dispatched.get("latestRunId") or "")
    provider = args.provider or str(dispatched.get("providerInstanceId") or "")
    model = args.model or str(dispatched.get("model") or "")

    if args.cmd == "send" and thread_id != args.thread_id:
        print(json.dumps({"ok": False, "error": "t3_thread_id_mismatch"}))
        return 1
    if thread_id and run_id and (not provider or not model):
        try:
            shown = default_t3_show_runner(thread_id)
            if shown.get("threadId") != thread_id or shown.get("latestRunId") != run_id:
                shown = {}
            provider = provider or str(shown.get("providerInstanceId") or "")
            model = model or str(shown.get("model") or "")
        except Exception:
            pass

    if not thread_id or not run_id:
        print(
            json.dumps(
                {"ok": False, "error": "missing_thread_or_run_id_from_t3_dispatch"},
                ensure_ascii=False,
            )
        )
        return 1

    reg = ctrl.register_dispatch(
        task_id=task_id,
        thread_id=thread_id,
        run_id=run_id,
        assigned_provider=provider,
        assigned_model=model,
        origin_channel=args.origin,
        origin_session_id=origin_session_id,
        work_dir=work_dir,
        progress_path=args.progress,
        expected_artifacts=args.artifact,
        revision=args.revision,
    )
    if not reg.get("ok"):
        print(json.dumps(reg, ensure_ascii=False))
        return 1

    watcher_pid = None
    if not args.no_watch:
        watcher_pid = spawn_detached_watcher(
            task_id=task_id,
            thread_id=thread_id,
            run_id=run_id,
            max_sec=args.max_sec,
        )
        ctrl.set_watcher_pid(run_id, watcher_pid)

    dispatch_rec = reg.get("dispatch") or {}
    print(
        json.dumps(
            {
                "ok": True,
                "taskId": task_id,
                "threadId": thread_id,
                "runId": run_id,
                "assignedProvider": provider,
                "assignedModel": model,
                "originChannel": dispatch_rec.get("originChannel", args.origin),
                "originSessionId": dispatch_rec.get("originSessionId"),
                "workDir": dispatch_rec.get("workDir", work_dir),
                "progressPath": dispatch_rec.get("progressPath", args.progress),
                "expectedArtifacts": dispatch_rec.get("expectedArtifacts", []),
                "revision": args.revision,
                "supersededRunId": reg.get("supersededRunId"),
                "watcherPid": watcher_pid,
                "checkId": args.check_id,
                "ledgerPath": str(ctrl.ledger.path),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
