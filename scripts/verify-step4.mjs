#!/usr/bin/env node
/**
 * Step 4 Verification & Pairing-Completion Auto-Trigger for muse-notify-relay.
 *
 * Modes:
 *   (default / --preflight)     Non-destructive pre-pairing verification checks
 *   --live                      Full post-pairing live verification (sends ONE controlled
 *                               fixed-template event using a registered live probe over live
 *                               notify-relay.sock, verifies dedup, show, and reconcile)
 *   --wait-for-pairing          Wait until token + pairing + connection are detected,
 *                               then automatically trigger `--live` verification!
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { helperEnvForConfig, loadConfig } from "../src/config.mjs";
import { probeRelayService, relaySocketRpc } from "../src/service_client.mjs";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("-")));
if (flags.has("-h") || flags.has("--help") || args[0] === "help") {
  console.log(`muse-relay verify — Preflight and post-pairing live verification for muse-notify-relay

Usage:
  muse-relay verify [options]

Options:
  (default)             Run non-destructive 7-point preflight checks (safe before pairing)
  --live                Run post-pairing live verification (sends 1 controlled fixed-template event using a registered live probe)
  --wait-for-pairing    Wait until token + pairing + connection are detected, then auto-run --live
  --no-send             With --live, verify live connection without sending a test notification
  --wait-timeout <sec>  Wait timeout for --wait-for-pairing (default: 1800)
  --poll-sec <sec>      Poll interval for --wait-for-pairing (default: 3)
  --report <path>       Write JSON report to file
  --json                Output JSON to stdout
  -h, --help            Show this help`);
  process.exit(0);
}
const asJson = flags.has("--json");
const liveRequested = flags.has("--live");
const waitForPairing = flags.has("--wait-for-pairing");
const noSend = flags.has("--no-send");

function getArgValue(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

const waitTimeoutSec = Math.max(5, Number(getArgValue("--wait-timeout", "1800")) || 1800);
const pollSec = Math.max(1, Number(getArgValue("--poll-sec", "3")) || 3);
const reportPath = getArgValue("--report", "");

const VALID_TOKEN_SOURCES = new Set(["keychain_fd", "env", "env_file"]);
const cfg = loadConfig();
const PROJECT_ROOT = cfg.resolved.projectRoot;
const baseEnv = helperEnvForConfig(cfg);

function logHuman(msg) {
  if (!asJson) console.log(msg);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runPreflightChecks() {
  const checks = [];
  const add = (id, ok, detail, extra = {}) => {
    checks.push({ id, ok: Boolean(ok), detail, ...extra });
  };

  // 1. Keychain helper codesign & status
  const kcHelper = cfg.resolved.keychainHelper;
  if (!fs.existsSync(kcHelper)) {
    add("keychain_helper", false, `missing at ${kcHelper} (run: npm run build:keychain)`);
  } else {
    const appDir = path.resolve(kcHelper, "..", "..", "..");
    const cs = spawnSync("codesign", ["--verify", "--deep", "--strict", appDir], { encoding: "utf8" });
    const st = spawnSync(kcHelper, ["status", "--json"], { encoding: "utf8", env: baseEnv });
    let stJson = null;
    try {
      stJson = JSON.parse((st.stdout || "").trim());
    } catch {
      stJson = null;
    }
    const ok = cs.status === 0 && st.status === 0 && stJson?.ok === true && !stJson?.plaintextFilePresent;
    add(
      "keychain_helper",
      ok,
      `codesign=${cs.status === 0 ? "valid" : "invalid"}, hasSdkToken=${Boolean(stJson?.hasSdkToken)} (source=${stJson?.source || "unset"}), plaintextPresent=${Boolean(stJson?.plaintextFilePresent)}, keychainService=${stJson?.service || cfg.resolved.keychainService}`,
      { status: stJson }
    );
  }

  // 2. Socket & state directory permissions
  const notifySock = cfg.resolved.socketPath;
  const sockDir = path.dirname(notifySock);
  const stateDir = cfg.resolved.stateDir;
  const modeOf = (p) => (fs.existsSync(p) ? fs.statSync(p).mode & 0o777 : null);
  const sockDirMode = modeOf(sockDir);
  const stateDirMode = modeOf(stateDir);
  const notifyMode = modeOf(notifySock);
  const permsOk =
    sockDirMode === 0o700 &&
    stateDirMode === 0o700 &&
    (notifyMode === 0o600 || notifyMode === 0o660);
  add(
    "socket_permissions",
    permsOk,
    `dir=${sockDirMode ? "0" + sockDirMode.toString(8) : "missing"}, state=${stateDirMode ? "0" + stateDirMode.toString(8) : "missing"}, notifySock=${notifyMode ? "0" + notifyMode.toString(8) : "missing"}`
  );

  // 3. Live resident service status & fixed side-chat configuration
  const relayStatus = await probeRelayService(cfg, { timeoutMs: 2000 });
  add(
    "resident_service",
    Boolean(relayStatus.available && relayStatus.notifySessionConfigured),
    `available=${Boolean(relayStatus.available)}, state=${relayStatus.state}, paired=${Boolean(relayStatus.paired)}, connected=${Boolean(relayStatus.connected)}, hasSdkToken=${Boolean(relayStatus.hasSdkToken)} (${relayStatus.sdkTokenSource || "unset"}), notifySession=${relayStatus.notifySessionId || "UNSET"}${relayStatus.notifySessionProblem ? ` (problem=${relayStatus.notifySessionProblem})` : ""}`,
    { relayStatus }
  );

  // 4. Live notify-relay.sock fail-closed security probes
  if (fs.existsSync(notifySock)) {
    try {
      const rArb = await relaySocketRpc(notifySock, { message: "unverified free text", session_id: "main" }, 2000);
      const rSub = await relaySocketRpc(notifySock, { op: "subscribe_chat" }, 2000);
      const rExtra = await relaySocketRpc(
        notifySock,
        {
          op: "send_verified_event",
          eventRefId: "evt-20261225-preflight001",
          category: "完了",
          dedupKey: "dk-preflight0001",
          session_id: "hijacked-session",
        },
        2000
      );
      const rExtraOrigin = await relaySocketRpc(
        notifySock,
        {
          op: "send_verified_event",
          eventRefId: "evt-20261225-preflight002",
          category: "完了",
          dedupKey: "dk-preflight0002",
          originSessionId: "00000000-0000-4000-8000-000000000000",
        },
        2000
      );
      const rStatus = await relaySocketRpc(notifySock, { op: "relay_status" }, 2000);
      const ok =
        rArb?.ok === false &&
        rSub?.ok === false &&
        rExtra?.ok === false &&
        String(rExtra?.error || "").includes("forbidden_fields") &&
        rExtraOrigin?.ok === false &&
        String(rExtraOrigin?.error || "").includes("forbidden_fields") &&
        rStatus?.ok === true;
      add(
        "notify_relay_security",
        ok,
        `arbitraryRejected=${rArb?.ok === false}, subscribeRejected=${rSub?.ok === false}, sessionOverrideRejected=${rExtra?.ok === false}, originSessionOverrideRejected=${rExtraOrigin?.ok === false}, relayStatusOk=${rStatus?.ok === true}`
      );
    } catch (err) {
      add("notify_relay_security", false, `probe error: ${err.message}`);
    }
  } else {
    add("notify_relay_security", false, `notify-relay.sock not found at ${notifySock}`);
  }

  // 5. Public `t3` CLI availability (read-only)
  const t3Bin = process.env.T3_BIN || cfg.notifyRelay?.t3Bin || "t3";
  let t3Ok = false;
  let t3Detail = "";
  try {
    const out = execFileSync(t3Bin, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
    t3Ok = true;
    t3Detail = `${t3Bin} (${out || "available"})`;
  } catch (err) {
    const localFallback = path.join(os.homedir(), ".local", "bin", "t3");
    if (t3Bin === "t3" && fs.existsSync(localFallback)) {
      try {
        const out = execFileSync(localFallback, ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] }).trim();
        t3Ok = true;
        t3Detail = `${localFallback} (${out || "available"})`;
      } catch (err2) {
        t3Detail = `t3 CLI check failed: ${err2.message}`;
      }
    } else {
      t3Detail = `t3 CLI not reachable (${t3Bin}): ${err.message}`;
    }
  }
  add("t3_cli", t3Ok, t3Detail);

  // 6. Watchdog `t3-lane-relay status` + `reconcile --dry-run` connectivity
  const relayBin = path.join(PROJECT_ROOT, "bin", "t3-lane-relay");
  const stRun = spawnSync(relayBin, ["status"], { encoding: "utf8", env: baseEnv });
  const recRun = spawnSync(relayBin, ["reconcile", "--dry-run"], { encoding: "utf8", env: baseEnv });
  let recOk = false;
  let recDetail = "";
  if (stRun.status === 0 && recRun.status === 0) {
    try {
      const stObj = JSON.parse(stRun.stdout.trim());
      const recObj = JSON.parse(recRun.stdout.trim());
      recOk = Boolean(stObj.ok && recObj.ok && recObj.dryRun === true);
      recDetail = `statusOk=${Boolean(stObj.ok)}, dryRunActiveDispatches=${recObj.activeDispatchesCount}, retryable=${recObj.retryableEventsCount}`;
    } catch (err) {
      recDetail = `invalid JSON from t3-lane-relay: ${err.message}`;
    }
  } else {
    recDetail = `exit status=${stRun.status}, reconcile=${recRun.status}`;
  }
  add("watchdog_reconcile_ready", recOk, recDetail);

  // 7. Restricted `lane-notify` CLI + bundled skill check
  const laneBin = path.join(PROJECT_ROOT, "bin", "lane-notify");
  const skillPath = path.join(PROJECT_ROOT, "skills", "lane-completion-notify", "SKILL.md");
  const badSub = spawnSync(laneBin, ["register-dispatch"], { encoding: "utf8", env: baseEnv });
  const skillExists = fs.existsSync(skillPath);
  add(
    "lane_interface_and_skill",
    badSub.status === 2 && skillExists,
    `laneNotifyRejectsNonSubmit=${badSub.status === 2}, bundledSkillExists=${skillExists}`
  );

  const allOk = checks.every((c) => c.ok);
  return { ok: allOk, checks, relayStatus };
}

async function runLiveVerification(preflight) {
  const relayStatus = await probeRelayService(cfg, { timeoutMs: 2500 });
  const liveChecks = [];
  const add = (id, ok, detail, extra = {}) => {
    liveChecks.push({ id, ok: Boolean(ok), detail, ...extra });
  };

  const ready =
    Boolean(relayStatus.available) &&
    Boolean(relayStatus.hasSdkToken) &&
    VALID_TOKEN_SOURCES.has(relayStatus.sdkTokenSource) &&
    Boolean(relayStatus.paired) &&
    Boolean(relayStatus.connected) &&
    !relayStatus.plaintextSdkTokenPresent;

  add(
    "live_connection",
    ready,
    `connected=${Boolean(relayStatus.connected)}, paired=${Boolean(relayStatus.paired)}, tokenSource=${relayStatus.sdkTokenSource}, museName=${relayStatus.museName || "-"}, notifySession=${relayStatus.notifySessionId || "UNSET"}`,
    { relayStatus }
  );

  if (!ready || !preflight.ok) {
    return {
      ok: false,
      ready: false,
      checks: liveChecks,
      error: !preflight.ok ? "Preflight failed. No probe sent." : "Relay connection unavailable.",
    };
  }

  let liveEventResult = null;
  if (!noSend) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-step4-live-"));
    try {
      const py = cfg.resolved.venvPython;
      const livePy = `
import json, sys, time
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(PROJECT_ROOT, "src"))})
from notify_relay import NotifyRelayController, utc_now_iso

tmp = Path(${JSON.stringify(tmpDir)})
work_dir = tmp / "work"
work_dir.mkdir()
progress = work_dir / "PROGRESS.md"
artifact = work_dir / "STEP4-VERIFY.txt"
ledger = Path(${JSON.stringify(cfg.resolved.ledgerPath)})

probe_id = time.time_ns()
task_id = f"step4-verify-{probe_id}"
thread_id = "mcp:step4-live-verify"
run_id = f"run:step4-live-verify:{probe_id}"

t3_mock = lambda tid: {
    "threadId": thread_id,
    "latestRunId": run_id,
    "status": "completed",
    "completedAt": utc_now_iso(),
    "providerInstanceId": "verify-probe",
    "model": "verify-probe",
    "error": None,
}

ctrl = NotifyRelayController(
    ledger_path=ledger,
    notify_socket_path=Path(${JSON.stringify(cfg.resolved.socketPath)}),
    t3_show_runner=t3_mock,
)
reg = ctrl.register_dispatch(
    task_id=task_id,
    thread_id=thread_id,
    run_id=run_id,
    assigned_provider="verify-probe",
    assigned_model="verify-probe",
    origin_channel="verify-live",
    work_dir=str(work_dir),
    progress_path=str(progress),
    revision="r1",
)
assert reg["ok"], reg
progress.write_text("# Step 4 Live Verification\\nCompleted.\\n", encoding="utf-8")
artifact.write_text("ok\\n", encoding="utf-8")

sent = ctrl.submit_candidate(
    task_id=task_id,
    thread_id=thread_id,
    run_id=run_id,
    claimed_status="completed",
    progress_path=str(progress),
    artifacts=[str(artifact)],
    revision="r1",
)
dup = ctrl.verify_and_relay(task_id=task_id, thread_id=thread_id, run_id=run_id) if sent.get("outcome") == "sent_acked" else {}
shown = ctrl.show_event(sent["eventRefId"]) if sent.get("eventRefId") else {"ok": False}
rec = ctrl.reconcile_once(dry_run=True)

print(json.dumps({
    "sent": sent,
    "dup": dup,
    "shownOk": bool(shown.get("ok") and shown.get("isCurrentRevision")),
    "reconcileOk": bool(rec.get("ok") and all(d["runId"] != run_id for d in rec["checkedDispatches"])),
    "reconcileRetried": len(rec.get("retriedEvents", [])),
}, ensure_ascii=False))
`;
      const run = spawnSync(py, ["-c", livePy], { encoding: "utf8", timeout: 30000, env: baseEnv });
      if (run.status === 0) {
        liveEventResult = JSON.parse(run.stdout.trim());
        const sentOk = liveEventResult.sent?.ok === true && liveEventResult.sent?.outcome === "sent_acked";
        const dupOk = liveEventResult.dup?.outcome === "duplicate_suppressed";
        const httpStatusPart =
          liveEventResult.sent?.httpStatus !== undefined ? `, httpStatus=${liveEventResult.sent.httpStatus}` : "";
        const errPart = liveEventResult.sent?.error ? `, error=${liveEventResult.sent.error}` : "";
        add(
          "live_relay_delivery",
          sentOk && liveEventResult.sent?.routing === "fallback_session" && liveEventResult.sent?.template?.includes("【検証プローブ】 provider=verify-probe") && dupOk && liveEventResult.shownOk && liveEventResult.reconcileOk,
          `outcome=${liveEventResult.sent?.outcome}, eventRefId=${liveEventResult.sent?.eventRefId || "-"}, sessionId=${liveEventResult.sent?.sessionId || "-"}, messageId=${liveEventResult.sent?.messageId || "-"}${httpStatusPart}${errPart}, dupSuppressed=${dupOk}, showOk=${liveEventResult.shownOk}, reconcileOk=${liveEventResult.reconcileOk}`,
          { result: liveEventResult }
        );
      } else {
        add("live_relay_delivery", false, `live delivery script failed: ${(run.stderr || run.stdout || "").trim()}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    add("live_relay_delivery", true, "skipped (--no-send)");
  }

  const allOk = preflight.ok && liveChecks.every((c) => c.ok);
  return {
    ok: allOk,
    ready: true,
    checks: liveChecks,
    eventRefId: liveEventResult?.sent?.eventRefId || null,
    sessionId: liveEventResult?.sent?.sessionId || relayStatus.notifySessionId || null,
    messageId: liveEventResult?.sent?.messageId || null,
    manualConfirmations: [
      `Muse アプリの専用サイドチャット (${relayStatus.notifySessionId}) に定型通知 [MUSE-RELAY-EVENT] ref=${liveEventResult?.sent?.eventRefId || "<eventRefId>"} status=完了 が到達したか`,
      "サイドチャット側の Muse アシスタントが起動し、元依頼先チャットへの報告・検収へ進める状態か",
      "端末プッシュ通知が届き、メインチャットへの誤送信がないか",
    ],
  };
}

async function waitUntilConnected() {
  const deadline = Date.now() + waitTimeoutSec * 1000;
  let lastState = "";
  let pairedSince = null;
  logHuman(
    `[verify] Waiting for Keychain token + pairing + Muse connection (timeout=${waitTimeoutSec}s, poll=${pollSec}s)...`
  );
  while (Date.now() < deadline) {
    const st = await probeRelayService(cfg, { timeoutMs: 2000 });
    const summary = `state=${st.state} token=${st.hasSdkToken ? st.sdkTokenSource : "unset"} paired=${Boolean(st.paired)} connected=${Boolean(st.connected)}`;
    if (summary !== lastState) {
      logHuman(`[verify] ${new Date().toISOString()} ${summary}`);
      lastState = summary;
    }
    if (st.available && st.hasSdkToken && VALID_TOKEN_SOURCES.has(st.sdkTokenSource) && st.paired && st.connected) {
      return { connected: true, relayStatus: st };
    }
    if (st.paired && st.hasSdkToken && !st.connected) {
      if (!pairedSince) pairedSince = Date.now();
      else if (Date.now() - pairedSince > 10000) {
        logHuman("[verify] Pairing detected; reloading LaunchAgent so resident service connects immediately...");
        spawnSync("bash", [path.join(PROJECT_ROOT, "scripts", "install-launchd.sh")], {
          stdio: asJson ? "ignore" : "inherit",
          env: baseEnv,
        });
        pairedSince = Date.now() + 60000;
      }
    }
    await sleep(pollSec * 1000);
  }
  return { connected: false, timedOut: true };
}

async function main() {
  const startedAt = new Date().toISOString();
  if (reportPath) {
    const report = fs.statSync(reportPath, { throwIfNoEntry: false });
    const ledger = fs.statSync(cfg.resolved.ledgerPath, { throwIfNoEntry: false });
    if (path.resolve(reportPath) === path.resolve(cfg.resolved.ledgerPath) ||
        (report && ledger && report.dev === ledger.dev && report.ino === ledger.ino)) {
      throw new Error("Report path conflicts with relay ledger");
    }
  }
  let preflight = await runPreflightChecks();

  let live = null;
  let mode = "preflight";

  if (waitForPairing) {
    mode = "wait_and_live";
    const waited = await waitUntilConnected();
    if (!waited.connected) {
      const out = {
        ok: false,
        mode,
        startedAt,
        finishedAt: new Date().toISOString(),
        preflight,
        error: "timed_out_waiting_for_pairing",
      };
      if (reportPath) fs.writeFileSync(path.resolve(reportPath), JSON.stringify(out, null, 2) + "\n");
      if (asJson) console.log(JSON.stringify(out, null, 2));
      else console.error("[verify] Timed out waiting for pairing/connection.");
      process.exit(1);
    }
    preflight = await runPreflightChecks();
    live = await runLiveVerification(preflight);
  } else if (liveRequested) {
    mode = "live";
    live = await runLiveVerification(preflight);
  }

  const overallOk = live ? live.ok : preflight.ok;
  const out = {
    ok: overallOk,
    mode,
    startedAt,
    finishedAt: new Date().toISOString(),
    preflight,
    live,
  };

  if (reportPath) {
    const resolved = path.resolve(reportPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(out, null, 2) + "\n");
  }

  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log("\n=== Step 4 Preflight Verification (muse-notify-relay) ===");
    for (const c of preflight.checks) {
      console.log(`[${c.ok ? "OK" : "NG"}] ${c.id}: ${c.detail}`);
    }
    if (live) {
      console.log("\n=== Step 4 Live Verification ===");
      for (const c of live.checks) {
        console.log(`[${c.ok ? "OK" : "NG"}] ${c.id}: ${c.detail}`);
      }
      if (live.manualConfirmations?.length) {
        console.log("\n=== Muse App / Receiver Confirmations ===");
        live.manualConfirmations.forEach((m, i) => console.log(`  ${i + 1}. ${m}`));
      }
    } else if (!preflight.relayStatus?.connected) {
      console.log("\nPreflight complete. Ready for one-time setup (`muse-relay setup`) or pairing watch (`muse-relay verify --wait-for-pairing`).");
    }
  }

  process.exit(overallOk ? 0 : 1);
}

main().catch((err) => {
  console.error(`[verify] fatal: ${err.message}`);
  process.exit(1);
});
