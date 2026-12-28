import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { helperEnvForConfig, isValidSessionId } from "./config.mjs";

export function relaySocketRpc(socketPath, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (!socketPath || !fs.existsSync(socketPath)) {
      reject(new Error("relay_socket_not_found"));
      return;
    }
    const client = net.createConnection(socketPath);
    let buf = "";
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => done(new Error("relay_socket_timeout")), timeoutMs);
    client.setEncoding("utf8");
    client.on("connect", () => client.write(JSON.stringify(payload) + "\n"));
    client.on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        try {
          done(null, JSON.parse(buf.slice(0, idx).trim()));
        } catch (err) {
          done(err);
        }
      }
    });
    client.on("end", () => {
      if (!settled) done(new Error("relay_socket_eof"));
    });
    client.on("error", (err) => done(err));
  });
}

export function probeKeychainStatus(cfg) {
  const helper = cfg?.resolved?.keychainHelper || "";
  if (!helper || !fs.existsSync(helper)) {
    return {
      ok: false,
      hasSdkToken: false,
      source: "unset",
      fingerprint: "none",
      keychainConfigured: false,
      plaintextFilePresent: false,
    };
  }
  try {
    const out = execFileSync(helper, ["status", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env: helperEnvForConfig(cfg),
    }).trim();
    return JSON.parse(out);
  } catch {
    return {
      ok: false,
      hasSdkToken: false,
      source: "unset",
      fingerprint: "none",
      keychainConfigured: false,
      plaintextFilePresent: false,
    };
  }
}

export async function probeRelayService(cfg, { timeoutMs = 1500 } = {}) {
  const socketPath = cfg?.resolved?.socketPath || "";
  const stateDir = cfg?.resolved?.stateDir || "";
  const hasPairingFile = Boolean(stateDir && fs.existsSync(`${stateDir}/pairing.json`));
  const kc = probeKeychainStatus(cfg);

  if (!socketPath || !fs.existsSync(socketPath)) {
    const rawSid = String(cfg?.notifyRelay?.sessionId || "").trim();
    const validSid = isValidSessionId(rawSid);
    return {
      available: false,
      connected: false,
      state: "stopped",
      paired: hasPairingFile,
      hasSdkToken: Boolean(kc.hasSdkToken),
      sdkTokenSource: kc.source || "unset",
      sdkTokenFingerprint: kc.fingerprint || "none",
      sdkTokenProblem: kc.problem || null,
      plaintextSdkTokenPresent: Boolean(kc.plaintextFilePresent),
      museName: null,
      notifySocketPath: socketPath,
      notifySessionId: validSid ? rawSid : null,
      notifySessionConfigured: validSid,
      notifySessionProblem: validSid ? null : rawSid ? "invalid_notify_session_id_format (UUID required)" : "notify_session_id_not_configured",
      reason: "socket_not_found",
    };
  }

  try {
    const resp = await relaySocketRpc(socketPath, { op: "status" }, timeoutMs);
    if (resp?.ok && resp.status) {
      return {
        available: true,
        ...resp.status,
      };
    }
    return {
      available: false,
      connected: false,
      state: "error",
      paired: hasPairingFile,
      hasSdkToken: Boolean(kc.hasSdkToken),
      sdkTokenSource: kc.source || "unset",
      notifySocketPath: socketPath,
      reason: resp?.error || "invalid_status_reply",
    };
  } catch (err) {
    return {
      available: false,
      connected: false,
      state: "unreachable",
      paired: hasPairingFile,
      hasSdkToken: Boolean(kc.hasSdkToken),
      sdkTokenSource: kc.source || "unset",
      notifySocketPath: socketPath,
      reason: err.message,
    };
  }
}
