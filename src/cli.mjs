#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { helperEnvForConfig, loadConfig } from "./config.mjs";
import { probeRelayService } from "./service_client.mjs";
import { runRelaySetup } from "./setup.mjs";

const cfg = loadConfig();

function usage() {
  console.log(`muse-relay — Verified completion notification relay to Muse via Muse Gadget SDK

Usage:
  muse-relay setup [--notify-session <id>] [--dry-run] [--json]
                                    One-command interactive setup (Keychain token -> service -> pair -> verify)
  muse-relay status [--json]        Show resident service, Keychain token, pairing, and side-chat status
  muse-relay token [--status|--migrate|--delete] [--from-file <0600>] [--json]
                                    Manage Muse Gadget SDK token in macOS Keychain (default storage)
  muse-relay pair [--force] [--timeout N] [--ble-name NAME] [--json]
                                    Open macOS CoreBluetooth pairing window for Muse app
  muse-relay test-ble [--timeout N] [--ble-name NAME]
                                    Run Bluetooth LE discovery probe without pairing
  muse-relay verify [--live|--wait-for-pairing] [--report <path>] [--json]
                                    Run preflight or post-pairing end-to-end relay verification
  muse-relay install                Install / restart macOS LaunchAgent (preserves Keychain token & pairing)
  muse-relay uninstall              Stop & remove LaunchAgent (preserves Keychain token & pairing)
  muse-relay show <eventRefId>      Inspect verified event details & evidence from ledger
  muse-relay list-pending           List unsent or uninspected verified events
  muse-relay reconcile [--dry-run]  One-shot sweep for watchdog / periodic recovery
  muse-relay mark-inspected <id> [--note "..."]
                                    Mark a verified event as inspected
  muse-relay confirm-undelivered <id>
                                    Allow one retry after confirming an exhausted or send_unknown event did not arrive
`);
}

const args = process.argv.slice(2);
const cmd = args[0];
const flags = new Set(args.filter((a) => a.startsWith("--")));
const asJson = flags.has("--json");

if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
  usage();
  process.exit(0);
}

const kcHelper = cfg.resolved.keychainHelper;
const baseEnv = helperEnvForConfig(cfg);

