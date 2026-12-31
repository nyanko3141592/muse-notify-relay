import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { advise } from '../src/decision/advice.mjs';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'decision-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true });
  function fake(script) {
    writeFileSync(join(bin, 'gemini-api'), '#!/bin/sh\n' + script, { mode: 0o700 });
  }
  const cli = fileURLToPath(new URL('../bin/decision-api', import.meta.url));
  function call(args, input = '', env = {}) {
    return spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', env: { HOME: home, ...env } });
  }
  function ok(...args) {
    const result = call(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { home, fake, call, ok };
}

const args = ['--request', 'メモ検索', '--decision', '検索を実装\n\nテストを追加', '--classification', 'public', '--allow-external'];

test('real CLI stores normalized model output and reads it back without regeneration', t => {
  const { fake, ok, home } = fixture(t);
  const todo = { title: '検索', content: '検索を実装', acceptanceCriteria: ['一致するメモを表示'], recommendedLane: 'Codex' };
  const response = { status: 'completed', steps: [
    { type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ todos: [todo] }) }] },
  ] };
  fake(`grep -q メモ検索 || exit 1\necho '${JSON.stringify(response)}'`);
  const record = ok(['--stdin'], JSON.stringify({ request: args[1], decision: args[3], classification: "public", externalAllowed: true }));
  assert.equal(record.source, 'gemini');
  assert.deepEqual(record.todos, [{ ...todo, recommendedLane: 'Neon' }]);
  assert.equal(statSync(join(home, '.decision-api/history', record.id + '.json')).mode & 0o777, 0o600);
  fake('exit 3');
  assert.deepEqual(ok(['show', record.id]), record);
  assert.equal(ok(['list'])[0].id, record.id);
});

test('fallback is explicit and stable across missing CLI, authentication and malformed responses', t => {
  const { fake, ok } = fixture(t);
  const first = ok(args);
  assert.equal(first.source, 'template');
  assert.equal(first.fallbackReason, 'cli_unavailable');
  assert.equal(first.todos.length, 2);
  fake('echo private-detail >&2; exit 3');
  const second = ok(args);
  assert.equal(second.fallbackReason, 'authentication');
  assert.deepEqual(second.todos, first.todos);
  assert.doesNotMatch(JSON.stringify(second), /private-detail/);
  fake(`echo '{"status":"completed","steps":[{"type":"model_output","content":[{"type":"text","text":"{\\"todos\\":[{}]}"}]}]}'`);
  assert.equal(ok(args).fallbackReason, 'invalid_response');
  assert.equal(ok(['list']).length, 3);
});

test('invalid inputs and paths return nonzero without creating records', t => {
  const { call, ok } = fixture(t);
  for (const argv of [[], ['--request', 'x', '--decision', ' '], ['--stdin'], ['show', '../other']]) {
    assert.equal(call(argv, '{}').status, 1);
  }
  assert.deepEqual(ok(['list']), []);
});

test('a damaged history entry does not hide intact decisions', t => {
  const { home, ok, call } = fixture(t);
  const good = ok(args);
  const bad = ok(args);
  const path = join(home, '.decision-api/history', bad.id + '.json');
  for (const content of ['{', JSON.stringify(good), '{}']) {
    writeFileSync(path, content);
    const result = call(['list']);
    assert.equal(result.status, 0);
    assert.match(result.stderr, /Unreadable decision/);
    assert.deepEqual(JSON.parse(result.stdout).map(r => r.id), [good.id]);
    assert.equal(call(['show', bad.id]).status, 1);
  }
});

test('failed history creation never reports a generated decision', t => {
  const { home, call } = fixture(t);
  writeFileSync(join(home, '.decision-api'), 'occupied');
  const result = call(args);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /history error/);
});

const now = Date.parse('2026-12-30T10:00:00Z');
const brief = {
  origin: 'fixture', request: '検索', decision: 'テスト', prohibitions: '範囲外変更',
  acceptanceCriteria: ['一致'], evidence: 'テスト結果', fallback: '手動確認',
  classification: 'personal', role: 'oneShot', externalAllowed: true,
};
const score = (fields, sample = null) => advise({ ...brief, ...fields }, now, sample);
const limit = { at: now, limits: { limit_id: 'codex', primary: {
  window_minutes: 10080, used_percent: 100, resets_at: now / 1000 + 60,
} } };

