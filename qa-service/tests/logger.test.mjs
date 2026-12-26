import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createQaLogger, dateKeyInTimeZone } from '../src/logger.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-logger-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readLines(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('logger writes QA and feedback records with timezone-based date key', (t) => {
  const logDir = makeTempDir(t);
  // 2026-12-26T17:30:00Z is 2026-12-27 01:30 in Asia/Shanghai.
  const fixedNow = new Date('2026-12-26T17:30:00Z');
  const logger = createQaLogger({
    logDir,
    timeZone: 'Asia/Shanghai',
    now: () => fixedNow,
  });

  assert.equal(logger.getDateKey(), '2026-12-27');
  assert.equal(dateKeyInTimeZone(fixedNow, 'Asia/Shanghai'), '2026-12-27');
  assert.equal(dateKeyInTimeZone(fixedNow, 'UTC'), '2026-12-26');

  logger.logQa({
    requestId: 'req-1',
    lang: 'zh',
    question: '如何导入集群',
    answer: '参考 [1]',
    references: [{ index: 1, title: '导入集群', url: '/zh/guide/cluster/import' }],
    latencyMs: 123,
    finishReason: 'stop',
    ipHash: 'abcdef1234567890',
    page: '/zh/guide/cluster/import',
    model: 'kb-website-qa',
  });
  logger.logFeedback({ requestId: 'req-1', helpful: true });

  const filePath = path.join(logDir, 'qa-2026-12-27.jsonl');
  assert.ok(fs.existsSync(filePath));
  const lines = readLines(filePath);
  assert.equal(lines.length, 2);

  assert.equal(lines[0].type, 'qa');
  assert.equal(lines[0].timestamp, fixedNow.toISOString());
  assert.equal(lines[0].requestId, 'req-1');
  assert.equal(lines[0].lang, 'zh');
  assert.equal(lines[0].question, '如何导入集群');
  assert.equal(lines[0].answer, '参考 [1]');
  assert.equal(lines[0].references.length, 1);
  assert.equal(lines[0].latencyMs, 123);
  assert.equal(lines[0].finishReason, 'stop');
  assert.equal(lines[0].ipHash, 'abcdef1234567890');
  assert.equal(lines[0].page, '/zh/guide/cluster/import');

  assert.deepEqual(lines[1], {
    type: 'feedback',
    timestamp: fixedNow.toISOString(),
    requestId: 'req-1',
    helpful: true,
  });

  // countQaForDate counts only type === 'qa' (not feedback).
  assert.equal(logger.countQaForDate('2026-12-27'), 1);
  assert.equal(logger.countQaForDate('2026-12-26'), 0);
});

test('logger cleanup deletes files older than retentionDays (auto at startup + manual)', (t) => {
  const logDir = makeTempDir(t);
  const fixedNow = new Date('2026-12-26T04:00:00Z'); // 2026-12-26 12:00 Asia/Shanghai
  fs.writeFileSync(path.join(logDir, 'qa-2026-11-01.jsonl'), '{"type":"qa"}\n');
  fs.writeFileSync(path.join(logDir, 'qa-2026-12-20.jsonl'), '{"type":"qa"}\n');
  fs.writeFileSync(path.join(logDir, 'notes.txt'), 'keep me\n');

  const logger = createQaLogger({
    logDir,
    retentionDays: 10,
    timeZone: 'Asia/Shanghai',
    now: () => fixedNow,
  });

  // Auto cleanup ran at construction: 2026-11-01 is older than cutoff 2026-12-16.
  assert.equal(fs.existsSync(path.join(logDir, 'qa-2026-11-01.jsonl')), false);
  assert.equal(fs.existsSync(path.join(logDir, 'qa-2026-12-20.jsonl')), true);
  assert.equal(fs.existsSync(path.join(logDir, 'notes.txt')), true);

  // Manual cleanup catches files created later.
  fs.writeFileSync(path.join(logDir, 'qa-2026-12-01.jsonl'), '{"type":"qa"}\n');
  const deleted = logger.cleanup();
  assert.deepEqual(deleted, ['qa-2026-12-01.jsonl']);
  assert.equal(fs.existsSync(path.join(logDir, 'qa-2026-12-01.jsonl')), false);
  assert.equal(fs.existsSync(path.join(logDir, 'qa-2026-12-20.jsonl')), true);
});

test('logger write failures do not throw (fault tolerant)', (t) => {
  const root = makeTempDir(t);
  const fileAsDir = path.join(root, 'not-a-directory');
  fs.writeFileSync(fileAsDir, 'occupied');

  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const logger = createQaLogger({ logDir: path.join(fileAsDir, 'logs') });
    // Neither cleanup at construction nor a write should throw.
    const entry = logger.logQa({ requestId: 'x', question: 'q', answer: 'a' });
    logger.logFeedback({ requestId: 'x', helpful: false });
    assert.equal(entry.type, 'qa');
    assert.ok(errors.length >= 1);
  } finally {
    console.error = originalError;
  }
});