try {
  if (cmd === "setup") {
    const code = await runRelaySetup(cfg, args.slice(1));
    process.exit(code);
  }

  if (cmd === "status") {
    const st = await probeRelayService(cfg, { timeoutMs: 1500 });
    if (asJson) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      console.log(`Service   : ${st.available ? `running (pid=${st.pid || "-"})` : `stopped (${st.reason || "unavailable"})`}`);
      console.log(`State     : ${st.state}${st.museName ? ` (muse="${st.museName}")` : ""}`);
      console.log(`Paired    : ${st.paired ? "yes" : "no"}${st.pairingProblem ? ` (${st.pairingProblem})` : ""}`);
      console.log(`SDK Token : ${st.hasSdkToken ? `configured (${st.sdkTokenSource || "keychain_fd"}, ${st.sdkTokenFingerprint || "valid"})` : "unset"}${st.sdkTokenProblem ? ` (${st.sdkTokenProblem})` : ""}`);
      if (st.plaintextSdkTokenPresent) {
        console.log("Notice    : legacy plaintext sdk_token exists; run `muse-relay token --migrate` to safely move it into Keychain.");
      }
      if (st.bleName || st.nodeId) {
        console.log(`Identity  : node=${st.nodeId || "-"}, ble=${st.bleName || "-"}`);
      }
      console.log(
        `Side Chat : ${st.notifySessionId || "UNSET"}${st.notifySessionProblem ? ` (${st.notifySessionProblem})` : ""}`
      );
      console.log(`Socket    : ${st.notifySocketPath || cfg.resolved.socketPath}`);
      console.log(`State Dir : ${st.stateDir || cfg.resolved.stateDir}`);
    }
    process.exit(0);
  }

  if (cmd === "token") {
    if (!fs.existsSync(kcHelper)) {
      console.error(`MuseRelayKeychainHelper not found at ${kcHelper}. Run: npm run build:keychain`);
      process.exit(1);
    }
    if (flags.has("--status")) {
      const r = spawnSync(kcHelper, ["status", ...(asJson ? ["--json"] : [])], { stdio: "inherit", env: baseEnv });
      process.exit(r.status ?? 1);
    }
    if (flags.has("--migrate")) {
      const r = spawnSync(kcHelper, ["migrate-plaintext", ...(asJson ? ["--json"] : [])], { stdio: "inherit", env: baseEnv });
      process.exit(r.status ?? 1);
    }
    if (flags.has("--delete")) {
      const r = spawnSync(kcHelper, ["delete", ...(asJson ? ["--json"] : [])], { stdio: "inherit", env: baseEnv });
      process.exit(r.status ?? 1);
    }
    const fromFileIdx = args.indexOf("--from-file");
    const helperArgs = ["store"];
    if (fromFileIdx !== -1 && args[fromFileIdx + 1]) {
      helperArgs.push("--from-file", path.resolve(args[fromFileIdx + 1]));
    } else if (!process.stdin.isTTY) {
      helperArgs.push("--from-stdin");
    }
    if (asJson) helperArgs.push("--json");
    const r = spawnSync(kcHelper, helperArgs, { stdio: "inherit", env: baseEnv });
    if ((r.status ?? 1) === 0 && !asJson) {
      console.log("Reload the resident service to pick up the Keychain token: muse-relay install");
    }
    process.exit(r.status ?? 1);
  }

  if (cmd === "pair" || cmd === "test-ble") {
    if (!fs.existsSync(kcHelper)) {
      console.error(`MuseRelayKeychainHelper not found at ${kcHelper}. Run: npm run build:keychain`);
      process.exit(1);
    }
    const timeoutIdx = args.indexOf("--timeout");
    const timeoutSec =
      timeoutIdx !== -1 && args[timeoutIdx + 1] ? String(args[timeoutIdx + 1]) : cmd === "test-ble" ? "300" : "600";
    // The signed helper only forwards a fixed set of pairing arguments.
    const nameIdx = args.indexOf("--ble-name");
    if (nameIdx !== -1) {
      const name = args[nameIdx + 1];
      if (!name || name.startsWith("--")) throw new Error("--ble-name requires a name");
      baseEnv.MUSE_RELAY_BLE_NAME = name;
    }
    const helperArgs = ["exec-pair", "--timeout", timeoutSec];
    if (cmd === "test-ble") helperArgs.push("--probe-only");
    if (flags.has("--force")) helperArgs.push("--force");
    if (asJson) helperArgs.push("--json");
    const r = spawnSync(kcHelper, helperArgs, { stdio: "inherit", env: baseEnv });
    process.exit(r.status ?? 1);
  }

  if (cmd === "verify") {
    const verifyScript = path.join(cfg.resolved.projectRoot, "scripts", "verify-step4.mjs");
    const r = spawnSync(process.execPath, [verifyScript, ...args.slice(1)], { stdio: "inherit", env: baseEnv });
    process.exit(r.status ?? 1);
  }

  if (cmd === "install") {
    const r = spawnSync("bash", [path.join(cfg.resolved.projectRoot, "scripts", "install-launchd.sh")], {
      stdio: "inherit",
      env: baseEnv,
    });
    process.exit(r.status ?? 1);
  }

  if (cmd === "uninstall") {
    const r = spawnSync("bash", [path.join(cfg.resolved.projectRoot, "scripts", "uninstall-launchd.sh")], {
      stdio: "inherit",
      env: baseEnv,
    });
    process.exit(r.status ?? 1);
  }

  if (["show", "list-pending", "reconcile", "mark-inspected", "confirm-undelivered", "register-dispatch", "verify-run"].includes(cmd)) {
    const py = fs.existsSync(cfg.resolved.venvPython) ? cfg.resolved.venvPython : "python3";
    const r = spawnSync(py, [path.join(cfg.resolved.projectRoot, "src", "notify_relay.py"), ...args], {
      stdio: "inherit",
      env: baseEnv,
    });
    process.exit(r.status ?? 1);
  }

  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(2);
} catch (err) {
  console.error(`[muse-relay] error: ${err.message}`);
  process.exit(1);
}
