import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRateLimiter } from '../src/rate-limit.mjs';
import { createQaLogger } from '../src/logger.mjs';

test('per-IP sliding window limit returns retryAfterSeconds and isolates IPs', () => {
  let nowMs = Date.parse('2026-12-26T04:00:00Z');
  const limiter = createRateLimiter({
    rateLimitPerMin: 3,
    dailyRequestCap: 100,
    maxConcurrency: 8,
    now: () => new Date(nowMs),
  });

  assert.deepEqual(limiter.checkIp('10.0.0.1'), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(limiter.checkIp('10.0.0.1'), { allowed: true, retryAfterSeconds: 0 });
  assert.deepEqual(limiter.checkIp('10.0.0.1'), { allowed: true, retryAfterSeconds: 0 });

  const denied = limiter.checkIp('10.0.0.1');
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSeconds >= 1 && denied.retryAfterSeconds <= 60);

  // Rejected attempts are not added to the window.
  assert.equal(limiter.checkIp('10.0.0.2').allowed, true);

  nowMs += 30_000;
  assert.equal(limiter.checkIp('10.0.0.1').allowed, false);

  nowMs += 30_001; // > 60s after the first hit
  assert.equal(limiter.checkIp('10.0.0.1').allowed, true);
});

test('daily cap consumes, peeks, and resets on date rollover in timeZone', () => {
  // 2026-12-26T15:59:00Z = 2026-12-26 23:59 Asia/Shanghai
  let nowMs = Date.parse('2026-12-26T15:59:00Z');
  const limiter = createRateLimiter({
    rateLimitPerMin: 100,
    dailyRequestCap: 2,
    timeZone: 'Asia/Shanghai',
    now: () => new Date(nowMs),
  });

  assert.deepEqual(limiter.peekDaily(), {
    allowed: true,
    used: 0,
    limit: 2,
    dateKey: '2026-12-26',
  });
  assert.equal(limiter.peekDaily().used, 0); // peek does not consume

  const first = limiter.consumeDaily();
  assert.deepEqual(first, { allowed: true, used: 1, limit: 2, dateKey: '2026-12-26' });
  const second = limiter.consumeDaily();
  assert.deepEqual(second, { allowed: true, used: 2, limit: 2, dateKey: '2026-12-26' });
  const third = limiter.consumeDaily();
  assert.deepEqual(third, { allowed: false, used: 2, limit: 2, dateKey: '2026-12-26' });
  assert.equal(limiter.peekDaily().allowed, false);

  // Cross midnight Shanghai (16:01Z = 00:01 next day Asia/Shanghai).
  nowMs = Date.parse('2026-12-26T16:01:00Z');
  assert.deepEqual(limiter.peekDaily(), {
    allowed: true,
    used: 0,
    limit: 2,
    dateKey: '2026-12-27',
  });
  assert.deepEqual(limiter.consumeDaily(), {
    allowed: true,
    used: 1,
    limit: 2,
    dateKey: '2026-12-27',
  });
});

test('daily counter recovers from logger.countQaForDate on startup', (t) => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-rate-limit-test-'));
  t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));

  const fixedNow = new Date('2026-12-26T04:00:00Z'); // 2026-12-26 12:00 Shanghai
  const logger = createQaLogger({
    logDir,
    timeZone: 'Asia/Shanghai',
    now: () => fixedNow,
  });
  logger.logQa({ requestId: 'r1', question: 'q1', answer: 'a1' });
  logger.logQa({ requestId: 'r2', question: 'q2', answer: 'a2' });
  logger.logFeedback({ requestId: 'r1', helpful: true });
  assert.equal(logger.countQaForDate('2026-12-26'), 2);

  const limiter = createRateLimiter({
    dailyRequestCap: 3,
    timeZone: 'Asia/Shanghai',
    now: () => fixedNow,
    logger,
  });
  assert.equal(limiter.getState().dailyUsed, 2);
  assert.deepEqual(limiter.consumeDaily(), {
    allowed: true,
    used: 3,
    limit: 3,
    dateKey: '2026-12-26',
  });
  assert.equal(limiter.consumeDaily().allowed, false);
});

test('concurrency guard acquires/releases and is idempotent', () => {
  const limiter = createRateLimiter({ maxConcurrency: 2 });

  const releaseA = limiter.acquire();
  const releaseB = limiter.acquire();
  assert.equal(typeof releaseA, 'function');
  assert.equal(typeof releaseB, 'function');
  assert.equal(limiter.acquire(), null);
  assert.equal(limiter.getState().activeConcurrency, 2);

  releaseA();
  releaseA(); // double release must not decrement twice
  assert.equal(limiter.getState().activeConcurrency, 1);

  const releaseC = limiter.acquire();
  assert.equal(typeof releaseC, 'function');
  assert.equal(limiter.getState().activeConcurrency, 2);
  assert.equal(limiter.acquire(), null);

  releaseB();
  releaseC();
  assert.equal(limiter.getState().activeConcurrency, 0);
});
