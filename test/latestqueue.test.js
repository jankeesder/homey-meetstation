'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { LatestQueue } = require('../lib/latestqueue');

const tick = () => new Promise((r) => setImmediate(r));

describe('LatestQueue', () => {
  it('keeps running after it was started while empty (stalled in 1.3.1-pre)', async () => {
    const seen = [];
    const q = new LatestQueue(async (k, v) => { seen.push(v); }, () => {});
    await q.run(); // empty: like a device that starts before MQTT is connected
    q.put('a', 1);
    await q.run();
    assert.deepEqual(seen, [1]);
    assert.equal(q.working, null);
  });

  it('keeps only the newest item per key and handles one at a time', async () => {
    let active = 0; let maxActive = 0; const seen = [];
    const q = new LatestQueue(async (k, v) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await tick(); seen.push(`${k}=${v}`); active -= 1;
    }, () => {});
    q.put('laden', 'ON'); q.run();
    for (let i = 0; i < 10000; i += 1) { q.put('laden', i % 2 ? 'ON' : 'OFF'); q.run(); }
    q.put('accu', '4.1'); q.run();
    assert.ok(q.size <= 2);
    await q.run();
    await tick();
    assert.equal(maxActive, 1);
    assert.deepEqual(seen, ['laden=ON', 'laden=ON', 'accu=4.1']);
  });

  it('a failing item does not stop the queue', async () => {
    const seen = []; const errors = [];
    const q = new LatestQueue(async (k) => { if (k === 'bad') throw new Error('boom'); seen.push(k); }, (k) => errors.push(k));
    q.put('bad', 1); q.put('good', 2);
    await q.run();
    assert.deepEqual(seen, ['good']);
    assert.deepEqual(errors, ['bad']);
  });

  it('picks up an item that arrives while the last one is being handled', async () => {
    const seen = [];
    const q = new LatestQueue(async (k, v) => { await tick(); seen.push(v); }, () => {});
    q.put('a', 1);
    const first = q.run();
    await tick();
    q.put('a', 2); q.run();
    await first; await tick(); await q.run();
    assert.deepEqual(seen, [1, 2]);
  });
});

describe('LatestQueue slow handler', () => {
  it('reports a handler that takes too long, once, and keeps going', async () => {
    const slow = [];
    let release;
    const q = new LatestQueue(
      (k) => (k === 'hang' ? new Promise((r) => { release = r; }) : Promise.resolve()),
      () => {},
      { ms: 20, onSlow: (k) => slow.push(k) },
    );
    q.put('hang', 1); q.put('next', 2);
    const done = q.run();
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(slow, ['hang']);
    release();
    await done;
    assert.equal(q.size, 0);
    assert.deepEqual(slow, ['hang']);
  });
});

it('runExclusive waits for the item being handled and holds the others back (1.3.4)', async () => {
  const events = [];
  let release;
  const queue = new LatestQueue(async (key) => {
    events.push(`start ${key}`);
    if (key === 'a') await new Promise((resolve) => { release = resolve; });
    events.push(`end ${key}`);
  }, () => {});
  queue.put('a', 1);
  queue.run();
  const done = queue.runExclusive(async () => {
    events.push('repair');
    await new Promise((resolve) => setImmediate(resolve));
    queue.put('c', 3); // arrives during the repair
    events.push('repair done');
    return 'result';
  });
  queue.put('b', 2);
  release();
  assert.equal(await done, 'result');
  await queue.run();
  assert.deepEqual(events, ['start a', 'end a', 'repair', 'repair done', 'start b', 'end b', 'start c', 'end c']);
});

it('runExclusive passes a failure on and the queue goes on (1.3.4)', async () => {
  const handled = [];
  const queue = new LatestQueue(async (key) => { handled.push(key); }, () => {});
  await assert.rejects(queue.runExclusive(async () => { throw new Error('repair failed'); }), /repair failed/);
  queue.put('a', 1);
  await queue.run();
  assert.deepEqual(handled, ['a']);
});

it('a failing error report never stops the queue (1.3.4)', async () => {
  const handled = [];
  const queue = new LatestQueue(async (key) => {
    handled.push(key);
    if (key === 'a') throw null; // eslint-disable-line no-throw-literal
  }, (key, item, err) => { throw new Error(`cannot report ${err.message}`); });
  queue.put('a', 1);
  queue.put('b', 2);
  await queue.run();
  assert.deepEqual(handled, ['a', 'b']);
});
