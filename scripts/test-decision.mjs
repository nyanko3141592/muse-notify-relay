import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  function call(args, input = '') {
    return spawnSync(process.execPath, [cli, ...args], { input, encoding: 'utf8', env: { HOME: home } });
  }
  function ok(...args) {
    const result = call(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { home, fake, call, ok };
}

const args = ['--request', 'メモ検索', '--decision', '検索を実装\n\nテストを追加'];

test('real CLI stores normalized model output and reads it back without regeneration', t => {
  const { fake, ok, home } = fixture(t);
  const todo = { title: '検索', content: '検索を実装', acceptanceCriteria: ['一致するメモを表示'], recommendedLane: 'Codex' };
  const response = { status: 'completed', steps: [
    { type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ todos: [todo] }) }] },
  ] };
  fake(`grep -q メモ検索 || exit 1\necho '${JSON.stringify(response)}'`);
  const record = ok(['--stdin'], JSON.stringify({ request: args[1], decision: args[3] }));
  assert.equal(record.source, 'gemini');
  assert.deepEqual(record.todos, [todo]);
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
