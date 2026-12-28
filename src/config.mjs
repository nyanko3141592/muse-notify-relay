import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SESSION_ID_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidSessionId(val) {
  return typeof val === "string" && SESSION_ID_UUID_RE.test(val.trim());
}

export function saveUserSessionId(userConfigPath, sessionId) {
  const trimmed = String(sessionId || "").trim();
  if (!isValidSessionId(trimmed)) {
    throw new Error(
      `Invalid notifyRelay.sessionId "${trimmed}" (Muse VM requires a UUID-formatted session_id)`
    );
  }
  const dir = path.dirname(userConfigPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  let data = {};
  if (fs.existsSync(userConfigPath)) {
    data = JSON.parse(fs.readFileSync(userConfigPath, "utf8"));
  }
  data.notifyRelay = data.notifyRelay || {};
  data.notifyRelay.sessionId = trimmed;
  fs.writeFileSync(userConfigPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(userConfigPath, 0o600);
  return userConfigPath;
}

export function generateSessionId() {
  return crypto.randomUUID();
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [k, v] of Object.entries(source || {})) {
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function expandPath(p, baseDir = PROJECT_ROOT) {
  if (!p) return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (path.isAbsolute(p)) return p;
  return path.resolve(baseDir, p);
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function loadConfig(explicitPath) {
  const examplePath = path.join(PROJECT_ROOT, "config.example.json");
  let cfg = readJsonIfExists(examplePath) || {};

  const ignoreLocal = process.env.MUSE_RELAY_IGNORE_LOCAL_CONFIG === "1";
  const userConfigPath = path.join(os.homedir(), ".muse-relay", "config.json");
  const candidates = [
    ignoreLocal ? null : userConfigPath,
    ignoreLocal ? null : path.join(PROJECT_ROOT, "config.json"),
    ignoreLocal ? null : path.join(PROJECT_ROOT, "config.local.json"),
    process.env.MUSE_RELAY_CONFIG ? expandPath(process.env.MUSE_RELAY_CONFIG) : null,
    explicitPath ? expandPath(explicitPath) : null,
  ];

  const loadedFiles = [examplePath];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = readJsonIfExists(candidate);
    if (parsed) {
      cfg = deepMerge(cfg, parsed);
      loadedFiles.push(candidate);
    }
  }

  // Optional non-secret env overrides
  if (process.env.MUSE_RELAY_DISPLAY_NAME) cfg.displayName = process.env.MUSE_RELAY_DISPLAY_NAME;
  if (process.env.MUSE_RELAY_STATE_DIR) cfg.stateDir = process.env.MUSE_RELAY_STATE_DIR;
  if (process.env.MUSE_RELAY_SOCKET) cfg.socketPath = process.env.MUSE_RELAY_SOCKET;
  if (process.env.MUSE_RELAY_LEDGER) cfg.ledgerPath = process.env.MUSE_RELAY_LEDGER;
  if (process.env.MUSE_RELAY_LOGS_DIR) cfg.logsDir = process.env.MUSE_RELAY_LOGS_DIR;
  if (process.env.MUSE_RELAY_KEYCHAIN_SERVICE) cfg.keychainService = process.env.MUSE_RELAY_KEYCHAIN_SERVICE;
  if (process.env.MUSE_RELAY_ENV_FILE !== undefined) cfg.sdkTokenEnvFile = process.env.MUSE_RELAY_ENV_FILE;
  if (process.env.MUSE_RELAY_SESSION_ID !== undefined) {
    cfg.notifyRelay = cfg.notifyRelay || {};
    cfg.notifyRelay.sessionId = process.env.MUSE_RELAY_SESSION_ID;
  }
  if (process.env.T3_BIN) {
    cfg.notifyRelay = cfg.notifyRelay || {};
    cfg.notifyRelay.t3Bin = process.env.T3_BIN;
  }

  const rawEnvFile = String(cfg.sdkTokenEnvFile || "").trim();
  const resolvedEnvFile = !rawEnvFile || rawEnvFile === "none" || rawEnvFile === "disabled" ? "" : expandPath(rawEnvFile);

  cfg.resolved = {
    projectRoot: PROJECT_ROOT,
    userConfigPath,
    stateDir: expandPath(cfg.stateDir || "~/.muse-relay/state"),
    socketPath: expandPath(cfg.socketPath || "~/.muse-relay/notify-relay.sock"),
    ledgerPath: expandPath(cfg.ledgerPath || "~/.muse-relay/relay-ledger.json"),
    logsDir: expandPath(cfg.logsDir || "~/.muse-relay/logs"),
    venvPython: path.join(PROJECT_ROOT, ".venv", "bin", "python"),
    bleApp: path.join(PROJECT_ROOT, "build", "MuseBLEPair.app"),
    keychainHelper: path.join(
      PROJECT_ROOT,
      "build",
      "MuseRelayKeychainHelper.app",
      "Contents",
      "MacOS",
      "MuseRelayKeychainHelper"
    ),
    keychainService: String(cfg.keychainService || "local.muse-notify-relay.sdk-token").trim(),
    sdkTokenEnvFile: resolvedEnvFile,
    loadedFiles,
  };

  return cfg;
}

export function helperEnvForConfig(cfg, extra = {}) {
  const env = {
    ...process.env,
    MUSEGADGET_STATE_DIR: cfg.resolved.stateDir,
    MUSE_RELAY_STATE_DIR: cfg.resolved.stateDir,
    MUSE_RELAY_SOCKET: cfg.resolved.socketPath,
    MUSE_RELAY_LEDGER: cfg.resolved.ledgerPath,
    MUSE_RELAY_LOGS_DIR: cfg.resolved.logsDir,
    MUSE_RELAY_KEYCHAIN_SERVICE: cfg.resolved.keychainService,
    ...extra,
  };
  if (cfg.resolved.sdkTokenEnvFile) {
    env.MUSE_RELAY_ENV_FILE = cfg.resolved.sdkTokenEnvFile;
  } else if (extra.MUSE_RELAY_ENV_FILE === undefined && process.env.MUSE_RELAY_ENV_FILE === undefined) {
    delete env.MUSE_RELAY_ENV_FILE;
  }
  return env;
}
