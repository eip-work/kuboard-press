/**
 * JSONL QA logger for the Kuboard docs Q&A service (M2).
 *
 * Zero dependencies — Node built-ins only.
 *
 * - One JSONL file per day: `<logDir>/qa-YYYY-MM-DD.jsonl` (date key computed
 *   in `timeZone`, default Asia/Shanghai).
 * - Two record types:
 *     { type: 'qa', ... }
 *     { type: 'feedback', ... }
 * - File operations are fault tolerant: missing directories are created on
 *   demand, and write failures are reported via console.error without throwing
 *   (a logging failure must never break a user request).
 * - `retentionDays` (default 365) drives `cleanup()`, which deletes daily log
 *   files older than the retention window. `cleanup()` runs once at startup.
 *
 * Public API:
 *   createQaLogger({ logDir, retentionDays, timeZone, now }) -> {
 *     logQa(record), logFeedback(record), countQaForDate(dateKey),
 *     getDateKey(date?), cleanup()
 *   }
 *   dateKeyInTimeZone(date, timeZone) -> 'YYYY-MM-DD'
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_LOG_DIR = path.resolve(__dirname, '..', 'data', 'logs');
export const DEFAULT_RETENTION_DAYS = 365;
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_FILE_RE = /^qa-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const formatterCache = new Map();

function getDateFormatter(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (formatter) return formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    // Invalid timeZone — fall back to UTC rather than crashing.
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/**
 * Compute a YYYY-MM-DD date key for the given instant in the given time zone.
 * @param {Date|number|string} [date]
 * @param {string} [timeZone]
 * @returns {string}
 */
export function dateKeyInTimeZone(date = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const d = date instanceof Date ? date : new Date(date);
  const validDate = Number.isNaN(d.getTime()) ? new Date() : d;
  const formatter = getDateFormatter(timeZone || DEFAULT_TIME_ZONE);
  const parts = formatter.formatToParts(validDate);
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  return `${year}-${month}-${day}`;
}

/**
 * @param {object} [options]
 * @param {string} [options.logDir]
 * @param {number} [options.retentionDays]
 * @param {string} [options.timeZone]
 * @param {() => Date} [options.now]
 */
export function createQaLogger(options = {}) {
  const logDir = options.logDir ? path.resolve(String(options.logDir)) : DEFAULT_LOG_DIR;
  const retentionDays = Number.isFinite(Number(options.retentionDays))
    ? Math.max(0, Number(options.retentionDays))
    : DEFAULT_RETENTION_DAYS;
  const timeZone = options.timeZone || DEFAULT_TIME_ZONE;
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  function getDateKey(date) {
    if (date === undefined) return dateKeyInTimeZone(now(), timeZone);
    return dateKeyInTimeZone(date, timeZone);
  }

  function appendEntry(entry, date) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const dateKey = getDateKey(date);
      const filePath = path.join(logDir, `qa-${dateKey}.jsonl`);
      fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf8');
    } catch (err) {
      console.error(`[qa-logger] failed to write log: ${err?.message || err}`);
    }
  }

  function logQa(record = {}) {
    const date = now();
    const entry = {
      type: 'qa',
      timestamp: date.toISOString(),
      requestId: record.requestId ?? null,
      lang: record.lang ?? null,
      question: typeof record.question === 'string' ? record.question : '',
      answer: typeof record.answer === 'string' ? record.answer : '',
      references: Array.isArray(record.references) ? record.references : [],
      latencyMs: Number.isFinite(record.latencyMs) ? record.latencyMs : null,
      finishReason: record.finishReason ?? null,
      ipHash: record.ipHash ?? null,
    };
    if (record.error) entry.error = String(record.error);
    if (record.page) entry.page = String(record.page);
    if (record.model) entry.model = String(record.model);
    if (record.usage && typeof record.usage === 'object') entry.usage = record.usage;
    appendEntry(entry, date);
    return entry;
  }

  function logFeedback(record = {}) {
    const date = now();
    const entry = {
      type: 'feedback',
      timestamp: date.toISOString(),
      requestId: record.requestId ?? null,
      helpful: record.helpful === true,
    };
    appendEntry(entry, date);
    return entry;
  }

  function countQaForDate(dateKeyOrDate) {
    const dateKey =
      dateKeyOrDate instanceof Date
        ? getDateKey(dateKeyOrDate)
        : typeof dateKeyOrDate === 'string' && dateKeyOrDate
          ? dateKeyOrDate
          : getDateKey();
    const filePath = path.join(logDir, `qa-${dateKey}.jsonl`);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error(`[qa-logger] failed to read ${filePath}: ${err?.message || err}`);
      }
      return 0;
    }
    let count = 0;
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.type === 'qa') count += 1;
      } catch {
        // Skip malformed lines.
      }
    }
    return count;
  }

  function cleanup() {
    const deleted = [];
    try {
      if (!fs.existsSync(logDir)) return deleted;
      const entries = fs.readdirSync(logDir, { withFileTypes: true });
      if (retentionDays > 0) {
        const cutoffKey = getDateKey(new Date(now().getTime() - retentionDays * DAY_MS));
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const match = LOG_FILE_RE.exec(entry.name);
          if (!match) continue;
          const fileDateKey = match[1];
          if (fileDateKey < cutoffKey) {
            try {
              fs.unlinkSync(path.join(logDir, entry.name));
              deleted.push(entry.name);
            } catch (err) {
              console.error(`[qa-logger] failed to remove ${entry.name}: ${err?.message || err}`);
            }
          }
        }
      }
    } catch (err) {
      console.error(`[qa-logger] cleanup failed: ${err?.message || err}`);
    }
    return deleted;
  }

  // Auto-cleanup once at startup (fault tolerant).
  cleanup();

  return {
    logDir,
    retentionDays,
    timeZone,
    getDateKey,
    logQa,
    logFeedback,
    countQaForDate,
    cleanup,
  };
}

export default createQaLogger;
