#!/usr/bin/env node
// Pre-publication distribution & privacy audit for muse-notify-relay.
// Ensures no tokens, pairing credentials, local state, or personal identifiers leak into git candidates.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { PROJECT_ROOT } from "../src/config.mjs";

const root = PROJECT_ROOT;
const temp = fs.existsSync(path.join(root, ".git")) ? null : fs.mkdtempSync(path.join(os.tmpdir(), "muse-relay-audit-"));

try {
  if (temp) execFileSync("git", ["init", "-q", temp]);
  const git = (...args) =>
    execFileSync(
      "git",
      [...(temp ? ["--git-dir=" + path.join(temp, ".git"), "--work-tree=" + root] : []), "-c", "core.excludesFile=/dev/null", ...args],
      { cwd: root, encoding: "utf8" }
    )
      .split("\0")
      .filter(Boolean);

  const probes = [
    ".venv/bin/python",
    "build/MuseRelayKeychainHelper.app/check",
    "run/check",
    "logs/check",
    "src/__pycache__/check.pyc",
    "config.json",
    "config.local.json",
    ".env",
    ".env.local",
    "muse.env",
    "examples/muse.env",
    "identity.json",
    "pairing.json",
    "sdk_token",
    "relay-ledger.json",
    "notify-relay.sock",
    "test.log",
    "test.jsonl",
  ];
  const ignored = git("check-ignore", "--no-index", "--", ...probes)[0]?.trim().split("\n") ?? [];
  const trackedIgnored = git("ls-files", "--cached", "--ignored", "--exclude-standard", "-z");
  if (trackedIgnored.length) {
    throw Error(`Ignored paths are already tracked: ${trackedIgnored.join(", ")}`);
  }

  const candidates = git("ls-files", "--cached", "--others", "--exclude-standard", "-z");
  const privatePath =
    /(^|\/)(\.venv|build|run|logs|__pycache__)\/|(^|\/)(config(\.local)?\.json|\.env|identity\.json|pairing\.json|sdk_token|relay-ledger\.json)(\.|$)|(^|\/)[^/]+\.env$|\.(sock|log|jsonl|pyc)$/i;
  const badPaths = candidates.filter((f) => privatePath.test(f));
  if (ignored.length !== probes.length || badPaths.length) {
    throw Error(
      `Unsafe Git candidates or incomplete ignore rules (ignored=${ignored.length}/${probes.length}, badPaths=${badPaths.join(",")})`
    );
  }

  const DUMMY_TEST_TOKENS = new Set([
    "mgst_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA0",
    "mgst_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB0",
    "mgst_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC0",
  ]);
  const secretRules = [
    { name: "muse_sdk_token", re: /\bmgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\b/g },
    { name: "anthropic_api_key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
    { name: "openai_api_key", re: /\bsk-proj-[A-Za-z0-9_-]{16,}\b/g },
    { name: "google_api_key", re: /\bAIzaSy[A-Za-z0-9_-]{20,}\b/g },
    { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
    { name: "pem_private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
    { name: "pairing_access_token", re: /"access_token"\s*:\s*"[^"]{12,}"/g },
    { name: "pairing_private_key", re: /"private_key"\s*:\s*"[^"]{12,}"/g },
    { name: "personal_home_path", re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g },
    { name: "apple_codesign_identity", re: /Apple (?:Development|Distribution):[^"\n]+\([A-Z0-9]{10}\)/g },
    { name: "hardcoded_ble_device_id", re: /\bMuseGadget[0-9A-Fa-f]{6}\b/g },
  ];
  if (process.env.MUSE_RELAY_AUDIT_FORBIDDEN_RE) {
    secretRules.push({
      name: "custom_forbidden_pattern",
      re: new RegExp(process.env.MUSE_RELAY_AUDIT_FORBIDDEN_RE, "gi"),
    });
  }

  const contentFindings = [];
  for (const rel of candidates) {
    if (rel === "scripts/audit-dist.mjs") continue;
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    const text = fs.readFileSync(abs, "utf8");
    for (const rule of secretRules) {
      const matches = text.match(rule.re);
      if (!matches) continue;
      for (const m of matches) {
        if (rule.name === "muse_sdk_token" && DUMMY_TEST_TOKENS.has(m) && rel === "scripts/test-relay.mjs") {
          continue;
        }
        if (rule.name === "hardcoded_ble_device_id" && m === "MuseGadget000000") {
          continue;
        }
        contentFindings.push({ file: rel, rule: rule.name });
        break;
      }
    }
  }
  if (contentFindings.length) {
    throw Error(`Distribution content audit failed: ${JSON.stringify(contentFindings)}`);
  }

  console.log(
    JSON.stringify({
      ok: true,
      index: temp ? "temporary" : "project",
      probes: probes.length,
      candidates: candidates.length,
      unsafe: 0,
      contentFindings: 0,
    })
  );
} finally {
  if (temp) fs.rmSync(temp, { recursive: true, force: true });
}
