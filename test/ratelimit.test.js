'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createLimiter, LIMIT, WINDOW_MS } = require('../lib/ratelimit');

test('limiter allows 50 per minute, flags the first blocked one once', () => {
  const l = createLimiter();
  const results = [];
  for (let i = 0; i < 1000; i += 1) results.push(l.hit(1000 + i));
  assert.strictEqual(results.filter((r) => r.allowed).length, LIMIT);
  assert.strictEqual(results.filter((r) => r.firstBlocked).length, 1);
  assert.strictEqual(results[LIMIT].firstBlocked, true);
  assert.strictEqual(results[LIMIT].windowEndsAt, 1000 + WINDOW_MS);
});

test('limiter starts a new window after a minute', () => {
  const l = createLimiter({ limit: 2, windowMs: 100 });
  assert.deepStrictEqual([l.hit(0), l.hit(1), l.hit(2)].map((r) => r.allowed), [true, true, false]);
  assert.strictEqual(l.hit(100).allowed, true);
  assert.strictEqual(l.hit(150).allowed, true);
  assert.strictEqual(l.hit(160).firstBlocked, true);
});
