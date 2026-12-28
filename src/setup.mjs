import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { generateSessionId, helperEnvForConfig, isValidSessionId, saveUserSessionId } from "./config.mjs";
import { probeKeychainStatus, probeRelayService } from "./service_client.mjs";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFlagValue(args, name, fallback = "") {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

function runSyncOrFail(cmd, cmdArgs, { env = process.env, label = cmd, silent = false } = {}) {
  const r = spawnSync(cmd, cmdArgs, {
    stdio: silent ? "pipe" : "inherit",
    encoding: "utf8",
    env,
  });
  if ((r.status ?? 1) !== 0) {
    const detail = silent ? ((r.stderr || r.stdout || "").trim() || `exit ${r.status}`) : `exit ${r.status}`;
    throw new Error(`${label} failed: ${detail}`);
  }
  return r;
}

/**
 * Unified 1-command interactive setup for muse-notify-relay:
 *   1. Ensure prerequisites (.venv, MuseBLEPair.app, signed MuseRelayKeychainHelper.app)
 *   2. Ensure SDK token in macOS Keychain (default; preserves existing token, safely migrates legacy plaintext)
 *   3. Install & start persistent LaunchAgent (`local.muse-notify-relay`)
 *   4. Pair with Muse app via CoreBluetooth (skipped if already paired unless --force-pair)
 *   5. Auto-detect connection and immediately run Step 4 live verification (`scripts/verify-step4.mjs --live`)
 */
export async function runRelaySetup(cfg, rawArgs = []) {
  const flags = new Set(rawArgs.filter((a) => a.startsWith("-")));
  if (flags.has("-h") || flags.has("--help") || rawArgs[0] === "help") {
    console.log(`muse-relay setup — One-command interactive setup for muse-notify-relay

Usage:
  muse-relay setup [options]

Options:
  --notify-session <id>  Save fixed side-chat UUID into ~/.muse-relay/config.json (auto-generated UUIDv4 if unset)
  --force-token          Prompt to replace an already-configured Keychain SDK token
  --force-pair           Force CoreBluetooth re-pairing even if already paired
  --skip-token           Skip SDK token registration step
  --skip-pair            Skip BLE pairing step
  --skip-verify          Stop after pairing & connection without running live verification send
  --no-send              Run live connection check without sending a test notification
  --timeout <sec>        BLE pairing window duration in seconds (default: 600)
  --connect-wait <sec>   Seconds to wait for Muse WSS connection after pairing (default: 45)
  --dry-run              Print setup plan without modifying the system
  --json                 Output structured JSON
  -h, --help             Show this help`);
    return 0;
  }

  const dryRun = flags.has("--dry-run");
  const asJson = flags.has("--json");
  const forceToken = flags.has("--force-token");
  const forcePair = flags.has("--force-pair");
  const skipToken = flags.has("--skip-token");
  const skipPair = flags.has("--skip-pair");
  const skipVerify = flags.has("--skip-verify");
  const noSend = flags.has("--no-send");
  const notifySessionOverride = getFlagValue(rawArgs, "--notify-session", "").trim();
  const pairTimeout = getFlagValue(rawArgs, "--timeout", "600");
  const connectWaitSec = Math.max(5, Number(getFlagValue(rawArgs, "--connect-wait", "45")) || 45);

  const root = cfg.resolved.projectRoot;
  const kcHelper = cfg.resolved.keychainHelper;
  const bleApp = cfg.resolved.bleApp;
  const venvPy = cfg.resolved.venvPython;
  const baseEnv = helperEnvForConfig(cfg);

  const log = (msg) => {
    if (!asJson) console.log(msg);
  };

  const configuredSessionId = String(cfg.notifyRelay?.sessionId || "").trim();
  const hasValidConfiguredSession = isValidSessionId(configuredSessionId);
  const willAutoGenerateSessionId = !notifySessionOverride && !hasValidConfiguredSession;

  const plan = {
    projectRoot: root,
    stateDir: cfg.resolved.stateDir,
    notifySessionId: notifySessionOverride || (hasValidConfiguredSession ? configuredSessionId : ""),
    willAutoGenerateSessionId,
    replacingInvalidSessionId: !notifySessionOverride && configuredSessionId && !hasValidConfiguredSession ? configuredSessionId : null,
    defaultTokenStore: `macOS Keychain (${cfg.resolved.keychainService})`,
    optionalEnvOverride: cfg.sdkTokenEnv || "MUSE_RELAY_SDK_TOKEN",
    needsVenv: !fs.existsSync(venvPy),
    needsBleBuild: !fs.existsSync(bleApp),
    needsKeychainBuild: !fs.existsSync(kcHelper),
    steps: [
      "ensure_prerequisites",
      ...(notifySessionOverride
        ? ["save_notify_session_config"]
        : willAutoGenerateSessionId
          ? ["generate_notify_session_uuid"]
          : []),
      ...(skipToken ? [] : ["ensure_keychain_token"]),
      "install_and_restart_launchagent",
      ...(skipPair ? [] : ["corebluetooth_pair"]),
      "wait_for_connection",
      ...(skipVerify ? [] : ["run_step4_live_verification"]),
    ],
  };

  if (dryRun) {
    if (asJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, plan }, null, 2));
    } else {
      console.log("=== muse-notify-relay Setup (Dry Run) ===");
      console.log(`State Dir      : ${plan.stateDir}`);
      console.log(
        `Notify Session : ${
          plan.notifySessionId ||
          (plan.replacingInvalidSessionId
            ? `(auto-generate UUIDv4; replacing non-UUID "${plan.replacingInvalidSessionId}")`
            : "(auto-generate UUIDv4 on setup)")
        }`
      );
      console.log(`Token Storage  : ${plan.defaultTokenStore} (optional override: ${plan.optionalEnvOverride})`);
      console.log(`Build Needed   : venv=${plan.needsVenv}, ble=${plan.needsBleBuild}, keychain=${plan.needsKeychainBuild}`);
      console.log(`Steps          : ${plan.steps.join(" -> ")}`);
    }
    return 0;
  }

  log("=== muse-notify-relay Interactive Setup ===");

  if (notifySessionOverride) {
    if (!isValidSessionId(notifySessionOverride)) {
      throw new Error(
        `Invalid --notify-session value "${notifySessionOverride}" (Muse VM requires a UUID-formatted session_id, e.g. from uuidgen or an existing Muse side-chat UUID)`
      );
    }
    const saved = saveUserSessionId(cfg.resolved.userConfigPath, notifySessionOverride);
    baseEnv.MUSE_RELAY_SESSION_ID = notifySessionOverride;
    log(`[0/4] Saved notifyRelay.sessionId="${notifySessionOverride}" to ${saved}`);
  } else if (willAutoGenerateSessionId) {
    const generated = generateSessionId();
    const saved = saveUserSessionId(cfg.resolved.userConfigPath, generated);
    baseEnv.MUSE_RELAY_SESSION_ID = generated;
    if (plan.replacingInvalidSessionId) {
      log(
        `[0/4] Replaced non-UUID notifyRelay.sessionId="${plan.replacingInvalidSessionId}" with UUIDv4 "${generated}" in ${saved}`
      );
    } else {
      log(`[0/4] Generated dedicated side-chat UUID "${generated}" and saved to ${saved}`);
    }
  }

  if (!fs.existsSync(venvPy)) {
    log("[prep] Setting up musegadget Python venv...");
    runSyncOrFail("bash", [path.join(root, "scripts", "setup-venv.sh")], { env: baseEnv, label: "setup-venv.sh" });
  }
  if (!fs.existsSync(bleApp)) {
    log("[prep] Building MuseBLEPair.app...");
    runSyncOrFail("bash", [path.join(root, "scripts", "build-ble.sh")], { env: baseEnv, label: "build-ble.sh" });
  }
  if (!fs.existsSync(kcHelper)) {
    log("[prep] Building signed MuseRelayKeychainHelper.app...");
    runSyncOrFail("bash", [path.join(root, "scripts", "build-keychain-helper.sh")], {
      env: baseEnv,
      label: "build-keychain-helper.sh",
    });
  }

  // Safely auto-migrate legacy plaintext sdk_token if present and Keychain is unset
  let kcStatus = probeKeychainStatus(cfg);
  if (!kcStatus.hasSdkToken && kcStatus.plaintextFilePresent) {
    log("[1/4] Migrating legacy plaintext sdk_token into macOS Keychain...");
    const mig = spawnSync(kcHelper, ["migrate-plaintext", "--json"], { encoding: "utf8", env: baseEnv });
    if (mig.status === 0) {
      kcStatus = probeKeychainStatus(cfg);
    }
  }

  if (skipToken) {
    log(`[1/4] Skipped token registration (--skip-token; current=${kcStatus.hasSdkToken ? `configured via ${kcStatus.source}` : "unset"})`);
  } else if (kcStatus.hasSdkToken && !forceToken) {
    log(`[1/4] SDK token already configured (${kcStatus.fingerprint}, source=${kcStatus.source}). Persists across restarts/reinstalls (use --force-token to replace).`);
  } else {
    log("\n[1/4] Store Muse Gadget SDK Token in macOS Keychain (hidden input, self-only ACL, persists across reinstalls & reboots)");
    log("      Create/copy a token (mgst_...) at: https://gadgets.muse.ai/settings/sdk-tokens");
    const storeArgs = ["store"];
    if (!process.stdin.isTTY) storeArgs.push("--from-stdin");
    runSyncOrFail(kcHelper, storeArgs, { env: baseEnv, label: "MuseRelayKeychainHelper store" });
  }

  log("\n[2/4] Starting/reloading LaunchAgent (local.muse-notify-relay)...");
  runSyncOrFail("bash", [path.join(root, "scripts", "install-launchd.sh")], {
    env: baseEnv,
    label: "install-launchd.sh",
    silent: asJson,
  });

  let st = null;
  for (let i = 0; i < 20; i++) {
    st = await probeRelayService(cfg, { timeoutMs: 1500 });
    if (st.available) break;
    await sleep(500);
  }
  if (!st?.available) {
    throw new Error("Resident muse-notify-relay service did not bind socket after install-launchd.sh");
  }
  log(
    `      Service ready: pid=${st.pid || "-"}, token=${st.hasSdkToken ? `ok (${st.sdkTokenSource})` : "UNSET"}, paired=${st.paired ? "yes" : "no"}, notifySession=${st.notifySessionId || "UNSET"}`
  );

  const bleName = process.platform === "darwin" ? "MG-mac" : st.bleName;
  if (skipPair) {
    log("[3/4] Skipped BLE pairing (--skip-pair)");
  } else if (st.paired && !forcePair) {
    log(`[3/4] Already paired (node=${st.nodeId || "-"}, ble=${bleName || "-"}). Persists in ${cfg.resolved.stateDir} (use --force-pair to re-pair).`);
  } else {
    log("\n[3/4] Opening CoreBluetooth pairing window (BLE is needed ONLY once for initial registration)...");
    log("      • If macOS prompts for Bluetooth access for MuseBLEPair, click Allow.");
    log("      • On your iPhone/iPad Muse app: Settings > Devices > Developer mode > Allow community devices -> Add Device");
    if (bleName) {
      log(`      • Select device: ${bleName}`);
    }
    log("      • If prompted for Wi-Fi during pairing, select: macOS-Network");
    log("      • After pairing completes, BLE stops and this Mac connects directly to the Muse VM over outbound WSS.");
    const pairArgs = ["exec-pair", "--timeout", String(pairTimeout)];
    if (forcePair) pairArgs.push("--force");
    runSyncOrFail(kcHelper, pairArgs, { env: baseEnv, label: "MuseRelayKeychainHelper exec-pair" });

    log("      Pairing completed! Reloading resident service to connect immediately...");
    runSyncOrFail("bash", [path.join(root, "scripts", "install-launchd.sh")], {
      env: baseEnv,
      label: "install-launchd.sh (post-pair)",
      silent: true,
    });
  }

  log(`\n[4/4] Waiting for Muse live connection (up to ${connectWaitSec}s)...`);
  const deadline = Date.now() + connectWaitSec * 1000;
  let connected = false;
  while (Date.now() < deadline) {
    st = await probeRelayService(cfg, { timeoutMs: 2000 });
    if (st.available && st.paired && st.connected && st.hasSdkToken) {
      connected = true;
      break;
    }
    await sleep(1500);
  }

  if (!connected) {
    const msg = `Not connected yet (state=${st?.state || "unknown"}, paired=${Boolean(st?.paired)}, hasSdkToken=${Boolean(st?.hasSdkToken)}).`;
    if (asJson) {
      console.log(JSON.stringify({ ok: false, connected: false, status: st, error: msg }, null, 2));
    } else {
      console.error(`[setup] ${msg}`);
      console.error("        Check status with: muse-relay status");
      console.error("        Or auto-verify on connect with: muse-relay verify --wait-for-pairing");
    }
    return 1;
  }

  log(`      Connected to Muse "${st.museName || "Muse"}" (tokenSource=${st.sdkTokenSource}, notifySession=${st.notifySessionId})`);

  if (skipVerify) {
    if (asJson) {
      console.log(JSON.stringify({ ok: true, connected: true, verified: false, status: st }, null, 2));
    } else {
      log("\nSetup complete (--skip-verify). Run `muse-relay verify --live` anytime to test end-to-end delivery.");
    }
    return 0;
  }

  log("\n[verify] Running automatic Step 4 live verification...");
  const verifyScript = path.join(root, "scripts", "verify-step4.mjs");
  const vArgs = [verifyScript, "--live"];
  if (noSend) vArgs.push("--no-send");
  if (asJson) vArgs.push("--json");
  const vr = spawnSync(process.execPath, vArgs, { stdio: "inherit", env: baseEnv });
  return vr.status ?? 1;
}
