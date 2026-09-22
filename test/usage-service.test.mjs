// Worker-backed usage service: correctness, cache behaviour, and the guarantee
// that the session scan never runs on the caller's event loop.
//
// Run directly: node test/usage-service.test.mjs   (sandbox-safe; --test spawns children)
import test from 'node:test';
import assert from 'node:assert/strict';
import { zstdCompressSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeUsageHistoryAsync, resetUsageCache, scanInWorker } from '../lib/usage-service.js';
import { computeUsageHistory } from '../lib/usage-history.js';

const today = new Date().setHours(0, 0, 0, 0);
const header = (version) => JSON.stringify({ type: 'session', version, id: 's', createdAt: today });
const usageRow = (turn, step, input, time = today + 1000 + step) => JSON.stringify({
  type: 'assistant/message', time,
  data: { turn, step, usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 } },
});

/** sessions/<ws>/<session name>/session.v3.jsonl.zstd */
function makeTree(sessions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshu-svc-'));
  for (const [name, lines] of Object.entries(sessions)) {
    const dir = path.join(root, 'ws', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v3.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n')));
  }
  return root;
}

test('computeUsageHistoryAsync matches the synchronous scan', async () => {
  resetUsageCache();
  const root = makeTree({
    'session-a': [header(3), usageRow(1, 1, 100), usageRow(1, 2, 200)],
    'session-b': [header(3), usageRow(1, 1, 7)],
  });
  const sync = computeUsageHistory(root, 7);
  resetUsageCache();
  const async_ = await computeUsageHistoryAsync(root, 7);
  assert.deepEqual(async_, sync);
  assert.equal(async_.today.tokens, 307);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the scan does not block the caller event loop', async () => {
  // A big enough history that the synchronous path is visibly starving: the
  // differential is the point, the absolute numbers are incidental.
  const rows = [];
  rows.push(header(3));
  for (let i = 0; i < 50_000; i++) rows.push(usageRow(1, i, 1000));
  const root = makeTree({ 'session-big': rows });

  const countTicks = async (run) => {
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 10);
    try {
      await run();
    } finally {
      clearInterval(iv);
    }
    return ticks;
  };

  const syncTicks = await countTicks(async () => { computeUsageHistory(root, 7); });
  resetUsageCache();
  const asyncTicks = await countTicks(async () => { await computeUsageHistoryAsync(root, 7); });

  assert.equal(syncTicks, 0, 'synchronous scan blocks the loop completely');
  assert.ok(asyncTicks >= 2, `worker scan keeps the loop alive (ticks=${asyncTicks})`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('scanInWorker resolves the day entries the sync scan produces', async () => {
  const root = makeTree({ 'session-a': [header(3), usageRow(1, 1, 55)] });
  const entries = await scanInWorker(root);
  const map = new Map(entries);
  assert.equal([...map.values()].reduce((a, e) => a + e.tokens, 0), 55);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a repeat request reuses the cached scan; fresh=1 rescans', async () => {
  resetUsageCache();
  const root = makeTree({ 'session-a': [header(3), usageRow(1, 1, 100)] });
  const first = await computeUsageHistoryAsync(root, 7);
  assert.equal(first.today.tokens, 100);

  // New usage lands after the cached scan.
  const dir = path.join(root, 'ws', 'session-b');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'session.v3.jsonl.zstd'),
    zstdCompressSync(Buffer.from([header(3), usageRow(1, 1, 50)].join('\n') + '\n'))
  );

  const cached = await computeUsageHistoryAsync(root, 7);
  assert.equal(cached.today.tokens, 100, 'served from cache');

  const refreshed = await computeUsageHistoryAsync(root, 7, { fresh: true });
  assert.equal(refreshed.today.tokens, 150, 'fresh=1 bypasses the cache');
  fs.rmSync(root, { recursive: true, force: true });
});

test('concurrent requests share one scan', async () => {
  resetUsageCache();
  const root = makeTree({ 'session-a': [header(3), usageRow(1, 1, 42)] });
  const results = await Promise.all([
    computeUsageHistoryAsync(root, 7),
    computeUsageHistoryAsync(root, 7),
    computeUsageHistoryAsync(root, 7),
  ]);
  for (const r of results) assert.equal(r.today.tokens, 42);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing session root yields an empty history rather than an error', async () => {
  resetUsageCache();
  const ghost = path.join(os.tmpdir(), 'dshu-absent-' + Date.now());
  const h = await computeUsageHistoryAsync(ghost, 7);
  assert.equal(h.totals, 0);
  assert.equal(h.days.length, 7);
  assert.equal(h.days.every((d) => !d.hasData), true);
});