test('local advice never invokes Gemini, stores input or interprets caller quota', t => {
  const { fake, ok, home } = fixture(t);
  fake('touch "$HOME/called"; exit 3');
  const legacy = ok(args.slice(0, 4));
  assert.equal(legacy.stored, false);
  assert.equal(legacy.todos[0].recommendedLane, 'Neon');
  const result = ok(['--advise'], JSON.stringify({ ...brief, quotas: { Astra: 0 } }));
  assert.equal(result.recommendedLane, 'Astra');
  assert.deepEqual(result.warnings, []);
  assert.equal(result.quotas.Astra.state, 'unknown');
  for (const fields of [{ classification: 'restricted' }, { classification: 'unknown' },
    { externalAllowed: false }, { classification: 'client' }, { classification: ['public'] }]) {
    const local = ok(['--stdin'], JSON.stringify({ ...brief, ...fields }));
    assert.equal(local.fallbackReason, 'local_only');
    assert.equal(local.stored, false);
    assert.ok(local.todos.length);
  }
  assert.equal(existsSync(join(home, '.decision-api')), false);
  assert.equal(ok(args, '', { SSH_CONNECTION: 'fixture' }).fallbackReason, 'ssh_keychain');
  assert.equal(existsSync(join(home, 'called')), false);
});

test('policy scores missing fields, irreversible actions, role and provider restrictions', () => {
  assert.equal(score({ role: 'pm' }).recommendedLane, 'Neon');
  assert.equal(score({ role: 'implementation' }).recommendedLane, 'Neon');
  for (const classification of ['client', 'unknown', 'restricted', 'public']) {
    const result = score({ classification, selectedLane: 'DeepSeekGo', evidence: '', decision: '公開' });
    assert.deepEqual(result.candidates, ['Astra', 'Neon']);
    for (const warning of ['evidence:missing', 'irreversible:review', 'lane:ineligible']) {
      assert.ok(result.warnings.includes(warning));
    }
  }
  assert.ok(score({ provider: 'deepseek', model: 'deepseek-v4' }).warnings.includes('lane:forbidden_provider'));
  assert.equal(score({ items: 151 }).excluded.DeepSeekGo, 'item_limit');
  assert.equal(score({ role: 'pm', attempt: { status: 'failedToStart', lane: 'Neon' } }).recommendedLane, null);
});

test('only confirmed start failure suggests switching, ambiguous runs require reconciliation', () => {
  for (const status of ['partial', 'running', 'unknown', 'timeout']) {
    const result = score({ attempt: { status, lane: 'Astra' } });
    assert.equal(result.recommendedLane, null);
    assert.ok(result.hold);
  }
  const attempt = { status: 'failedToStart', lane: 'Astra' };
  assert.equal(score({ attempt }).recommendedLane, 'Neon');
  assert.equal(score({ attempt, project: 'moomoo-bot' }).recommendedLane, 'DeepSeekGo');
  assert.equal(score({ attempt, project: 'moomoo Bot' }).recommendedLane, 'DeepSeekGo');
  assert.equal(score({ attempt, workspace: 'moomoo-bot', classification: 'client' }).hold, 'no_dispatch');
});

test('quota evidence must be fresh, match the window and predate reset', () => {
  assert.equal(score({}, limit).recommendedLane, 'Neon');
  assert.equal(score({}, { ...limit, at: now - 301000 }).quotas.Astra.state, 'unknown');
  assert.equal(advise(brief, now + 60000, limit).quotas.Astra.state, 'unknown');
  assert.equal(score({}, { ...limit, limits: { ...limit.limits, limit_id: 'other' } }).quotas.Astra.state, 'unknown');
  const exception = { project: 'moomoo-bot', attempt: { lane: 'DeepSeekGo', status: 'failedToStart' } };
  assert.equal(score(exception, limit).hold, 'no_dispatch');
});

test('Go expiry uses JST, never expands the project chain', () => {
  const end = Date.parse('2027-01-12T00:00:00+09:00');
  const input = { ...brief, project: 'moomoo-bot', attempt: { lane: 'Astra', status: 'failedToStart' } };
  assert.equal(advise(input, end - 1, null).recommendedLane, 'DeepSeekGo');
  assert.equal(advise(input, end, null).hold, 'no_dispatch');
  assert.deepEqual(advise(brief, end, null).candidates, ['Astra', 'Neon']);
});
