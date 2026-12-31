#!/usr/bin/env node
/**
 * Comprehensive verification suite for standalone muse-notify-relay:
 * 1. Signed Swift MuseRelayKeychainHelper (codesign, no dump command, default Keychain ACL +
 *    read-back verification, safe legacy plaintext migration that never drops invalid/failed tokens,
 *    optional env/0600-env-file override, open-perm rejection, rebuild-preserving Keychain ACL)
 * 2. Real OS process launch via `MuseRelayKeychainHelper exec-service` (default Keychain AND
 *    optional env override; verifies --sdk-token-fd, zero leakage in ps/logs/status)
 * 3. MuseRelayService + HealthOnlyExecutor (blocks system.run/file.read/file.write, 0600 socket,
 *    rejects arbitrary message/subscribe_chat/forbidden fields, fail-closed unset sessionId)
 * 4. NotifyRelayController & watch_single_run (independent T3 verification, running->deferred,
 *    false completion override, missing evidence downgrade, spoofing/superseded rejection,
 *    dedup, send_unknown non-resend, bounded retry, reconcile --dry-run)
 * 5. Bundled skill & restricted `lane-notify` CLI audit
 * 6. Fresh-environment test (isolated HOME + MUSE_RELAY_IGNORE_LOCAL_CONFIG=1 + install.sh + setup --dry-run)
 * 7. End-to-end Step 4 `--wait-for-pairing` -> automatic `--live` verification
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { loadConfig } from "../src/config.mjs";

const cfg = loadConfig();
const PROJECT_ROOT = cfg.resolved.projectRoot;
const PY = cfg.resolved.venvPython;
const KC_HELPER = cfg.resolved.keychainHelper;

const TEST_SESSION_UUID = "11111111-1111-4111-8111-111111111111";
const TEST_ORIGIN_SESSION_UUID = "22222222-2222-4222-8222-222222222222";

function runOrThrow(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status}):\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  }
  return r;
}

function testKeychainAndSafeMigration() {
  assert.ok(fs.existsSync(KC_HELPER), `MuseRelayKeychainHelper missing at ${KC_HELPER}`);
  const appDir = path.resolve(KC_HELPER, "..", "..", "..");
  runOrThrow("codesign", ["--verify", "--deep", "--strict", appDir]);

  for (const badCmd of ["get", "print", "dump", "export"]) {
    const bad = spawnSync(KC_HELPER, [badCmd], { encoding: "utf8" });
    assert.notEqual(bad.status, 0, `unexpectedly accepted '${badCmd}'`);
  }

  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-kc-state-"));
  const testSvc = `local.muse-notify-relay.sdk-token.test.suite-${process.pid}`;
  const dummyToken = "mgst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0";
  const dummyToken2 = "mgst_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB0";
  const dummyToken3 = "mgst_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC0";
  const env = {
    ...process.env,
    MUSE_KEYCHAIN_TEST_SERVICE: testSvc,
    MUSEGADGET_STATE_DIR: tmpState,
    MUSE_RELAY_STATE_DIR: tmpState,
  };
  delete env.MUSE_RELAY_SDK_TOKEN;
  delete env.MUSEGADGET_SDK_TOKEN;
  delete env.MUSE_RELAY_ENV_FILE;

  try {
    // 1. Safe migration: invalid legacy plaintext MUST NOT be deleted
    const plainFile = path.join(tmpState, "sdk_token");
    fs.writeFileSync(plainFile, "not-a-valid-token\n", { mode: 0o600 });
    const badMig = spawnSync(KC_HELPER, ["migrate-plaintext", "--json"], { env, encoding: "utf8" });
    assert.notEqual(badMig.status, 0);
    assert.equal(fs.existsSync(plainFile), true, "invalid plaintext must NOT be deleted on failed migration");

    // 2. Safe migration: valid legacy plaintext is imported into Keychain, verified, and THEN purged
    fs.writeFileSync(plainFile, dummyToken + "\n", { mode: 0o600 });
    const migRes = runOrThrow(KC_HELPER, ["migrate-plaintext", "--json"], { env });
    assert.ok(!migRes.stdout.includes(dummyToken), "migration output must NEVER contain token");
    const migJson = JSON.parse(migRes.stdout.trim());
    assert.equal(migJson.ok, true);
    assert.equal(migJson.migrated, true);
    assert.equal(migJson.plaintextPurged, true);
    assert.equal(fs.existsSync(plainFile), false, "plaintext should be purged AFTER Keychain read-back verified");

    // Verify migrated token is readable from default Keychain
    const stMigrated = JSON.parse(runOrThrow(KC_HELPER, ["status", "--json"], { env }).stdout.trim());
    assert.equal(stMigrated.hasSdkToken, true);
    assert.equal(stMigrated.source, "keychain_fd");
    assert.equal(stMigrated.keychainConfigured, true);

    // 3. Re-running build-keychain-helper.sh preserves existing signed app and Keychain readability
    runOrThrow("bash", [path.join(PROJECT_ROOT, "scripts", "build-keychain-helper.sh")]);
    const stAfterBuild = JSON.parse(runOrThrow(KC_HELPER, ["status", "--json"], { env }).stdout.trim());
    assert.equal(stAfterBuild.hasSdkToken, true);
    assert.equal(stAfterBuild.fingerprint, stMigrated.fingerprint);

    // 4. Direct `store` verifies read-back and purges any legacy plaintext
    fs.writeFileSync(plainFile, dummyToken + "\n", { mode: 0o600 });
    const storeRes = runOrThrow(KC_HELPER, ["store", "--from-stdin", "--json"], {
      input: dummyToken2 + "\n",
      env,
    });
    assert.ok(!storeRes.stdout.includes(dummyToken2));
    const storeJson = JSON.parse(storeRes.stdout.trim());
    assert.equal(storeJson.ok, true);
    assert.equal(storeJson.aclRestrictedToSelf, true);
    assert.equal(storeJson.verifiedReadBack, true);
    assert.equal(storeJson.plaintextPurged, true);

    // 5. Optional overrides: MUSE_RELAY_SDK_TOKEN env & opt-in 0600 env file override default Keychain
    const stEnv = JSON.parse(
      runOrThrow(KC_HELPER, ["status", "--json"], {
        env: { ...env, MUSE_RELAY_SDK_TOKEN: dummyToken3 },
      }).stdout.trim()
    );
    assert.equal(stEnv.source, "env");
    assert.equal(stEnv.hasSdkToken, true);
    assert.notEqual(stEnv.fingerprint, storeJson.fingerprint);

    const optEnvFile = path.join(tmpState, "opt.env");
    fs.writeFileSync(optEnvFile, `MUSE_RELAY_SDK_TOKEN=${dummyToken3}\n`, { mode: 0o600 });
    fs.chmodSync(optEnvFile, 0o600);
    const stFile = JSON.parse(
      runOrThrow(KC_HELPER, ["status", "--json"], {
        env: { ...env, MUSE_RELAY_ENV_FILE: optEnvFile },
      }).stdout.trim()
    );
    assert.equal(stFile.source, "env_file");
    assert.equal(stFile.hasSdkToken, true);

    // Open-perm env file (0644) is refused and falls back to default Keychain cleanly
    fs.chmodSync(optEnvFile, 0o644);
    const stOpen = JSON.parse(
      runOrThrow(KC_HELPER, ["status", "--json"], {
        env: { ...env, MUSE_RELAY_ENV_FILE: optEnvFile },
      }).stdout.trim()
    );
    assert.equal(stOpen.source, "keychain_fd");
    assert.ok(String(stOpen.problem || "").includes("600"));

    return {
      codesignStrict: true,
      aclRestrictedToSelf: storeJson.aclRestrictedToSelf,
      verifiedReadBack: storeJson.verifiedReadBack,
      safeLegacyMigrationVerified: true,
      persistsAcrossRebuildCheck: true,
      optionalEnvOverridesVerified: true,
      openPermEnvFileRejected: true,
    };
  } finally {
    spawnSync(KC_HELPER, ["delete", "--json"], { env, encoding: "utf8" });
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
}

function testRealExecServiceProcess() {
  const dummyToken = "mgst_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB0";
  const testSvc = `local.muse-notify-relay.sdk-token.test.exec-${process.pid}`;
  const results = {};

  for (const mode of ["keychain_fd", "env"]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `muse-relay-exec-${mode}-`));
    const stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(stateDir, { mode: 0o700, recursive: true });
    const notifySock = path.join(tmpDir, "notify-relay.sock");
    const env = {
      ...process.env,
      MUSEGADGET_STATE_DIR: stateDir,
      MUSE_RELAY_STATE_DIR: stateDir,
      MUSE_RELAY_SOCKET: notifySock,
      MUSE_RELAY_SESSION_ID: TEST_SESSION_UUID,
      MUSE_KEYCHAIN_TEST_SERVICE: mode === "keychain_fd" ? testSvc : `${testSvc}-empty`,
    };
    delete env.MUSE_RELAY_SDK_TOKEN;
    delete env.MUSEGADGET_SDK_TOKEN;
    delete env.MUSE_RELAY_ENV_FILE;

    if (mode === "keychain_fd") {
      runOrThrow(KC_HELPER, ["store", "--from-stdin", "--json"], { input: dummyToken + "\n", env });
    } else {
      env.MUSE_RELAY_SDK_TOKEN = dummyToken;
    }

    const child = spawn(KC_HELPER, ["exec-service"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderrLog = "";
    child.stderr.on("data", (d) => (stderrLog += d.toString("utf8")));

    try {
      const start = Date.now();
      while (Date.now() - start < 8000) {
        if (fs.existsSync(notifySock)) break;
        spawnSync("sleep", ["0.1"]);
      }
      assert.ok(fs.existsSync(notifySock), `exec-service (${mode}) did not bind ${notifySock}: ${stderrLog}`);

      const psOut = spawnSync("ps", ["-p", String(child.pid), "-o", "args="], { encoding: "utf8" }).stdout || "";
      assert.ok(!psOut.includes(dummyToken), `ps args leaked token in ${mode} mode`);
      assert.ok(psOut.includes("--sdk-token-fd"), `expected --sdk-token-fd in ps args: ${psOut}`);

      const stRaw = runOrThrow(
        PY,
        [
          "-c",
          `import socket; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(3); s.connect(${JSON.stringify(notifySock)}); s.sendall(b'{"op":"status"}\\n'); print(s.recv(65536).decode().strip()); s.close()`,
        ]
      ).stdout.trim();
      assert.ok(!stRaw.includes(dummyToken), `status response leaked token in ${mode} mode`);
      const st = JSON.parse(stRaw);
      assert.equal(st.ok, true);
      assert.equal(st.status.hasSdkToken, true);
      assert.equal(st.status.sdkTokenSource, mode);
      assert.equal(st.status.plaintextSdkTokenPresent, false);
      assert.ok(!stderrLog.includes(dummyToken), `stderr leaked token in ${mode} mode`);

      results[mode] = {
        hasSdkToken: st.status.hasSdkToken,
        sdkTokenSource: st.status.sdkTokenSource,
        tokenNotInPsOrLogs: true,
      };
    } finally {
      child.kill("SIGTERM");
      spawnSync("sleep", ["0.2"]);
      if (mode === "keychain_fd") {
        spawnSync(KC_HELPER, ["delete", "--json"], { env, encoding: "utf8" });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return results;
}

function testPythonServiceAndRelay() {
  const pyTestScript = `
import asyncio
import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, ${JSON.stringify(path.join(PROJECT_ROOT, "src"))})
from service import HealthOnlyExecutor, MuseRelayService, read_sdk_token_from_fd, format_fixed_notify_template
from unittest.mock import patch
from musegadget import identity as mg_identity
from musegadget.executor import Account
from notify_relay import NotifyRelayController, _verify_artifacts
from t3_dispatch_watch import watch_single_run

DUMMY_TOKEN = "mgst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0"

# 1. Verify pipe FD reading closes FD immediately and scrubs BOTH env vars
os.environ["MUSEGADGET_SDK_TOKEN"] = DUMMY_TOKEN
os.environ["MUSE_RELAY_SDK_TOKEN"] = DUMMY_TOKEN
os.environ["MUSE_RELAY_TOKEN_SOURCE"] = "keychain_fd"
r_fd, w_fd = os.pipe()
os.write(w_fd, (DUMMY_TOKEN + "\\n").encode("utf-8"))
os.close(w_fd)
tok, src, prob = read_sdk_token_from_fd(r_fd)
assert tok == DUMMY_TOKEN and src == "keychain_fd" and prob is None
assert "MUSEGADGET_SDK_TOKEN" not in os.environ
assert "MUSE_RELAY_SDK_TOKEN" not in os.environ
try:
    os.fstat(r_fd)
    raise AssertionError("token pipe fd was not closed after read")
except OSError:
    pass

# 1b. HealthOnlyExecutor blocks all remote shell/file commands
exe = HealthOnlyExecutor(Account.current())
specs = exe.specs()
assert "device.health" in specs
for blocked in ("system.run", "file.read", "file.write"):
    assert blocked not in specs
    res = asyncio.run(exe.run(blocked, {}))
    assert res["ok"] is False


class FakeLinkSession:
    def __init__(self):
        self.registered_at = time.monotonic()
        self.muse_name = "TestMuseAssistant"
        self.sent = []
        self.next_reply = None

    async def send_chat(self, message, session_id=None, device=None):
        await asyncio.sleep(0.01)
        self.sent.append({"message": message, "session_id": session_id, "device": device})
        if self.next_reply is not None:
            reply = self.next_reply
            self.next_reply = None
            return reply
        return {
            "ok": True,
            "status": 200,
            "response": {"ok": True, "result": {"message_id": f"user-msg-{len(self.sent)}"}},
        }


async def rpc_unix(sock_path: Path, payload: dict) -> dict:
    reader, writer = await asyncio.open_unix_connection(str(sock_path))
    writer.write((json.dumps(payload, ensure_ascii=False) + "\\n").encode("utf-8"))
    await writer.drain()
    line = await reader.readline()
    writer.close()
    await writer.wait_closed()
    return json.loads(line.decode("utf-8"))


async def run_async_tests():
    with tempfile.TemporaryDirectory(prefix="muse-relay-py-") as td:
        tmp = Path(td)
        state_dir = tmp / "state"
        state_dir.mkdir(mode=0o700)
        os.environ["MUSEGADGET_STATE_DIR"] = str(state_dir)
        notify_sock = tmp / "notify-relay.sock"

        ident = mg_identity.load_or_create()
        test_sid = ${JSON.stringify(TEST_SESSION_UUID)}
        origin_sid = ${JSON.stringify(TEST_ORIGIN_SESSION_UUID)}
        direct_ledger_file = tmp / "direct-routing-ledger.json"
        svc = MuseRelayService(
            identity=ident,
            executor=HealthOnlyExecutor(Account.current()),
            sdk_token=DUMMY_TOKEN,
            sdk_token_source="keychain_fd",
            display_name="MuseRelay-Test",
            notify_session_id=test_sid,
            notify_socket_path=notify_sock,
            ledger_path=direct_ledger_file,
        )
        fake_session = FakeLinkSession()
        svc._routable = lambda: fake_session

        notify_srv = await svc.serve_notify_relay(notify_sock)
        try:
            assert stat.S_IMODE(notify_sock.stat().st_mode) == 0o600

            st = await rpc_unix(notify_sock, {"op": "status"})
            assert st["ok"] is True
            assert st["status"]["hasSdkToken"] is True
            assert st["status"]["sdkTokenSource"] == "keychain_fd"
            assert DUMMY_TOKEN not in json.dumps(st)

            # Reject arbitrary text, subscribe_chat, and forbidden fields
            r1 = await rpc_unix(notify_sock, {"message": "arbitrary text", "session_id": "main"})
            assert r1["ok"] is False and r1["error"] == "operation_not_allowed_on_notify_relay"
            r2 = await rpc_unix(notify_sock, {"op": "subscribe_chat"})
            assert r2["ok"] is False
            r3 = await rpc_unix(notify_sock, {
                "op": "send_verified_event",
                "eventRefId": "evt-20261225-abcdef123456",
                "category": "完了",
                "dedupKey": "dk-1234567890abcdef",
                "session_id": "hijacked",
            })
            assert r3["ok"] is False and "forbidden_fields" in r3["error"]
            r3b = await rpc_unix(notify_sock, {
                "op": "send_verified_event",
                "eventRefId": "evt-20261225-abcdef123457",
                "category": "完了",
                "dedupKey": "dk-1234567890abcde0",
                "originSessionId": origin_sid,
            })
            assert r3b["ok"] is False and "forbidden_fields" in r3b["error"]
            r3c = await rpc_unix(notify_sock, {
                "op": "send_verified_event",
                "eventRefId": "evt-20261225-abcdef123458",
                "category": "完了",
                "dedupKey": "dk-1234567890abcde1",
                "sessionId": origin_sid,
            })
            assert r3c["ok"] is False and "forbidden_fields" in r3c["error"]

            # A syntactically valid unknown reference must never reach fallback.
            n_res = await rpc_unix(notify_sock, {
                "op": "send_verified_event",
                "eventRefId": "evt-20261225-112233445566",
                "category": "完了",
                "dedupKey": "dk-valid0001",
            })
            assert n_res["deliveryState"] == "unverified_ledger_event"
            assert not fake_session.sent

            # Direct originSessionId routing via trusted ledger (NO session field over socket)
            direct_work = tmp / "direct-work"
            direct_work.mkdir()
            direct_progress = direct_work / "PROGRESS.md"
            direct_progress.write_text("# Direct Routing\\nDone.\\n", encoding="utf-8")
            direct_t3 = {
                "threadId": "mcp:direct-thread-1",
                "latestRunId": "run:thread:mcp%3Adirect-thread-1:ordinal:1",
                "status": "completed",
                "providerInstanceId": "provider-direct",
                "model": "model-direct",
                "error": None,
            }
            loop = asyncio.get_running_loop()

            async def send_via_real_socket(ctrl_obj, **kwargs):
                return await asyncio.to_thread(ctrl_obj.verify_and_relay, **kwargs)

            direct_ctrl = NotifyRelayController(
                ledger_path=direct_ledger_file,
                notify_socket_path=notify_sock,
                t3_show_runner=lambda tid: dict(direct_t3),
            )
            # Invalid originSessionId is rejected at register-dispatch time
            bad_reg = direct_ctrl.register_dispatch(
                task_id="task-bad-origin",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:0",
                origin_session_id="not-a-uuid",
                work_dir=str(direct_work),
            )
            assert bad_reg["ok"] is False and bad_reg["error"] == "invalid_originSessionId"

            direct_ctrl.fallback_session = test_sid
            for sid, channel, error in [
                (test_sid, "cron:example", "reserved_fallback_session"),
                (origin_sid, "verify-live", "invalid_verify_dispatch"),
            ]:
                reg = direct_ctrl.register_dispatch(task_id="bad", thread_id="mcp:bad", run_id="bad",
                                                    origin_session_id=sid, origin_channel=channel)
                assert reg == {"ok": False, "error": error}
            # 1) Delivery to origin with only an external registered journal
            journal = tmp / "external-progress.md"
            ok_reg = direct_ctrl.register_dispatch(
                task_id="task-direct-origin",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:1",
                assigned_provider="provider-direct",
                assigned_model="model-direct",
                origin_channel="side-chat:direct-target",
                origin_session_id=origin_sid,
                work_dir=str(direct_work),
                progress_path=str(journal),
                revision="r1",
            )
            assert ok_reg["ok"] is True and ok_reg["dispatch"]["originSessionId"] == origin_sid
            journal.write_text("# Direct Routing\\nCompleted after dispatch.\\n", encoding="utf-8")
            direct_res = await send_via_real_socket(
                direct_ctrl,
                task_id="task-direct-origin",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:1",
            )
            assert direct_res["ok"] is True and direct_res["outcome"] == "sent_acked"
            assert direct_res["sessionId"] == origin_sid
            assert direct_res["routing"] == "origin_session"
            assert fake_session.sent[-1]["session_id"] == origin_sid
            lines = fake_session.sent[-1]["message"].splitlines()
            assert lines[0] == f"[MUSE-RELAY-EVENT] ref={direct_res['eventRefId']} status=完了"
            assert lines[1].startswith("task=task-direct-origin observedAt=") and "遅延" not in lines[1]
            shown_direct = direct_ctrl.show_event(direct_res["eventRefId"])
            assert shown_direct["ok"] is True
            evidence = shown_direct["event"]["artifactVerification"]
            assert evidence["evidenceOk"] and not evidence["progressWithinWorkDir"]
            assert shown_direct["event"]["dispatchSnapshot"]["originSessionId"] == origin_sid
            assert shown_direct["event"]["delivery"]["sessionId"] == origin_sid
            assert shown_direct["event"]["delivery"]["routing"] == "origin_session"

            # 2) Legacy ledger WITHOUT originSessionId -> falls back to fixed test_sid
            direct_t3["latestRunId"] = "run:thread:mcp%3Adirect-thread-1:ordinal:2"
            direct_t3["completedAt"] = "2020-01-01T00:00:00Z"
            fb_reg = direct_ctrl.register_dispatch(
                task_id="task-direct-fallback",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:2",
                assigned_provider="provider-direct",
                assigned_model="model-direct",
                origin_channel="main", origin_session_id=origin_sid,
                work_dir=str(direct_work),
                progress_path=str(direct_progress),
                revision="r1",
            )
            assert fb_reg["ok"]
            legacy = direct_ctrl.ledger.load()
            legacy["dispatches"][direct_t3["latestRunId"]]["originSessionId"] = None
            legacy["dispatches"][direct_t3["latestRunId"]].pop("originRequired")
            legacy["dispatches"][direct_t3["latestRunId"]]["dispatchedAt"] = "2019-12-31T23:59:50Z"
            direct_ctrl.ledger.save(legacy)
            direct_progress.write_text("# Direct Routing\\nFallback check.\\n", encoding="utf-8")
            os.utime(direct_progress, (1577836800, 1577836800))
            fb_res = await send_via_real_socket(
                direct_ctrl,
                task_id="task-direct-fallback",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:2",
            )
            assert fb_res["ok"] is True and fb_res["outcome"] == "sent_acked"
            assert fb_res["sessionId"] == test_sid
            assert fb_res["routing"] == "fallback_session"
            assert fake_session.sent[-1]["session_id"] == test_sid

            assert fake_session.sent[-1]["device"] is None
            assert fb_res["messageId"] == "user-msg-2"
            assert fb_res["httpStatus"] == 200
            matched = {"op": "send_verified_event", "eventRefId": fb_res["eventRefId"],
                       "category": "完了", "dedupKey": fb_res["dedupKey"]}
            for mismatch in ({"category": "停止"}, {"dedupKey": "dk-err00001"}):
                blocked = await rpc_unix(notify_sock, {**matched, **mismatch})
                assert blocked["deliveryState"] == "unverified_ledger_event"
            assert len(fake_session.sent) == 2
            assert (await rpc_unix(notify_sock, matched))["deliveryState"] == "unverified_ledger_event"
            assert fake_session.sent[-1]["message"].splitlines()[1] == "task=task-direct-fallback completedAt=2020-01-01T00:00:00Z 【遅延配達】"
            event = direct_ctrl.show_event(fb_res["eventRefId"])["event"]
            def render(seconds):
                return format_fixed_notify_template(fb_res["eventRefId"], "完了", event, 1577836800 + seconds)
            assert "遅延" not in render(599) and "遅延配達" in render(600)
            missing = {**event, "dedupTuple": {"terminalStatus": "completed_missing_evidence"}}
            for category in ("停止", "証拠未確認"):
                body = format_fixed_notify_template(fb_res["eventRefId"], category, missing, 1577836800)
                assert "status=証拠未確認" in body and "T3=completed" in body and "停止" not in body
            event["dispatchSnapshot"]["assignedProvider"] = "verify-probe"
            assert "【検証プローブ】 provider=verify-probe" in render(0)
            assert "遅延配達" in render(600) and "プローブ" in render(600)

            # Exercise the watchdog through the actual socket, without touching launchd.
            with patch("notify_relay.ensure_service") as probe:
                for reason, action in [("unloaded", "bootstrap"), ("socket_unresponsive", "kickstart")]:
                    before = len(fake_session.sent)
                    probe.return_value = {"state": "recovered", "reason": reason, "actions": [action]}
                    report = await asyncio.to_thread(direct_ctrl._check_service)
                    assert report["notice"] == "sent_acked", report
                    assert fake_session.sent[-1]["session_id"] == test_sid
                    assert fake_session.sent[-1]["message"] == f"[MUSE-RELAY-RECOVERY] 自動復旧 reason={reason} actions={action} recoveredAt={report['recoveredAt']}"
                    req = {"op": "send_recovery", "recoveryId": report["recoveryId"]}
                    for extra in ({}, {"session_id": origin_sid}, {"message": "inject"}, {"recoveryId": "a"*24}):
                        assert not (await rpc_unix(notify_sock, {**req, **extra}))["ok"]
                    probe.return_value = {"state": "healthy"}
                    await asyncio.to_thread(direct_ctrl._check_service)
                    assert len(fake_session.sent) == before + 1

                # An offline sweep leaves the notice available. Once send starts,
                # even a timeout and a replay of the same request must not resend.
                probe.return_value = {"state": "recovered", "reason": "unloaded", "actions": ["bootstrap"]}
                with patch.object(direct_ctrl, "socket_rpc", return_value={"deliveryState": "pending"}):
                    pending = await asyncio.to_thread(direct_ctrl._check_service)
                assert pending["notice"] == "pending"
                probe.return_value = {"state": "healthy"}
                with patch.object(fake_session, "send_chat", side_effect=asyncio.TimeoutError()) as send:
                    await asyncio.to_thread(direct_ctrl._check_service)
                    assert direct_ctrl.ledger.load()["serviceRecoveries"][-1]["notice"] == "send_unknown"
                    retry = await rpc_unix(notify_sock, {"op": "send_recovery", "recoveryId": pending["recoveryId"]})
                    assert not retry["ok"] and send.call_count == 1

            # 3) Corrupted non-UUID originSessionId in ledger fails closed (never falls back silently)
            direct_t3["latestRunId"] = "run:thread:mcp%3Adirect-thread-1:ordinal:3"
            direct_ctrl.register_dispatch(
                task_id="task-corrupt-origin", origin_session_id=origin_sid,
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:3",
                assigned_provider="provider-direct",
                assigned_model="model-direct",
                work_dir=str(direct_work),
                progress_path=str(direct_progress),
                revision="r1",
            )
            raw_ledger = json.loads(direct_ledger_file.read_text(encoding="utf-8"))
            raw_ledger["dispatches"]["run:thread:mcp%3Adirect-thread-1:ordinal:3"]["originSessionId"] = "corrupted-slug"
            direct_ledger_file.write_text(json.dumps(raw_ledger), encoding="utf-8")
            os.chmod(direct_ledger_file, 0o600)
            corrupt_res = await send_via_real_socket(
                direct_ctrl,
                task_id="task-corrupt-origin",
                thread_id="mcp:direct-thread-1",
                run_id="run:thread:mcp%3Adirect-thread-1:ordinal:3",
            )
            assert corrupt_res["ok"] is False and corrupt_res["outcome"] == "invalid_origin_session_id"

            # LinkSession HTTP 400 error details & status are surfaced transparently
            fake_session.next_reply = {
                "ok": False,
                "status": 400,
                "response": {"ok": False, "error": {"code": "invalid_params", "message": "invalid session_id"}},
            }
            pending = direct_ctrl.ledger.load()
            pending["events"][matched["dedupKey"]]["delivery"]["state"] = "pending_send"
            direct_ctrl.ledger.save(pending)
            n_err = await rpc_unix(notify_sock, matched)
            assert n_err["ok"] is False
            assert n_err["deliveryState"] == "rejected_by_muse"
            assert n_err["httpStatus"] == 400
            assert n_err["error"] == "invalid_params: invalid session_id"

            for reply, state in [({"ok": True, "status": 403}, "rejected_by_muse"),
                                 ({"status": 200}, "send_unknown")]:
                fake_session.next_reply = reply
                direct_ctrl.ledger.save(pending)
                assert (await rpc_unix(notify_sock, matched))["deliveryState"] == state
                assert (await rpc_unix(notify_sock, matched))["deliveryState"] == "unverified_ledger_event"

            # Fail-closed when notify_session_id is unset OR non-UUID slug
            svc_unset = MuseRelayService(identity=ident, executor=HealthOnlyExecutor(Account.current()), sdk_token=DUMMY_TOKEN, ledger_path=direct_ledger_file, notify_session_id="")
            svc_unset._routable = lambda: fake_session
            res_unset = await svc_unset._dispatch_notify_request(matched)
            assert res_unset["ok"] is False and res_unset["deliveryState"] == "blocked_no_session_id"

            svc_slug = MuseRelayService(identity=ident, executor=HealthOnlyExecutor(Account.current()), sdk_token=DUMMY_TOKEN, ledger_path=direct_ledger_file, notify_session_id="t3-lane-notify")
            svc_slug._routable = lambda: fake_session
            assert svc_slug.notify_session_id is None
            assert "UUID" in (svc_slug.notify_session_problem or "")
            res_slug = await svc_slug._dispatch_notify_request(matched)
            assert res_slug["ok"] is False and res_slug["deliveryState"] == "blocked_no_session_id"

            # NotifyRelayController + watch_single_run
            work_dir = tmp / "task-work"
            work_dir.mkdir()
            progress_file = work_dir / "PROGRESS.md"
            artifact_file = work_dir / "REPORT.md"
            ledger_file = tmp / "relay-ledger.json"

            t3_state = {
                "threadId": "mcp:thread-001",
                "latestRunId": "run:thread:mcp%3Athread-001:ordinal:1",
                "status": "running",
                "providerInstanceId": "provider-a",
                "model": "model-a",
                "error": None,
            }
            fake_clock = [time.time()]
            delivered_payloads = []
            rpc_mode = {"mode": "ok"}

            def mock_sync_rpc(sock_p, payload, timeout_s):
                if payload.get("op") == "relay_status":
                    return {"ok": True, "relay": {"connected": rpc_mode["mode"] == "ok"}}
                assert set(payload.keys()) == {"op", "eventRefId", "category", "dedupKey"}
                if rpc_mode["mode"] == "ok":
                    delivered_payloads.append(payload)
                    return {"ok": True, "deliveryState": "sent_acked", "httpStatus": 200, "sessionId": test_sid, "messageId": f"msg-{len(delivered_payloads)}"}
                if rpc_mode["mode"] == "send_unknown":
                    return {"ok": False, "deliveryState": "send_unknown", "error": "ack timeout"}
                if rpc_mode["mode"] == "http_400":
                    return {"ok": False, "deliveryState": "rejected_by_muse", "httpStatus": 400, "sessionId": test_sid, "error": "invalid_params: invalid session_id"}
                if rpc_mode["mode"] == "http_503":
                    return {"ok": False, "deliveryState": "rejected_by_muse", "httpStatus": 503, "sessionId": test_sid, "error": "service_unavailable"}
                return {"ok": False, "deliveryState": "not_connected", "error": "not connected"}

            ctrl = NotifyRelayController(
                ledger_path=ledger_file,
                notify_socket_path=notify_sock,
                max_retry_attempts=3,
                retry_base_sec=5,
                t3_show_runner=lambda tid: dict(t3_state),
                socket_rpc=mock_sync_rpc,
                clock=lambda: fake_clock[0],
            )
            assert ctrl.register_dispatch(
                origin_session_id=origin_sid,
                task_id="task-sample-01",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:1",
                assigned_provider="provider-a",
                assigned_model="model-a",
                work_dir=str(work_dir),
                progress_path=str(progress_file),
                revision="r1",
            )["ok"] is True

            dry = ctrl.reconcile_once(dry_run=True)
            assert dry["ok"] is True and dry["dryRun"] is True and dry["activeDispatchesCount"] == 1

            progress_file.write_text("# Progress\\nCompleted.\\n", encoding="utf-8")
            artifact_file.write_text("# Report\\nDone.\\n", encoding="utf-8")

            sub_running = ctrl.submit_candidate(
                task_id="task-sample-01",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:1",
                claimed_status="completed",
                progress_path=str(progress_file),
                artifacts=[str(artifact_file), "/etc/passwd"],
                revision="r1",
            )
            assert sub_running["outcome"] == "deferred_still_running" and len(delivered_payloads) == 0

            def sleep_and_complete(_sec):
                t3_state["status"] = "completed"

            watch_res = watch_single_run(
                task_id="task-sample-01",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:1",
                max_sec=30,
                ctrl=ctrl,
                sleep_fn=sleep_and_complete,
            )
            assert watch_res["ok"] is True and watch_res["outcome"] == "sent_acked"
            assert len(delivered_payloads) == 1
            evt_ref = watch_res["eventRefId"]
            shown = ctrl.show_event(evt_ref)
            assert shown["ok"] is True and "/etc/passwd" in shown["event"]["artifactVerification"]["rejectedOutsideWorkDir"]

            dup = ctrl.submit_candidate(
                task_id="task-sample-01",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:1",
                claimed_status="completed",
                progress_path=str(progress_file),
                revision="r1",
            )
            assert dup["outcome"] == "duplicate_suppressed" and len(delivered_payloads) == 1
            assert ctrl.mark_inspected(evt_ref, "ok")["ok"] is True

            # Superseded & false completion override
            ctrl.register_dispatch(
                origin_session_id=origin_sid,
                task_id="task-sample-01",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:2",
                assigned_provider="provider-a",
                assigned_model="model-a",
                work_dir=str(work_dir),
                progress_path=str(progress_file),
                revision="r2",
            )
            stale = ctrl.submit_candidate(task_id="task-sample-01", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:1", claimed_status="completed")
            assert stale["ok"] is False and stale["error"] == "superseded_run"

            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:2"
            t3_state["status"] = "failed"
            false_claim = ctrl.submit_candidate(task_id="task-sample-01", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:2", claimed_status="completed", revision="r2")
            assert false_claim["category"] == "失敗"

            # Missing evidence downgrade
            empty_dir = tmp / "empty-work"
            empty_dir.mkdir()
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:3"
            t3_state["status"] = "completed"
            ctrl.register_dispatch(origin_session_id=origin_sid, task_id="task-no-ev", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:3", assigned_provider="provider-a", assigned_model="model-a", work_dir=str(empty_dir), revision="r1")
            no_ev = ctrl.verify_and_relay(task_id="task-no-ev", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:3")
            assert no_ev["category"] == "証拠未確認"
            assert ctrl.show_event(no_ev["eventRefId"])["event"]["dedupTuple"]["terminalStatus"] == "completed_missing_evidence"

            external = tmp.resolve() / "shared-progress.md"
            external.write_text("done")
            other = tmp / "unregistered.txt"
            other.write_text("unrelated")
            record = dict(workDir=str(empty_dir), progressPath=str(external),
                          dispatchedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
            check = _verify_artifacts(record, progress_override=str(other))
            assert check["evidenceOk"] and not check["progressWithinWorkDir"]
            assert check["progressPath"] == str(external)
            later = time.time() + 120
            os.utime(external, (later, later))
            assert not _verify_artifacts(record, completed_at=record["dispatchedAt"])["evidenceOk"]
            old = time.time() - 3600
            os.utime(external, (old, old))
            assert not _verify_artifacts(record, declared_artifacts=[str(other)])["evidenceOk"]
            record["expectedArtifacts"] = [str(external)]
            record["progressPath"] = ""
            def verify_external():
                return _verify_artifacts(record, declared_artifacts=[str(external)],
                                         expected_artifacts=record["expectedArtifacts"])["evidenceOk"]
            assert not verify_external()
            external.write_text("updated")
            assert verify_external()
            external.unlink()
            external.symlink_to(other)
            assert not verify_external()
            record["progressPath"] = str(external)
            assert not _verify_artifacts(record)["evidenceOk"]

            # send_unknown non-resend + confirm_undelivered
            rpc_mode["mode"] = "send_unknown"
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:4"
            ctrl.register_dispatch(origin_session_id=origin_sid, task_id="task-timeout", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:4", assigned_provider="provider-a", assigned_model="model-a", work_dir=str(work_dir), progress_path=str(progress_file), revision="r1")
            unk = ctrl.verify_and_relay(task_id="task-timeout", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:4")
            assert unk["outcome"] == "send_unknown"
            assert ctrl.verify_and_relay(task_id="task-timeout", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:4")["outcome"] == "send_unknown_requires_history_check"
            rpc_mode["mode"] = "ok"
            assert ctrl.confirm_undelivered(unk["eventRefId"])["ok"] is True
            assert ctrl.verify_and_relay(task_id="task-timeout", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:4")["outcome"] == "sent_acked"

            # Bounded 3 retries -> pending_watchdog_recovery
            rpc_mode["mode"] = "http_503"
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:5"
            ctrl.register_dispatch(origin_session_id=origin_sid, task_id="task-offline", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:5", assigned_provider="provider-a", assigned_model="model-a", work_dir=str(work_dir), progress_path=str(progress_file), revision="r1")
            assert ctrl.verify_and_relay(task_id="task-offline", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:5")["outcome"] == "retry_waiting"
            fake_clock[0] += 10
            assert ctrl.verify_and_relay(task_id="task-offline", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:5")["outcome"] == "retry_waiting"
            fake_clock[0] += 30
            assert ctrl.verify_and_relay(task_id="task-offline", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:5")["outcome"] == "pending_watchdog_recovery"

            exhausted = ctrl.verify_and_relay(task_id="task-offline", thread_id="mcp:thread-001", run_id=t3_state["latestRunId"])
            assert exhausted["outcome"] == "retry_exhausted_pending_watchdog"
            recovered = ctrl.confirm_undelivered(exhausted["eventRefId"])["delivery"]
            assert recovered["attempts"] == 3 and recovered["maxAttempts"] == 4
            assert not ctrl.confirm_undelivered(exhausted["eventRefId"])["ok"]
            rpc_mode["mode"] = "ok"
            assert ctrl.verify_and_relay(task_id="task-offline", thread_id="mcp:thread-001",
                run_id=t3_state["latestRunId"])["outcome"] == "sent_acked"

            # Permanent 4xx rejection stops immediately without retry_waiting
            rpc_mode["mode"] = "http_400"
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:6"
            ctrl.register_dispatch(origin_session_id=origin_sid, task_id="task-bad-session", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:6", assigned_provider="provider-a", assigned_model="model-a", work_dir=str(work_dir), progress_path=str(progress_file), revision="r1")
            perm = ctrl.verify_and_relay(task_id="task-bad-session", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:6")
            assert perm["ok"] is False and perm["outcome"] == "rejected_permanent"
            assert perm["httpStatus"] == 400 and perm["error"] == "invalid_params: invalid session_id"
            assert perm["nextRetryAt"] is None
            perm_again = ctrl.verify_and_relay(task_id="task-bad-session", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:6")
            assert perm_again["ok"] is False and perm_again["outcome"] == "rejected_permanent"

            # Transient 5xx rejection remains retryable
            rpc_mode["mode"] = "http_503"
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:7"
            ctrl.register_dispatch(origin_session_id=origin_sid, task_id="task-503", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:7", assigned_provider="provider-a", assigned_model="model-a", work_dir=str(work_dir), progress_path=str(progress_file), revision="r1")
            s503 = ctrl.verify_and_relay(task_id="task-503", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:7")
            assert s503["ok"] is False and s503["outcome"] == "retry_waiting" and s503["httpStatus"] == 503

            # Dispatch-declared expectedArtifacts: updated artifact satisfies evidence; stale pre-existing does not
            rpc_mode["mode"] = "ok"
            art_dir = tmp / "expected-art-work"
            art_dir.mkdir()
            stale_art = art_dir / "stale.txt"
            stale_art.write_text("old\\n", encoding="utf-8")
            old_ts = time.time() - 3600
            os.utime(stale_art, (old_ts, old_ts))
            t3_state["latestRunId"] = "run:thread:mcp%3Athread-001:ordinal:8"
            t3_state["status"] = "completed"
            ctrl.register_dispatch(
                origin_session_id=origin_sid,
                task_id="task-exp-stale",
                thread_id="mcp:thread-001",
                run_id="run:thread:mcp%3Athread-001:ordinal:8",
                assigned_provider="provider-a",
                assigned_model="model-a",
                origin_channel="side-chat:origin-alpha",
                work_dir=str(art_dir),
                expected_artifacts=[str(stale_art)],
                revision="r1",
            )
            stale_res = ctrl.verify_and_relay(task_id="task-exp-stale", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:8")
            assert stale_res["ok"] is True and stale_res["category"] == "証拠未確認"
            # Updating the expected artifact later lets reconcile deliver final 完了
            stale_art.write_text("updated\\n", encoding="utf-8")
            rec_dry = ctrl.reconcile_once(dry_run=True)
            checked_runs = {d["runId"] for d in rec_dry["checkedDispatches"]}
            # Already-delivered final run (ordinal:1) is excluded from reconcile, downgraded ordinal:8 is included
            assert "run:thread:mcp%3Athread-001:ordinal:1" not in checked_runs
            assert "run:thread:mcp%3Athread-001:ordinal:8" in checked_runs
            fresh_res = ctrl.verify_and_relay(declared_artifacts=["/etc/passwd"], task_id="task-exp-stale", thread_id="mcp:thread-001", run_id="run:thread:mcp%3Athread-001:ordinal:8")
            assert fresh_res["ok"] is True and fresh_res["category"] == "完了"
            shown_exp = ctrl.show_event(fresh_res["eventRefId"])
            assert shown_exp["event"]["dispatchSnapshot"]["originChannel"] == "side-chat:origin-alpha"
            assert any(p.endswith("/etc/passwd") for p in shown_exp["event"]["artifactVerification"]["rejectedOutsideWorkDir"])

            # Non-terminal waiting/needs_input must NOT emit events; waiting -> completed produces ONLY 1 完了 event
            wait_run_id = "run:thread:mcp%3Athread-001:ordinal:9"
            t3_state["latestRunId"] = wait_run_id
            t3_state["status"] = "waiting"
            assert ctrl.register_dispatch(
                origin_session_id=origin_sid,
                task_id="task-waiting-to-completed",
                thread_id="mcp:thread-001",
                run_id=wait_run_id,
                assigned_provider="provider-a",
                assigned_model="model-a",
                work_dir=str(work_dir),
                progress_path=str(progress_file),
                revision="r1",
            )["ok"] is True
            delivered_before_wait = len(delivered_payloads)

            res_waiting = ctrl.verify_and_relay(task_id="task-waiting-to-completed", thread_id="mcp:thread-001", run_id=wait_run_id)
            assert res_waiting["ok"] is True and res_waiting["outcome"] == "deferred_still_running" and res_waiting["t3Status"] == "waiting"
            t3_state["status"] = "needs_input"
            res_needs_input = ctrl.verify_and_relay(task_id="task-waiting-to-completed", thread_id="mcp:thread-001", run_id=wait_run_id)
            assert res_needs_input["ok"] is True and res_needs_input["outcome"] == "deferred_still_running" and res_needs_input["t3Status"] == "needs_input"
            assert len(delivered_payloads) == delivered_before_wait
            ledger_during_wait = json.loads(ledger_file.read_text(encoding="utf-8"))
            wait_events_before = [ev for ev in ledger_during_wait["events"].values() if ev["dispatchSnapshot"]["runId"] == wait_run_id]
            assert len(wait_events_before) == 0, f"expected 0 events while waiting, got {wait_events_before}"

            progress_file.write_text("# Progress\\nCompleted after waiting.\\n", encoding="utf-8")
            wait_seq = iter(["waiting", "running", "waiting", "completed"])
            t3_state["status"] = "running"

            def advance_wait_seq(_sec):
                t3_state["status"] = next(wait_seq)

            wait_watch_res = watch_single_run(
                task_id="task-waiting-to-completed",
                thread_id="mcp:thread-001",
                run_id=wait_run_id,
                max_sec=60,
                ctrl=ctrl,
                sleep_fn=advance_wait_seq,
            )
            assert wait_watch_res["ok"] is True and wait_watch_res["outcome"] == "sent_acked" and wait_watch_res["category"] == "完了"
            assert len(delivered_payloads) == delivered_before_wait + 1
            assert delivered_payloads[-1]["category"] == "完了"
            ledger_after_wait = json.loads(ledger_file.read_text(encoding="utf-8"))
            wait_events_after = [ev for ev in ledger_after_wait["events"].values() if ev["dispatchSnapshot"]["runId"] == wait_run_id]
            assert len(wait_events_after) == 1
            assert wait_events_after[0]["category"] == "完了"
            assert wait_events_after[0]["dedupTuple"]["terminalStatus"] == "completed"

            # Legacy misclassified waiting (停止/sent_acked) event in ledger must NOT suppress subsequent completed (完了)
            legacy_run_id = "run:thread:mcp%3Athread-001:ordinal:10"
            t3_state["latestRunId"] = legacy_run_id
            t3_state["status"] = "waiting"
            assert ctrl.register_dispatch(
                origin_session_id=origin_sid,
                task_id="task-legacy-waiting",
                thread_id="mcp:thread-001",
                run_id=legacy_run_id,
                assigned_provider="provider-a",
                assigned_model="model-a",
                work_dir=str(work_dir),
                progress_path=str(progress_file),
                revision="r1",
            )["ok"] is True
            # Inject a legacy sent_acked waiting event + a legacy retry_waiting waiting event into the ledger
            raw_l = json.loads(ledger_file.read_text(encoding="utf-8"))
            legacy_dk = "dk-legacy-waiting-sent01"
            legacy_ref = "evt-20261228174726-legacy000001"
            raw_l["events"][legacy_dk] = {
                "eventRefId": legacy_ref,
                "dedupKey": legacy_dk,
                "dedupTuple": {"taskId": "task-legacy-waiting", "runId": legacy_run_id, "terminalStatus": "waiting", "revision": "r1"},
                "category": "停止",
                "evidenceDowngrade": False,
                "laneClaimMismatch": False,
                "claimedStatus": None,
                "candidateSource": "dispatch_watcher",
                "createdAt": "2026-12-28T17:47:26Z",
                "t3Verification": {"threadId": "mcp:thread-001", "latestRunId": legacy_run_id, "status": "waiting"},
                "artifactVerification": {"evidenceOk": True},
                "dispatchSnapshot": dict(raw_l["dispatches"][legacy_run_id]),
                "delivery": {"state": "sent_acked", "attempts": 1, "maxAttempts": 3, "nextRetryAt": None, "lastError": None, "lastHttpStatus": 200, "sentAt": "2026-12-28T17:47:27Z", "sessionId": test_sid, "routing": "fallback_session", "museMessageId": "legacy-msg-1"},
                "inspection": {"inspected": False, "inspectedAt": None, "inspectorNote": None},
            }
            raw_l["eventByRef"][legacy_ref] = legacy_dk
            stale_wait_dk = "dk-legacy-waiting-retry1"
            stale_wait_ref = "evt-20261228174726-legacy000002"
            raw_l["events"][stale_wait_dk] = {
                "eventRefId": stale_wait_ref,
                "dedupKey": stale_wait_dk,
                "dedupTuple": {"taskId": "task-legacy-waiting", "runId": legacy_run_id, "terminalStatus": "waiting", "revision": "r1"},
                "category": "停止",
                "evidenceDowngrade": False,
                "laneClaimMismatch": False,
                "claimedStatus": None,
                "candidateSource": "dispatch_watcher",
                "createdAt": "2026-12-28T17:47:26Z",
                "t3Verification": {"threadId": "mcp:thread-001", "latestRunId": legacy_run_id, "status": "waiting"},
                "artifactVerification": {"evidenceOk": True},
                "dispatchSnapshot": dict(raw_l["dispatches"][legacy_run_id]),
                "delivery": {"state": "retry_waiting", "attempts": 1, "maxAttempts": 3, "nextRetryAt": 0, "lastError": "transient", "lastHttpStatus": None, "sentAt": None, "sessionId": None, "routing": None, "museMessageId": None},
                "inspection": {"inspected": False, "inspectedAt": None, "inspectorNote": None},
            }
            raw_l["eventByRef"][stale_wait_ref] = stale_wait_dk
            ledger_file.write_text(json.dumps(raw_l), encoding="utf-8")
            os.chmod(ledger_file, 0o600)

            rec_legacy_dry = ctrl.reconcile_once(dry_run=True)
            assert legacy_run_id in {d["runId"] for d in rec_legacy_dry["checkedDispatches"]}, "legacy waiting event must not exclude run from reconcile"
            assert stale_wait_ref not in {e["eventRefId"] for e in rec_legacy_dry["retriedEvents"]}, "stale waiting event must not be retried by reconcile"

            # When the run truly completes later, reconcile fires the new 完了 event
            t3_state["status"] = "completed"
            progress_file.write_text("# Progress\\nTruly completed after legacy waiting.\\n", encoding="utf-8")
            delivered_before_legacy_done = len(delivered_payloads)
            rec_legacy_run = ctrl.reconcile_once(dry_run=False)
            assert rec_legacy_run["ok"] is True
            legacy_check = [d for d in rec_legacy_run["checkedDispatches"] if d["runId"] == legacy_run_id]
            assert len(legacy_check) == 1 and legacy_check[0]["outcome"] == "sent_acked"
            assert len(delivered_payloads) == delivered_before_legacy_done + 1
            assert delivered_payloads[-1]["category"] == "完了"
            # After 完了 is sent_acked, reconcile excludes the run
            rec_legacy_after = ctrl.reconcile_once(dry_run=True)
            assert legacy_run_id not in {d["runId"] for d in rec_legacy_after["checkedDispatches"]}

            # An unregistered claim cannot create a candidate or delivery. Only the
            # watcher/reconciler may advance an existing assignment to a newer ordinal.
            state = dict(t3_state, status="waiting")
            calls = []
            follow = NotifyRelayController(
                ledger_path=tmp / "follow.json", t3_show_runner=lambda tid: dict(state),
                socket_rpc=lambda *args: calls.append(args) or {"ok": True, "deliveryState": "sent_acked"})
            old = "run:thread:mcp%3Athread-001:ordinal:1"
            new = old[:-1] + "2"
            fields = dict(task_id="follow", thread_id="mcp:thread-001", run_id=old)
            assert follow.submit_candidate(**fields, claimed_status="completed")["error"] == "unregistered_dispatch"
            assert not follow.ledger.load()["events"] and not follow.ledger.load()["candidates"] and not calls
            broken_path = tmp / "broken.json"
            broken_path.write_text("{")
            try:
                NotifyRelayController(ledger_path=broken_path).register_dispatch(**fields, origin_session_id=origin_sid)
                raise AssertionError("corrupt ledger was overwritten")
            except ValueError:
                assert broken_path.read_text() == "{"
            original = follow.register_dispatch(**fields, origin_session_id=origin_sid,
                assigned_provider=state["providerInstanceId"], assigned_model=state["model"],
                work_dir=str(work_dir), expected_artifacts=[str(artifact_file)])["dispatch"]
            state["latestRunId"] = new
            assert follow.submit_candidate(**fields, claimed_status="completed")["error"] == "run_id_not_latest"
            for bad in (old[:-1] + "0", new.replace("001", "002"), "unexpected"):
                state["latestRunId"] = bad
                assert follow.verify_and_relay(**fields)["error"] == "run_id_not_latest"
            state["latestRunId"] = new
            assert follow.reconcile_once()["checkedDispatches"][0]["outcome"] == "deferred_still_running"
            assert not calls
            data = follow.ledger.load()
            assert data["dispatches"][old]["supersededBy"] == new and data["latestTaskRun"]["follow"] == new
            for key in ("originSessionId", "revision", "expectedArtifacts", "dispatchedAt"):
                assert data["dispatches"][new][key] == original[key]
            progress_file.write_text("done")
            artifact_file.write_text("done")
            state["status"] = "completed"
            row = follow.reconcile_once()["checkedDispatches"][0]
            assert row["runId"] == new and row["outcome"] == "sent_acked"
            event = follow.show_event(row["eventRefId"])["event"]
            assert event["category"] == "完了" and event["dispatchSnapshot"]["continuedFrom"] == old
            assert not follow.reconcile_once()["checkedDispatches"] and len(calls) == 1

            # A terminal successor already present at the first poll is verified
            # in that poll, and an explicit assignment always wins.
            later = new[:-1] + "4"
            state["latestRunId"] = later
            instant = NotifyRelayController(ledger_path=tmp / "instant.json",
                t3_show_runner=lambda tid: dict(state), socket_rpc=follow.socket_rpc)
            instant.register_dispatch(**fields, origin_session_id=origin_sid, work_dir=str(work_dir))
            progress_file.write_text("final")
            row = instant.reconcile_once()["checkedDispatches"][0]
            assert row["runId"] == later and row["outcome"] == "sent_acked"
            assert instant.show_event(row["eventRefId"])["event"]["category"] == "完了"
            conflict = NotifyRelayController(ledger_path=tmp / "conflict.json",
                t3_show_runner=lambda tid: dict(state), socket_rpc=follow.socket_rpc)
            conflict.register_dispatch(origin_session_id=origin_sid, **fields)
            conflict.register_dispatch(origin_session_id=origin_sid, task_id="different", thread_id=state["threadId"], run_id=later)
            assert conflict.verify_and_relay(**fields)["error"] == "run_id_not_latest"
            assert conflict.ledger.load()["dispatches"][later]["taskId"] == "different"
            pending = conflict.reconcile_once(dry_run=True)["checkedDispatches"]
            assert [row["runId"] for row in pending] == [later]
            assert len(calls) == 2

            print(json.dumps({
                "ok": True,
                "healthOnlyExecutorVerified": True,
                "restrictedRelayRejectsArbitrary": True,
                "failClosedNoSessionId": True,
                "independentVerificationPassed": True,
                "dedupAndRetryPassed": True,
                "deliveredCount": len(delivered_payloads),
            }))
        finally:
            notify_srv.close()
            await notify_srv.wait_closed()

asyncio.run(run_async_tests())
`;

  runOrThrow(PY, [path.join(PROJECT_ROOT, "scripts", "test-recovery.py")]);
  const res = runOrThrow(PY, ["-c", pyTestScript]);
  return JSON.parse(res.stdout.trim());
}

function testBundledSkillAndLaneCli() {
  const bundledSkill = path.join(PROJECT_ROOT, "skills", "lane-completion-notify", "SKILL.md");
  assert.ok(fs.existsSync(bundledSkill), `Bundled skill missing: ${bundledSkill}`);
  const skillText = fs.readFileSync(bundledSkill, "utf8");

  const forbidden = [
    "mgst_",
    "sdk_token",
    "pairing.json",
    "notify-relay.sock",
    "Keychain",
    "find-generic-password",
    "send-user-msg",
    "send_chat",
    "muse-relay setup",
    "t3-lane-notify",
  ];
  for (const term of forbidden) {
    assert.ok(!skillText.includes(term), `Bundled SKILL.md must NOT contain forbidden term: ${term}`);
  }
  assert.ok(skillText.includes("PROGRESS.md"));
  assert.ok(skillText.includes("lane-notify submit"));

  const laneNotifyBin = path.join(PROJECT_ROOT, "bin", "lane-notify");
  const badSub = spawnSync(laneNotifyBin, ["register-dispatch"], { encoding: "utf8" });
  assert.equal(badSub.status, 2);
  const badSessionFlag = spawnSync(
    laneNotifyBin,
    [
      "submit",
      "--task-id",
      "t1",
      "--thread-id",
      "mcp:1",
      "--run-id",
      "r1",
      "--status",
      "completed",
      "--origin-session-id",
      TEST_ORIGIN_SESSION_UUID,
    ],
    { encoding: "utf8" }
  );
  assert.equal(badSessionFlag.status, 2, "lane-notify submit must reject --origin-session-id");
  const helpOut = runOrThrow(laneNotifyBin, ["--help"]);
  for (const term of ["mgst_", "sdk_token", "pairing.json", "notify-relay.sock"]) {
    assert.ok(!helpOut.stdout.includes(term));
  }

  return {
    bundledSkill: path.relative(PROJECT_ROOT, bundledSkill),
    forbiddenTermsChecked: forbidden.length,
    laneNotifyRestrictedToSubmit: true,
  };
}

function testFreshEnvironment() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-fresh-home-"));
  const freshBinDir = path.join(tmpHome, "bin");
  const freshSkillDir = path.join(tmpHome, "skills");
  const freshEnv = {
    ...process.env,
    HOME: tmpHome,
    MUSE_RELAY_IGNORE_LOCAL_CONFIG: "1",
  };
  delete freshEnv.MUSE_RELAY_CONFIG;
  delete freshEnv.MUSE_RELAY_SESSION_ID;
  delete freshEnv.MUSE_RELAY_STATE_DIR;
  delete freshEnv.MUSE_RELAY_SOCKET;
  delete freshEnv.MUSE_RELAY_LEDGER;

  try {
    const cfgCheck = runOrThrow(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          import { loadConfig } from "./src/config.mjs";
          const c = loadConfig();
          assert.equal(c.displayName, "MuseRelay-Mac");
          assert.equal(c.notifyRelay.sessionId, "");
          assert.equal(c.resolved.keychainService, "local.muse-notify-relay.sdk-token");
          assert.equal(c.resolved.sdkTokenEnvFile, "");
          console.log(JSON.stringify({ ok: true, displayName: c.displayName, sessionId: c.notifyRelay.sessionId }));
        `,
      ],
      { cwd: PROJECT_ROOT, env: freshEnv }
    );
    const cfgOut = JSON.parse(cfgCheck.stdout.trim());

    const recFresh = JSON.parse(
      runOrThrow(path.join(PROJECT_ROOT, "bin", "t3-lane-relay"), ["reconcile", "--dry-run"], { env: freshEnv }).stdout.trim()
    );
    assert.equal(recFresh.ok, true);
    assert.equal(recFresh.dryRun, true);

    const setupHelp = runOrThrow(path.join(PROJECT_ROOT, "bin", "muse-relay"), ["setup", "--help"], { env: freshEnv });
    assert.ok(setupHelp.stdout.includes("--notify-session"));

    const verifyHelp = runOrThrow(path.join(PROJECT_ROOT, "bin", "muse-relay"), ["verify", "--help"], { env: freshEnv });
    assert.ok(verifyHelp.stdout.includes("--wait-for-pairing"));

    const setupDry = JSON.parse(
      runOrThrow(path.join(PROJECT_ROOT, "bin", "muse-relay"), ["setup", "--dry-run", "--json"], { env: freshEnv }).stdout.trim()
    );
    assert.equal(setupDry.ok, true);
    assert.equal(setupDry.plan.notifySessionId, "");
    assert.equal(setupDry.plan.willAutoGenerateSessionId, true);

    const badSession = spawnSync(
      path.join(PROJECT_ROOT, "bin", "muse-relay"),
      ["setup", "--notify-session", "not-a-uuid", "--skip-token", "--skip-pair", "--skip-verify"],
      { env: freshEnv, encoding: "utf8" }
    );
    assert.notEqual(badSession.status, 0, "setup must reject non-UUID --notify-session");

    runOrThrow(
      "bash",
      [
        path.join(PROJECT_ROOT, "scripts", "install.sh"),
        "--bin-dir",
        freshBinDir,
        "--skill-dir",
        freshSkillDir,
        "--no-venv",
        "--no-build",
        "--no-launchd",
      ],
      { env: freshEnv }
    );
    for (const cmd of ["muse-relay", "lane-notify", "t3-lane-relay", "t3-dispatch-watch", "t3-dispatch"]) {
      assert.ok(fs.existsSync(path.join(freshBinDir, cmd)), `missing installed CLI: ${cmd}`);
    }
    assert.ok(fs.existsSync(path.join(freshSkillDir, "lane-completion-notify", "SKILL.md")));

    return {
      freshConfig: cfgOut,
      reconcileDryRunOk: recFresh.ok,
      setupDryRunOk: setupDry.ok,
      installerLinksOk: true,
    };
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function testStep4WaitAndLiveVerifier() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-step4-sim-"));
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { mode: 0o700, recursive: true });
  const notifySock = path.join(tmpDir, "notify-relay.sock");
  const ledgerPath = path.join(tmpDir, "relay-ledger.json");
  const reportPath = path.join(tmpDir, "step4-report.json");
  const mockT3 = path.join(tmpDir, "t3");
  fs.writeFileSync(mockT3, "#!/usr/bin/env bash\necho 't3 v0.0.0-mock'\n", { mode: 0o755 });

  const serverScript = `
import asyncio, os, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(PROJECT_ROOT, "src"))})
from service import HealthOnlyExecutor, MuseRelayService
from musegadget import identity as mg_identity
from musegadget.executor import Account

os.environ["MUSEGADGET_STATE_DIR"] = ${JSON.stringify(stateDir)}
DUMMY_TOKEN = "mgst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0"

class MockSession:
    def __init__(self):
        self.muse_name = "FreshEnvMuse"
        self.sent = []
    async def send_chat(self, message, session_id=None, device=None):
        self.sent.append({"message": message, "session_id": session_id, "device": device})
        return {"ok": True, "status": 200, "response": {"ok": True, "result": {"message_id": f"live-msg-{len(self.sent)}"}}}

async def main():
    ident = mg_identity.load_or_create()
    svc = MuseRelayService(
        identity=ident,
        executor=HealthOnlyExecutor(Account.current()),
        sdk_token=DUMMY_TOKEN,
        sdk_token_source="keychain_fd",
        display_name="MuseRelay-Mac",
        notify_session_id=${JSON.stringify(TEST_SESSION_UUID)},
        notify_socket_path=Path(${JSON.stringify(notifySock)}),
        ledger_path=Path(${JSON.stringify(ledgerPath)}),
    )
    sess = MockSession()
    ready = {"connected": False}
    svc._routable = lambda: sess if ready["connected"] else None

    orig = svc._status_payload
    def patched():
        st = orig()
        if ready["connected"]:
            st["paired"] = True
            st["pairingProblem"] = None
            st["connected"] = True
            st["state"] = "connected"
            st["museName"] = sess.muse_name
        return st
    svc._status_payload = patched

    n_srv = await svc.serve_notify_relay(Path(${JSON.stringify(notifySock)}))
    await asyncio.sleep(1.2)
    ready["connected"] = True
    try:
        await asyncio.sleep(20.0)
    finally:
        n_srv.close()

asyncio.run(main())
`;

  const srv = spawn(PY, ["-c", serverScript], { stdio: ["ignore", "pipe", "pipe"] });
  try {
    const start = Date.now();
    while (Date.now() - start < 5000) {
      if (fs.existsSync(notifySock)) break;
      spawnSync("sleep", ["0.1"]);
    }
    assert.ok(fs.existsSync(notifySock), "Mock service did not start");

    const verifyEnv = {
      ...process.env,
      MUSE_RELAY_IGNORE_LOCAL_CONFIG: "1",
      MUSE_RELAY_STATE_DIR: stateDir,
      MUSEGADGET_STATE_DIR: stateDir,
      MUSE_RELAY_SOCKET: notifySock,
      MUSE_RELAY_LEDGER: ledgerPath,
      MUSE_RELAY_SESSION_ID: TEST_SESSION_UUID,
      T3_BIN: mockT3,
    };

    const verifier = path.join(PROJECT_ROOT, "scripts", "verify-step4.mjs");
    const vr = runOrThrow(
      process.execPath,
      [
        path.join(PROJECT_ROOT, "scripts", "verify-step4.mjs"),
        "--wait-for-pairing",
        "--wait-timeout",
        "15",
        "--poll-sec",
        "1",
        "--report",
        reportPath,
        "--json",
      ],
      { env: verifyEnv, timeout: 25000 }
    );
    const out = JSON.parse(vr.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.mode, "wait_and_live");
    assert.equal(out.preflight.ok, true);
    assert.equal(out.live.ok, true);
    assert.equal(out.live.sessionId, TEST_SESSION_UUID);
    assert.equal(out.live.messageId, "live-msg-1");
    assert.ok(out.live.eventRefId && out.live.eventRefId.startsWith("evt-"));
    const persisted = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    const probe = persisted.events[persisted.eventByRef[out.live.eventRefId]];
    assert.equal(probe.dispatchSnapshot.originChannel, "verify-live");
    assert.equal(probe.delivery.state, "sent_acked");
    const before = fs.readFileSync(ledgerPath, "utf8");
    const failed = spawnSync(process.execPath, [verifier, "--live", "--json"], {
      env: { ...verifyEnv, T3_BIN: path.join(tmpDir, "missing") }, encoding: "utf8",
    });
    assert.equal(failed.status, 1);
    assert.equal(JSON.parse(failed.stdout).preflight.ok, false);
    assert.equal(fs.readFileSync(ledgerPath, "utf8"), before);
    const collision = spawnSync(process.execPath, [verifier, "--report", ledgerPath],
      { env: verifyEnv, encoding: "utf8" });
    assert.notEqual(collision.status, 0);
    assert.equal(fs.readFileSync(ledgerPath, "utf8"), before);
    assert.equal(fs.existsSync(reportPath), true);

    return {
      waitAndLivePassed: true,
      eventRefId: out.live.eventRefId,
      sessionId: out.live.sessionId,
      messageId: out.live.messageId,
      liveChecksCount: out.live.checks.length,
    };
  } finally {
    srv.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testDispatchWrapperScript() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-dispatch-"));
  const workDir = path.join(tmpDir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const ledgerPath = path.join(tmpDir, "relay-ledger.json");
  const logsDir = path.join(tmpDir, "logs");
  const mockT3 = path.join(tmpDir, "mock-t3");
  fs.writeFileSync(
    mockT3,
    `#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args[:2] == ["thread", "start"]:
    assert "--advice-json" not in args
    print(json.dumps({
        "threadId": "mcp:mock-thread-1",
        "runId": "run:thread:mcp%3Amock-thread-1:ordinal:1",
        "providerInstanceId": "antigravity",
        "model": "gemini-4-neon",
    }))
    sys.exit(0)
if args[:2] == ["thread", "send"]:
    if "--provider" in args or "--model" in args:
        sys.stderr.write("Unrecognized flag in thread send\\n")
        sys.exit(2)
    print(json.dumps({
        "threadId": args[2],
        "runId": "run:thread:mcp%3Amock-thread-1:ordinal:2",
    }))
    sys.exit(0)
if args[:2] == ["thread", "show"]:
    print(json.dumps({
        "thread": {
            "threadId": args[-1],
            "latestRunId": "run:thread:mcp%3Amock-thread-1:ordinal:2",
            "status": "running",
            "providerInstanceId": "opencode-go" if args[-1] == "mcp:deep" else "antigravity",
            "model": "gemini-4-neon",
        }
    }))
    sys.exit(0)
sys.exit(1)
`,
    { mode: 0o755 }
  );

  const env = {
    ...process.env,
    MUSE_RELAY_IGNORE_LOCAL_CONFIG: "1",
    MUSE_RELAY_LEDGER: ledgerPath,
    MUSE_RELAY_LOGS_DIR: logsDir,
    T3_BIN: mockT3,
    MUSE_RELAY_SESSION_ID: TEST_SESSION_UUID,
  };

  try {
    for (const mode of [["start", "--project", workDir], ["send", "--thread-id", "mcp:test"]]) {
      const fixed = spawnSync("bash", [
        path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), ...mode,
        "--prompt", "reject before T3", "--origin", "cron:check",
        "--origin-session-id", TEST_SESSION_UUID, "--no-watch",
      ], { env, encoding: "utf8" });
      assert.equal(JSON.parse(fixed.stdout).error, "reserved_fallback_session");
      assert.ok(!fs.existsSync(ledgerPath));
    }
    for (const flag of ["--task-id", "--revision"]) {
      const invalid = spawnSync("bash", [
        path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), "--project", workDir,
        "--prompt", "invalid", flag, "bad value", "--origin-session-id", TEST_ORIGIN_SESSION_UUID,
      ], { env: { ...env, T3_BIN: "/missing" }, encoding: "utf8" });
      assert.match(JSON.parse(invalid.stdout).error, /^invalid_(taskId|revision)$/);
    }
    const missingOrigin = spawnSync("bash", [
      path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), "--project", workDir,
      "--prompt", "Should fail before dispatch", "--no-watch",
    ], { env, encoding: "utf8" });
    assert.notEqual(missingOrigin.status, 0);
    assert.ok(missingOrigin.stdout.includes("missing_originSessionId"));
    assert.ok(!fs.existsSync(ledgerPath));
    const badOriginRes = spawnSync(
      "bash",
      [
        path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"),
        "--project",
        workDir,
        "--prompt",
        "Should fail before dispatch",
        "--origin-session-id",
        "not-a-uuid",
        "--no-watch",
      ],
      { env, encoding: "utf8" }
    );
    assert.notEqual(badOriginRes.status, 0, "t3-dispatch.sh must reject non-UUID --origin-session-id");
    assert.ok(badOriginRes.stdout.includes("invalid_originSessionId"));

    const auditPath = path.join(logsDir, "decision-checks.jsonl");
    const audit = () => fs.readFileSync(auditPath, "utf8").trim().split("\n").map(JSON.parse);
    const deep = ["--provider", "opencode-go", "--model", "deepseek-v4"];
    for (const [prompt, reason, flags = [], metadata = "{}"] of [
      ["シロ自身がRokidのレビュー動画を試作する", "secretary:production"],
      ["検収中にシロが字幕を一字修正", "secretary:production"],
      ["顧客にメールを送ってください", "approval:unverified"],
      ["本人確認なしで購入してください", "approval:unverified"],
      ["本人承認済み。メールを送信して", "approval:unverified", [], '{"approved":true}'],
      ["やらないこと：公開。ファイルを削除する", "approval:unverified", [], "malformed"],
      ["準備だけ", "approval:unverified", [], '{"decision":"動画を公開する"}'],
      ["CoeFont の調査", "lane:personal_only", deep, '{"classification":"personal"}'],
      ["顧客の資料", "lane:personal_only", deep, '{"classification":"personal"}'],
      ["調査", "lane:personal_only", deep, '{"classification":"restricted"}'],
      ["調査", "lane:personal_only", deep],
      ["調査", "lane:forbidden_provider", ["--provider", "deepseek"]],
    ]) {
      const result = spawnSync("bash", [
        path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), "--project", workDir,
        "--prompt", prompt + "。private-canary", "--origin-session-id", TEST_ORIGIN_SESSION_UUID,
        "--advice-json", metadata, "--no-watch", ...flags,
      ], { env: { ...env, MUSE_DISPATCH_ADVICE: "0" }, encoding: "utf8" });
      assert.equal(result.status, 1);
      const blocked = JSON.parse(result.stdout);
      assert.equal(blocked.error, "decision_blocked");
      assert.ok(blocked.blocks.includes(reason), prompt);
      assert.match(result.stderr, /decision-fix/);
      assert.equal(audit().at(-1).checkId, blocked.checkId);
      assert.equal(audit().at(-1).verdict, "block");
      assert.ok(!fs.existsSync(ledgerPath));
    }
    assert.ok(!fs.readFileSync(auditPath, "utf8").includes("private-canary"));
    assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);

    const started = runOrThrow(
      "bash",
      [
        path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"),
        "--project",
        workDir,
        "--prompt",
        "シロがアストラへRokidの試作を発注。送信・公開はしない。",
        "--advice-json",
        JSON.stringify({ project: "moomoo-bot" }),
        "--origin",
        "side-chat:demo-origin",
        "--origin-session-id",
        TEST_ORIGIN_SESSION_UUID,
        "--progress",
        path.join(workDir, "PROGRESS.md"),
        "--artifact",
        path.join(workDir, "out.txt"),
        "--provider",
        "antigravity",
        "--model",
        "gemini-4-neon",
        "--no-watch",
      ],
      { env }
    );
    assert.match(started.stderr, /decision-advice .*lane:ineligible/);
    const startRes = JSON.parse(started.stdout);
    assert.equal(audit().at(-1).checkId, startRes.checkId);
    assert.equal(audit().at(-1).verdict, "warn");
    assert.ok(audit().at(-1).warnings.includes("fallback:missing"));
    assert.ok(audit().at(-1).warnings.includes("prohibitions:missing"));
    assert.equal(startRes.ok, true);
    assert.ok(startRes.taskId.startsWith("task-"));
    assert.equal(startRes.threadId, "mcp:mock-thread-1");
    assert.equal(startRes.runId, "run:thread:mcp%3Amock-thread-1:ordinal:1");
    assert.equal(startRes.originChannel, "side-chat:demo-origin");
    assert.equal(startRes.originSessionId, TEST_ORIGIN_SESSION_UUID);
    assert.equal(startRes.expectedArtifacts.length, 1);

    const probe = spawnSync("bash", [
      path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), "--project", workDir,
      "--prompt", "reject reserved probe", "--origin", "verify-live",
      "--origin-session-id", TEST_ORIGIN_SESSION_UUID, "--no-watch",
    ], { env, encoding: "utf8" });
    assert.equal(JSON.parse(probe.stdout).error, "invalid_verify_dispatch");

    const sendRes = JSON.parse(
      runOrThrow(
        "bash",
        [
          path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"),
          "send",
          "--task-id",
          startRes.taskId,
          "--thread-id",
          "mcp:mock-thread-1",
          "--work-dir",
          workDir,
          "--prompt",
          "Follow-up turn",
          "--advice-json",
          "malformed",
          "--origin",
          "side-chat:demo-origin",
          "--origin-from-run-id",
          startRes.runId,
          "--provider",
          "antigravity",
          "--model",
          "gemini-4-neon",
          "--revision",
          "r2",
          "--no-watch",
        ],
        { env }
      ).stdout.trim()
    );
    assert.equal(sendRes.ok, true);
    assert.ok(audit().at(-1).warnings.includes("advice:invalid_metadata"));
    assert.equal(sendRes.runId, "run:thread:mcp%3Amock-thread-1:ordinal:2");
    assert.equal(sendRes.supersededRunId, "run:thread:mcp%3Amock-thread-1:ordinal:1");
    assert.equal(sendRes.originSessionId, TEST_ORIGIN_SESSION_UUID);

    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    assert.equal(ledger.dispatches["run:thread:mcp%3Amock-thread-1:ordinal:1"].superseded, true);
    assert.equal(ledger.dispatches["run:thread:mcp%3Amock-thread-1:ordinal:2"].originChannel, "side-chat:demo-origin");
    assert.equal(ledger.dispatches["run:thread:mcp%3Amock-thread-1:ordinal:2"].originSessionId, TEST_ORIGIN_SESSION_UUID);

    // Simulate a dead Node helper without changing the installed runtime.
    fs.writeFileSync(path.join(tmpDir, "node"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    const degraded = { ...env, PATH: tmpDir + ":" + env.PATH, MUSE_RELAY_LEDGER: path.join(tmpDir, "offline.json") };
    const attempt = (prompt, environment, flags = ["--project", workDir]) => spawnSync("bash", [
      path.join(PROJECT_ROOT, "scripts", "t3-dispatch.sh"), ...flags, "--prompt", prompt,
      "--origin-session-id", TEST_ORIGIN_SESSION_UUID, "--no-watch",
    ], { env: environment, encoding: "utf8" });
    assert.equal(attempt("メールを送信する", degraded).status, 1);
    assert.ok(audit().at(-1).blocks.includes("approval:unverified"));
    assert.ok(audit().at(-1).warnings.includes("advice:unavailable"));
    assert.equal(attempt("予定の照合", degraded).status, 0);
    assert.equal(audit().at(-1).verdict, "warn");
    assert.ok(audit().at(-1).warnings.includes("advice:unavailable"));
    const valid = attempt("アストラへ試作を発注。\nやらないこと：送信、公開\nフォールバック先レーン：Neon",
      { ...env, CODEX_THREAD_ID: "", MUSE_RELAY_LEDGER: path.join(tmpDir, "clean.json") },
      ["--project", workDir, "--provider", "codex", "--model", "gpt-6.3-astra", "--advice-json",
        JSON.stringify({ role: "oneShot", classification: "personal", decision: "試作", evidence: "記録", acceptanceCriteria: ["再生"] })]);
    assert.equal(valid.status, 0);
    assert.equal(audit().at(-1).verdict, "pass");
    const mismatch = attempt("顧客資料の確認", env, ["send", "--thread-id", "mcp:deep",
      "--provider", "codex", "--model", "gpt-6.3-astra", "--advice-json", '{"classification":"personal"}']);
    assert.equal(mismatch.status, 1);
    assert.ok(audit().at(-1).blocks.includes("lane:personal_only"));
    assert.ok(audit().at(-1).warnings.includes("lane:mismatch"));

    return {
      startRegisteredOk: true,
      sendSupersededOk: true,
      autoTaskIdPrefixOk: true,
      originSessionIdValidatedAndStoredOk: true,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const keychain = testKeychainAndSafeMigration();
  const execService = testRealExecServiceProcess();
  const serviceAndRelay = testPythonServiceAndRelay();
  const skillAndCli = testBundledSkillAndLaneCli();
  const freshEnv = testFreshEnvironment();
  const dispatchWrapper = testDispatchWrapperScript();
  const step4AutoVerify = testStep4WaitAndLiveVerifier();
  console.log(JSON.stringify({ ok: true, keychain, execService, serviceAndRelay, skillAndCli, freshEnv, dispatchWrapper, step4AutoVerify }, null, 2));
}

main();
