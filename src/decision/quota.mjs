import { openSync, closeSync, fstatSync, readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Read only the current session. Never search other projects or retain raw events.
export function currentLimits(now = Date.now()) {
  const id = process.env.CODEX_THREAD_ID;
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  for (const time of [now, now - 86400000]) {
    const dir = join(homedir(), '.codex/sessions', new Date(time).toLocaleDateString('sv-SE').replaceAll('-', '/'));
    try {
      const name = readdirSync(dir).find(n => n.endsWith('-' + id + '.jsonl'));
      if (!name) continue;
      const fd = openSync(join(dir, name), 'r');
      try {
        const size = fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
        const count = readSync(fd, buf, 0, buf.length, size - buf.length);
        for (const line of buf.toString('utf8', 0, count).split('\n').reverse()) {
          if (!line.includes('"rate_limits"')) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'event_msg' && event.payload?.type === 'token_count') {
            return { at: Date.parse(event.timestamp), limits: event.payload.rate_limits };
          }
        }
      } finally { closeSync(fd); }
    } catch { /* Missing or unreadable telemetry means unknown. */ }
  }
}

export function quotaFor(rule, sample, now) {
  const unknown = { state: 'unknown' };
  if (!rule.quotaSource || sample?.limits?.limit_id !== rule.quotaSource ||
      !Number.isFinite(sample.at) || sample.at > now || now - sample.at > rule.maxAgeSeconds * 1000) return unknown;
  const { primary, secondary } = sample.limits;
  const window = [primary, secondary].find(w => w?.window_minutes === rule.windowMinutes);
  if (!window || !(window.used_percent >= 0 && window.used_percent <= 100) ||
      !Number.isFinite(window.used_percent) || !Number.isSafeInteger(window.resets_at) ||
      window.resets_at * 1000 <= now || window.resets_at * 1000 > now + rule.windowMinutes * 60000) return unknown;
  return {
    state: window.used_percent === 100 ? 'exhausted' : 'observed',
    remainingPercent: 100 - window.used_percent,
    observedAt: new Date(sample.at).toISOString(), resetsAt: new Date(window.resets_at * 1000).toISOString(),
  };
}
