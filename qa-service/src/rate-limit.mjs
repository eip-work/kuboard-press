/**
 * In-process rate limiting / capacity guards for the docs Q&A service (M2).
 *
 * Zero dependencies — pure JS with injectable clock.
 *
 * Exports:
 *   createRateLimiter({ rateLimitPerMin, dailyRequestCap, maxConcurrency,
 *                       timeZone, now, logger, windowMs }) -> {
 *     checkIp(ip)        -> { allowed, retryAfterSeconds }
 *     peekDaily()        -> { allowed, used, limit, dateKey }
 *     consumeDaily()     -> { allowed, used, limit, dateKey }
 *     acquire()          -> releaseFn | null
 *     getState()         -> { activeConcurrency, maxConcurrency, dailyUsed, dateKey }
 *   }
 *
 * Semantics:
 *   - Per-IP sliding window of `windowMs` (default 60s); `rateLimitPerMin <= 0`
 *     disables the limit. Rejected calls are NOT recorded in the window.
 *   - Daily global cap keyed by local date (timeZone). The counter is seeded at
 *     startup from the logger's `countQaForDate(today)` (for restarts) and
 *     resets automatically when the date key rolls over. `consumeDaily()`
 *     increments only when allowed; `peekDaily()` is read-only.
 *   - Concurrency semaphore: `acquire()` returns an idempotent `release()`
 *     function, or `null` when all slots are busy.
 */

import { dateKeyInTimeZone, DEFAULT_TIME_ZONE } from './logger.mjs';

export const DEFAULT_RATE_LIMIT_PER_MIN = 20;
export const DEFAULT_DAILY_REQUEST_CAP = 2000;
export const DEFAULT_MAX_CONCURRENCY = 8;
export const DEFAULT_WINDOW_MS = 60_000;

export function createRateLimiter(options = {}) {
  const rateLimitPerMin = Number.isFinite(Number(options.rateLimitPerMin))
    ? Math.max(0, Math.floor(Number(options.rateLimitPerMin)))
    : DEFAULT_RATE_LIMIT_PER_MIN;
  const dailyRequestCap = Number.isFinite(Number(options.dailyRequestCap))
    ? Math.max(0, Math.floor(Number(options.dailyRequestCap)))
    : DEFAULT_DAILY_REQUEST_CAP;
  const maxConcurrency = Number.isFinite(Number(options.maxConcurrency))
    ? Math.max(0, Math.floor(Number(options.maxConcurrency)))
    : DEFAULT_MAX_CONCURRENCY;
  const timeZone = options.timeZone || DEFAULT_TIME_ZONE;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const windowMs =
    Number.isFinite(Number(options.windowMs)) && Number(options.windowMs) > 0
      ? Number(options.windowMs)
      : DEFAULT_WINDOW_MS;
  const logger = options.logger || null;

  /** @type {Map<string, number[]>} timestamps (ms) of accepted hits per IP */
  const ipHits = new Map();
  let ipCheckCounter = 0;

  let currentDateKey = dateKeyInTimeZone(now(), timeZone);
  let dailyUsed = 0;
  if (logger && typeof logger.countQaForDate === 'function') {
    try {
      const recovered = Number(logger.countQaForDate(currentDateKey));
      if (Number.isFinite(recovered) && recovered > 0) dailyUsed = recovered;
    } catch (err) {
      console.error(`[qa-rate-limit] failed to recover daily count: ${err?.message || err}`);
    }
  }

  let activeConcurrency = 0;

  function nowMs() {
    const value = now();
    return value instanceof Date ? value.getTime() : Number(value);
  }

  function rollDateIfNeeded() {
    const today = dateKeyInTimeZone(new Date(nowMs()), timeZone);
    if (today !== currentDateKey) {
      currentDateKey = today;
      dailyUsed = 0;
    }
  }

  function maybeCleanupIpHits(t) {
    ipCheckCounter += 1;
    if (ipCheckCounter % 500 !== 0 && ipHits.size <= 5000) return;
    const cutoff = t - windowMs;
    for (const [key, hits] of ipHits) {
      while (hits.length && hits[0] <= cutoff) hits.shift();
      if (hits.length === 0) ipHits.delete(key);
    }
  }

  function checkIp(ip) {
    const t = nowMs();
    maybeCleanupIpHits(t);
    if (rateLimitPerMin <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const key = typeof ip === 'string' && ip ? ip : 'unknown';
    let hits = ipHits.get(key);
    if (!hits) {
      hits = [];
      ipHits.set(key, hits);
    }
    const cutoff = t - windowMs;
    while (hits.length && hits[0] <= cutoff) hits.shift();

    if (hits.length >= rateLimitPerMin) {
      const retryMs = hits[0] + windowMs - t;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryMs / 1000)),
      };
    }
    hits.push(t);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function peekDaily() {
    rollDateIfNeeded();
    return {
      allowed: dailyUsed < dailyRequestCap,
      used: dailyUsed,
      limit: dailyRequestCap,
      dateKey: currentDateKey,
    };
  }

  function consumeDaily() {
    rollDateIfNeeded();
    if (dailyUsed >= dailyRequestCap) {
      return {
        allowed: false,
        used: dailyUsed,
        limit: dailyRequestCap,
        dateKey: currentDateKey,
      };
    }
    dailyUsed += 1;
    return {
      allowed: true,
      used: dailyUsed,
      limit: dailyRequestCap,
      dateKey: currentDateKey,
    };
  }

  function acquire() {
    if (maxConcurrency > 0 && activeConcurrency >= maxConcurrency) return null;
    activeConcurrency += 1;
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      activeConcurrency = Math.max(0, activeConcurrency - 1);
    };
  }

  function getState() {
    rollDateIfNeeded();
    return {
      activeConcurrency,
      maxConcurrency,
      dailyUsed,
      dailyLimit: dailyRequestCap,
      dateKey: currentDateKey,
    };
  }

  return {
    checkIp,
    peekDaily,
    consumeDaily,
    acquire,
    getState,
  };
}

export default createRateLimiter;
