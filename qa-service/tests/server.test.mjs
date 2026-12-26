import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { createQaServer } from '../src/server.mjs';
import { getNoAnswerText } from '../src/prompt.mjs';

const ZH_CHUNKS = [
  {
    id: 'zh:import::0',
    lang: 'zh',
    url: '/zh/guide/cluster/import',
    pageTitle: '导入集群',
    headings: ['使用 kubeconfig 导入'],
    section: 'guide',
    text: '导入集群 > 使用 kubeconfig 导入\n在 Kuboard 中导入 Kubernetes 集群：进入集群列表，点击导入集群，粘贴 kubeconfig 并测试连接。',
  },
  {
    id: 'zh:import::1',
    lang: 'zh',
    url: '/zh/guide/cluster/import',
    pageTitle: '导入集群',
    headings: ['导入后'],
    section: 'guide',
    text: '导入集群 > 导入后\n导入完成后等待同步状态变为 ready。',
  },
  {
    id: 'zh:backup::0',
    lang: 'zh',
    url: '/zh/ops/config-backup',
    pageTitle: '配置备份',
    headings: ['导出'],
    section: 'ops',
    text: '配置备份 > 导出\n在系统设置中导出配置快照 JSON。',
  },
  {
    id: 'zh:proxy::0',
    lang: 'zh',
    url: '/zh/ops/kuboard-proxy',
    pageTitle: 'Kuboard Proxy',
    headings: ['使用'],
    section: 'ops',
    text: 'Kuboard Proxy > 使用\n通过 Kuboard Proxy 访问内部服务。',
  },
];

const EN_CHUNKS = [
  {
    id: 'en:import::0',
    lang: 'en',
    url: '/en/guide/cluster/import',
    pageTitle: 'Import Cluster',
    headings: ['Using kubeconfig'],
    section: 'guide',
    text: 'Import Cluster > Using kubeconfig\nTo import a Kubernetes cluster in Kuboard, open the cluster list, click Import Cluster, paste kubeconfig and test the connection.',
  },
  {
    id: 'en:backup::0',
    lang: 'en',
    url: '/en/ops/config-backup',
    pageTitle: 'Config Backup',
    headings: ['Export'],
    section: 'ops',
    text: 'Config Backup > Export\nExport a JSON snapshot from system settings.',
  },
];

function writeTestIndex(indexDir) {
  fs.mkdirSync(indexDir, { recursive: true });
  fs.writeFileSync(
    path.join(indexDir, 'qa-index.zh.json'),
    JSON.stringify({
      lang: 'zh',
      generatedAt: '2026-01-01T00:00:00.000Z',
      docsCommit: 'testcommit',
      chunks: ZH_CHUNKS,
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(indexDir, 'qa-index.en.json'),
    JSON.stringify({
      lang: 'en',
      generatedAt: '2026-01-01T00:00:00.000Z',
      docsCommit: 'testcommit',
      chunks: EN_CHUNKS,
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(indexDir, 'qa-index-meta.json'),
    JSON.stringify(
      {
        docsCommit: 'testcommit',
        generatedAt: '2026-01-01T00:00:00.000Z',
        counts: { zh: ZH_CHUNKS.length, en: EN_CHUNKS.length, total: ZH_CHUNKS.length + EN_CHUNKS.length },
        documents: { zh: 3, en: 2, total: 5 },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-server-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

async function startQaContext(t, { env = {}, createOptions = {} } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-server-test-'));
  const indexDir = path.join(tmpDir, 'index');
  writeTestIndex(indexDir);
  const logDir = path.join(tmpDir, 'logs');
  const server = createQaServer({
    env: {
      DOC_QA_INDEX_PATH: indexDir,
      DOC_QA_LOG_DIR: logDir,
      DOC_QA_MIN_SCORE: '0.1',
      ...env,
    },
    quiet: true,
    ...createOptions,
  });
  const baseUrl = await listenServer(server);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await closeServer(server);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };
  t.after(close);
  return { tmpDir, indexDir, logDir, server, baseUrl, close };
}

async function startMockUpstream(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
      const record = { method: req.method, url: req.url, headers: req.headers, body, raw };
      requests.push(record);
      try {
        handler(req, res, record);
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(err));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, url, requests };
}

function upstreamSse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function parseSseText(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const dataLines = trimmed
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (dataLines.length) events.push(JSON.parse(dataLines.join('\n')));
  }
  return events;
}

async function postQa(baseUrl, body, headers = {}) {
  return fetch(`${baseUrl}/api/doc-qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function getLogLines(ctx) {
  const dateKey = ctx.server.qaState.logger.getDateKey();
  const filePath = path.join(ctx.logDir, `qa-${dateKey}.jsonl`);
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function sha16(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

test('health returns index/model/limits info and never leaks API key; 404/405 are JSON', async (t) => {
  const ctx = await startQaContext(t, {
    env: {
      DOC_QA_LLM_API_KEY: 'super-secret-key-xyz',
      DOC_QA_LLM_BASE_URL: 'http://example.invalid/v1',
      DOC_QA_LLM_MODEL: 'kb-website-qa',
      DOC_QA_RATE_LIMIT_PER_MIN: '7',
      DOC_QA_DAILY_REQUEST_CAP: '123',
      DOC_QA_MAX_CONCURRENCY: '4',
    },
  });

  const res = await fetch(`${ctx.baseUrl}/api/doc-qa/health`);
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.ok(!raw.includes('super-secret-key-xyz'));
  assert.ok(!raw.toLowerCase().includes('authorization'));
  const body = JSON.parse(raw);
  assert.equal(body.status, 'ok');
  assert.deepEqual(body.index, {
    docsCommit: 'testcommit',
    generatedAt: '2026-01-01T00:00:00.000Z',
    counts: { zh: 4, en: 2, total: 6 },
    loaded: true,
  });
  assert.deepEqual(body.model, {
    baseUrl: 'http://example.invalid/v1',
    model: 'kb-website-qa',
  });
  assert.deepEqual(body.limits, {
    rateLimitPerMin: 7,
    dailyRequestCap: 123,
    maxConcurrency: 4,
  });

  const notFound = await fetch(`${ctx.baseUrl}/api/unknown`);
  assert.equal(notFound.status, 404);
  const nf = await notFound.json();
  assert.equal(nf.code, 'NOT_FOUND');
  assert.equal(typeof nf.message, 'string');
  assert.equal(typeof nf.requestId, 'string');

  const wrongMethod = await fetch(`${ctx.baseUrl}/api/doc-qa`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const wm = await wrongMethod.json();
  assert.equal(wm.code, 'METHOD_NOT_ALLOWED');
  assert.equal(typeof wm.requestId, 'string');

  const healthPost = await fetch(`${ctx.baseUrl}/api/doc-qa/health`, { method: 'POST' });
  assert.equal(healthPost.status, 405);
  const hp = await healthPost.json();
  assert.equal(hp.code, 'METHOD_NOT_ALLOWED');
  assert.equal(typeof hp.requestId, 'string');
});

test('POST /api/doc-qa streams meta/delta/done, strips reasoning, dedupes references, writes log', async (t) => {
  const expectedAnswer = '根据文档，进入集群列表并点击导入集群 [1]。\n\n参考：[1] 导入集群';
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    // Upstream reasoning fields MUST be dropped, never forwarded.
    res.write(
      upstreamSse({
        choices: [
          {
            delta: {
              reasoning_content: 'SECRET_REASONING_CONTENT',
              reasoning: 'SECRET_REASONING_FIELD',
              content: '',
            },
            finish_reason: null,
          },
        ],
      }),
    );
    const part1 = upstreamSse({
      choices: [{ delta: { content: '根据文档，进入集群列表并点击导入集群 [1]。' }, finish_reason: null }],
    });
    // Content as an array of text parts must be concatenated too.
    const part2 = upstreamSse({
      choices: [
        {
          delta: { content: [{ type: 'text', text: '\n\n参考：[1] 导入集群' }] },
          finish_reason: null,
        },
      ],
    });
    const combined = part1 + part2;
    // Split across network chunks (including mid-JSON boundary).
    res.write(combined.slice(0, 19));
    setTimeout(() => {
      res.write(combined.slice(19));
      res.write(
        upstreamSse({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }, 5);
  });

  const ctx = await startQaContext(t, {
    env: {
      DOC_QA_LLM_BASE_URL: mock.url,
      DOC_QA_LLM_MODEL: 'kb-website-qa',
      DOC_QA_LLM_API_KEY: 'test-secret-key-123',
    },
  });

  const question = '如何导入 Kubernetes 集群';
  const page = '/zh/guide/cluster/import';
  const res = await postQa(ctx.baseUrl, {
    question,
    lang: 'zh',
    page,
    history: [
      { role: 'system', content: 'hack' },
      { role: 'user', content: 'old1' },
      { role: 'assistant', content: 'old2' },
      { role: 'user', content: 'q3' },
      { role: 'assistant', content: '*'.repeat(2000) },
      { role: 'user', content: 'q5' },
      { role: 'assistant', content: '' },
    ],
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const events = parseSseText(await res.text());
  assert.equal(events[0].type, 'meta');
  assert.equal(typeof events[0].requestId, 'string');

  // Two chunks from the same URL share reference index 1.
  assert.equal(events[0].references.length, 1);
  assert.deepEqual(events[0].references[0], {
    index: 1,
    title: '导入集群',
    url: '/zh/guide/cluster/import',
    headings: ['使用 kubeconfig 导入'],
  });

  const deltas = events
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('');
  assert.equal(deltas, expectedAnswer);
  assert.ok(!deltas.includes('SECRET_REASONING'));
  assert.ok(!JSON.stringify(events).includes('SECRET_REASONING'));

  const done = events.at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.requestId, events[0].requestId);
  assert.equal(done.finishReason, 'stop');
  assert.equal(typeof done.latencyMs, 'number');
  assert.ok(!events.some((e) => e.type === 'error'));

  // Upstream request checks.
  assert.equal(mock.requests.length, 1);
  const upstreamReq = mock.requests[0];
  assert.equal(upstreamReq.method, 'POST');
  assert.equal(upstreamReq.url, '/v1/chat/completions');
  assert.equal(upstreamReq.headers.authorization, 'Bearer test-secret-key-123');
  assert.equal(upstreamReq.body.model, 'kb-website-qa');
  assert.equal(upstreamReq.body.stream, true);
  assert.equal(upstreamReq.body.max_tokens, 2048);
  assert.equal(upstreamReq.body.temperature, 0.15);

  const msgs = upstreamReq.body.messages;
  // system + last 4 valid history messages + user
  assert.equal(msgs.length, 6);
  assert.equal(msgs[0].role, 'system');
  assert.ok(msgs[0].content.includes('[1] 导入集群 — /zh/guide/cluster/import'));
  assert.ok(msgs[0].content.includes('仅作为参考资料'));
  assert.equal(msgs[1].content, 'old2');
  assert.equal(msgs[2].content, 'q3');
  assert.equal(msgs[3].content.length, 1200);
  assert.equal(msgs[4].content, 'q5');
  assert.equal(msgs[5].role, 'user');
  assert.equal(msgs[5].content, question);

  // Log record.
  const lines = getLogLines(ctx);
  assert.equal(lines.length, 1);
  const log = lines[0];
  assert.equal(log.type, 'qa');
  assert.equal(log.requestId, events[0].requestId);
  assert.equal(log.lang, 'zh');
  assert.equal(log.question, question);
  assert.equal(log.answer, expectedAnswer);
  assert.deepEqual(log.references, events[0].references);
  assert.equal(log.latencyMs, done.latencyMs);
  assert.equal(log.finishReason, 'stop');
  assert.equal(log.ipHash, sha16('127.0.0.1'));
  assert.equal(log.page, page);
  assert.equal(log.usage.total_tokens, 20);
  assert.equal(log.error, undefined);
});

test('English question uses en index, English prompts and references', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      upstreamSse({
        choices: [
          {
            delta: { reasoning_content: 'EN_SECRET_REASONING', content: '' },
            finish_reason: null,
          },
        ],
      }),
    );
    res.write(
      upstreamSse({
        choices: [
          {
            delta: { content: 'Paste kubeconfig and click Import Cluster [1].' },
            finish_reason: null,
          },
        ],
      }),
    );
    res.write(upstreamSse({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const ctx = await startQaContext(t, {
    env: { DOC_QA_LLM_BASE_URL: mock.url },
  });

  const res = await postQa(ctx.baseUrl, {
    question: 'How to import a Kubernetes cluster',
    lang: 'en',
    page: '/en/guide/cluster/import',
  });
  assert.equal(res.status, 200);
  const events = parseSseText(await res.text());
  assert.equal(events[0].type, 'meta');
  assert.deepEqual(events[0].references, [
    {
      index: 1,
      title: 'Import Cluster',
      url: '/en/guide/cluster/import',
      headings: ['Using kubeconfig'],
    },
  ]);
  const deltas = events
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('');
  assert.equal(deltas, 'Paste kubeconfig and click Import Cluster [1].');
  assert.ok(!JSON.stringify(events).includes('EN_SECRET_REASONING'));
  assert.equal(events.at(-1).type, 'done');

  const msgs = mock.requests[0].body.messages;
  assert.ok(msgs[0].content.includes('You are the AI Q&A assistant'));
  assert.ok(msgs[0].content.includes('Reference documentation excerpts'));
  assert.ok(msgs[0].content.includes('[1] Import Cluster — /en/guide/cluster/import'));
  assert.equal(msgs.at(-1).content, 'How to import a Kubernetes cluster');

  const lines = getLogLines(ctx);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].lang, 'en');
  assert.equal(lines[0].answer, 'Paste kubeconfig and click Import Cluster [1].');
});

test('no-match question returns localized noAnswer via SSE without calling upstream', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"should not be called"}');
  });
  const ctx = await startQaContext(t, {
    env: { DOC_QA_LLM_BASE_URL: mock.url },
  });

  const zhRes = await postQa(ctx.baseUrl, { question: 'zzqvbnm xyzplm', lang: 'zh' });
  assert.equal(zhRes.status, 200);
  const zhEvents = parseSseText(await zhRes.text());
  assert.equal(zhEvents[0].type, 'meta');
  assert.deepEqual(zhEvents[0].references, []);
  const zhDeltas = zhEvents
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('');
  assert.equal(zhDeltas, getNoAnswerText('zh'));
  assert.ok(zhDeltas.includes('没有找到'));
  assert.equal(zhEvents.at(-1).type, 'done');
  assert.equal(zhEvents.at(-1).finishReason, 'no_answer');
  assert.equal(mock.requests.length, 0);

  const enRes = await postQa(ctx.baseUrl, { question: 'zzqvbnm xyzplm', lang: 'en' });
  assert.equal(enRes.status, 200);
  const enEvents = parseSseText(await enRes.text());
  const enDeltas = enEvents
    .filter((e) => e.type === 'delta')
    .map((e) => e.text)
    .join('');
  assert.equal(enDeltas, getNoAnswerText('en'));
  assert.ok(enDeltas.includes("couldn't find"));
  assert.equal(mock.requests.length, 0);

  const lines = getLogLines(ctx);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].finishReason, 'no_answer');
  assert.equal(lines[0].answer, getNoAnswerText('zh'));
  assert.deepEqual(lines[0].references, []);
  assert.equal(lines[1].finishReason, 'no_answer');
  assert.equal(lines[1].answer, getNoAnswerText('en'));
  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 2);
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
});

test('low relevance score threshold skips upstream and returns noAnswer', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"should not be called"}');
  });
  const ctx = await startQaContext(t, {
    env: {
      DOC_QA_LLM_BASE_URL: mock.url,
      DOC_QA_MIN_SCORE: '999',
    },
  });
  const res = await postQa(ctx.baseUrl, { question: '如何导入 Kubernetes 集群', lang: 'zh' });
  assert.equal(res.status, 200);
  const events = parseSseText(await res.text());
  assert.deepEqual(events[0].references, []);
  assert.equal(events.at(-1).finishReason, 'no_answer');
  assert.equal(mock.requests.length, 0);
});

test('validation errors and oversized body return structured errors without consuming quota', async (t) => {
  const ctx = await startQaContext(t, {});

  const badJson = await fetch(`${ctx.baseUrl}/api/doc-qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(badJson.status, 400);
  const badJsonBody = await badJson.json();
  assert.equal(badJsonBody.code, 'INVALID_JSON');
  assert.equal(typeof badJsonBody.requestId, 'string');

  const invalidCases = [
    {},
    { question: '   ' },
    { question: 'a'.repeat(1001) },
    { question: 'hello', lang: 'fr' },
    { question: 'hello', lang: 123 },
  ];
  for (const payload of invalidCases) {
    const res = await postQa(ctx.baseUrl, payload);
    assert.equal(res.status, 400, JSON.stringify(payload));
    const body = await res.json();
    assert.equal(body.code, 'INVALID_REQUEST');
    assert.equal(typeof body.message, 'string');
    assert.equal(typeof body.requestId, 'string');
  }

  const hugePayload = JSON.stringify({ question: 'hello', pad: 'x'.repeat(70 * 1024) });
  const huge = await fetch(`${ctx.baseUrl}/api/doc-qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: hugePayload,
  });
  assert.equal(huge.status, 413);
  const hugeBody = await huge.json();
  assert.equal(hugeBody.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(typeof hugeBody.requestId, 'string');

  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 0);
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
  assert.equal(getLogLines(ctx).length, 0);
});

test('per-IP rate limit returns 429 with Retry-After and does not consume daily quota', async (t) => {
  const ctx = await startQaContext(t, {
    env: { DOC_QA_RATE_LIMIT_PER_MIN: '2' },
  });

  const body = { question: 'zzqvbnm xyzplm', lang: 'zh' };
  const r1 = await postQa(ctx.baseUrl, body);
  const r2 = await postQa(ctx.baseUrl, body);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  await r1.text();
  await r2.text();

  const r3 = await postQa(ctx.baseUrl, body);
  assert.equal(r3.status, 429);
  const retryAfter = Number(r3.headers.get('retry-after'));
  assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1);
  const json = await r3.json();
  assert.equal(json.code, 'RATE_LIMITED');
  assert.equal(json.requestId.length > 0, true);
  assert.equal(json.retryAfterSeconds, retryAfter);
  assert.equal(typeof json.message, 'string');

  // Different X-Real-IP has its own bucket.
  const r4 = await postQa(
    ctx.baseUrl,
    { question: 'zzqvbnm xyzplm', lang: 'en' },
    { 'x-real-ip': '9.9.9.9' },
  );
  assert.equal(r4.status, 200);
  await r4.text();

  // X-Forwarded-For first segment is used when X-Real-IP is absent.
  const r5 = await postQa(
    ctx.baseUrl,
    { question: 'zzqvbnm xyzplm', lang: 'en' },
    { 'x-forwarded-for': '7.7.7.7, 10.0.0.1' },
  );
  assert.equal(r5.status, 200);
  await r5.text();

  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 4);
  const lines = getLogLines(ctx);
  assert.equal(lines.length, 4);
  assert.equal(lines[2].ipHash, sha16('9.9.9.9'));
  assert.equal(lines[3].ipHash, sha16('7.7.7.7'));
});

test('daily cap returns 429 DAILY_LIMIT_EXCEEDED and recovers count from today log after restart', async (t) => {
  const tmpDir = makeTempDir(t);
  const indexDir = path.join(tmpDir, 'index');
  writeTestIndex(indexDir);
  const logDir = path.join(tmpDir, 'logs');
  const fixedNow = new Date('2026-12-26T04:00:00Z'); // 2026-12-26 12:00 Shanghai
  const env = {
    DOC_QA_INDEX_PATH: indexDir,
    DOC_QA_LOG_DIR: logDir,
    DOC_QA_MIN_SCORE: '0.1',
    DOC_QA_DAILY_REQUEST_CAP: '2',
  };
  const payload = { question: 'zzqvbnm xyzplm', lang: 'zh' };

  const server1 = createQaServer({ env, quiet: true, now: () => fixedNow });
  const url1 = await listenServer(server1);
  const first = await postQa(url1, payload);
  assert.equal(first.status, 200);
  await first.text();
  assert.equal(server1.qaState.limiter.getState().dailyUsed, 1);
  await closeServer(server1);

  // Log file date key follows Asia/Shanghai (fixedNow -> 2026-12-26).
  assert.ok(fs.existsSync(path.join(logDir, 'qa-2026-12-26.jsonl')));

  const server2 = createQaServer({ env, quiet: true, now: () => fixedNow });
  const url2 = await listenServer(server2);
  t.after(() => closeServer(server2));

  // Recovered from logger.countQaForDate('2026-12-26') === 1.
  assert.equal(server2.qaState.limiter.getState().dailyUsed, 1);

  const second = await postQa(url2, payload);
  assert.equal(second.status, 200);
  await second.text();
  assert.equal(server2.qaState.limiter.getState().dailyUsed, 2);

  const third = await postQa(url2, payload);
  assert.equal(third.status, 429);
  const json = await third.json();
  assert.equal(json.code, 'DAILY_LIMIT_EXCEEDED');
  assert.ok(json.message.includes('今日 AI 问答请求已达上限'));
  assert.equal(json.limit, 2);
  assert.equal(json.used, 2);
  assert.equal(json.dateKey, '2026-12-26');
  assert.equal(typeof json.requestId, 'string');

  // Rejected request consumed no quota and wrote no log.
  assert.equal(server2.qaState.limiter.getState().dailyUsed, 2);
  const filePath = path.join(logDir, 'qa-2026-12-26.jsonl');
  const lines = fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
});

test('concurrency guard returns 503 BUSY without consuming daily quota', async (t) => {
  const ctx = await startQaContext(t, {
    env: { DOC_QA_MAX_CONCURRENCY: '1' },
  });
  const release = ctx.server.qaState.limiter.acquire();
  assert.equal(typeof release, 'function');

  const body = { question: 'zzqvbnm xyzplm', lang: 'zh' };
  const busy = await postQa(ctx.baseUrl, body);
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '1');
  const busyJson = await busy.json();
  assert.equal(busyJson.code, 'BUSY');
  assert.equal(typeof busyJson.message, 'string');
  assert.equal(typeof busyJson.requestId, 'string');
  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 0);
  assert.equal(getLogLines(ctx).length, 0);

  release();
  const ok = await postQa(ctx.baseUrl, body);
  assert.equal(ok.status, 200);
  await ok.text();
  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 1);
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
});

test('feedback endpoint writes log and validates input', async (t) => {
  const ctx = await startQaContext(t, {});
  const qaRes = await postQa(ctx.baseUrl, { question: 'zzqvbnm xyzplm', lang: 'zh' });
  assert.equal(qaRes.status, 200);
  const events = parseSseText(await qaRes.text());
  const requestId = events[0].requestId;

  const fbRes = await fetch(`${ctx.baseUrl}/api/doc-qa/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, helpful: true }),
  });
  assert.equal(fbRes.status, 200);
  assert.deepEqual(await fbRes.json(), { ok: true });

  const lines = getLogLines(ctx);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].type, 'feedback');
  assert.equal(lines[1].requestId, requestId);
  assert.equal(lines[1].helpful, true);
  assert.equal(typeof lines[1].timestamp, 'string');

  const bad = await fetch(`${ctx.baseUrl}/api/doc-qa/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, helpful: 'yes' }),
  });
  assert.equal(bad.status, 400);
  const badJson = await bad.json();
  assert.equal(badJson.code, 'INVALID_REQUEST');

  const missing = await fetch(`${ctx.baseUrl}/api/doc-qa/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ helpful: false }),
  });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'INVALID_REQUEST');
  assert.equal(getLogLines(ctx).length, 2);
});

test('upstream error before stream starts returns 502 JSON and logs error', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"boom-secret"}');
  });
  const ctx = await startQaContext(t, {
    env: {
      DOC_QA_LLM_BASE_URL: mock.url,
      DOC_QA_LLM_API_KEY: 'secret-key-should-not-leak',
    },
  });

  const res = await postQa(ctx.baseUrl, { question: '如何导入 Kubernetes 集群', lang: 'zh' });
  assert.equal(res.status, 502);
  const raw = await res.text();
  assert.ok(!raw.includes('boom-secret'));
  assert.ok(!raw.includes('secret-key-should-not-leak'));
  const json = JSON.parse(raw);
  assert.equal(json.code, 'UPSTREAM_ERROR');
  assert.equal(typeof json.message, 'string');
  assert.equal(typeof json.requestId, 'string');

  const lines = getLogLines(ctx);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].type, 'qa');
  assert.equal(lines[0].answer, '');
  assert.ok(lines[0].error && lines[0].error.includes('HTTP 500'));
  assert.equal(lines[0].finishReason, null);
  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 1);
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
  assert.equal(mock.requests.length, 1);
});

test('upstream error mid-stream sends SSE error event and logs partial answer', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      upstreamSse({
        choices: [{ delta: { content: '部分回答' }, finish_reason: null }],
      }),
    );
    setTimeout(() => {
      res.destroy();
    }, 20);
  });
  const ctx = await startQaContext(t, {
    env: { DOC_QA_LLM_BASE_URL: mock.url },
  });

  const res = await postQa(ctx.baseUrl, { question: '如何导入 Kubernetes 集群', lang: 'zh' });
  assert.equal(res.status, 200);
  const events = parseSseText(await res.text());
  assert.equal(events[0].type, 'meta');
  const delta = events.find((e) => e.type === 'delta');
  assert.equal(delta.text, '部分回答');
  const errEvent = events.find((e) => e.type === 'error');
  assert.ok(errEvent);
  assert.equal(errEvent.code, 'UPSTREAM_ERROR');
  assert.equal(typeof errEvent.requestId, 'string');
  assert.ok(!events.some((e) => e.type === 'done'));

  const lines = getLogLines(ctx);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].answer, '部分回答');
  assert.ok(lines[0].error);
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
  assert.equal(ctx.server.qaState.limiter.getState().dailyUsed, 1);
});

test('client abort aborts upstream, logs client_aborted and releases concurrency', async (t) => {
  const mock = await startMockUpstream(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      upstreamSse({
        choices: [{ delta: { content: '正在生成' }, finish_reason: null }],
      }),
    );
    const timer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(
          upstreamSse({
            choices: [{ delta: { content: '…' }, finish_reason: null }],
          }),
        );
      }
    }, 50);
    const stop = () => clearInterval(timer);
    res.on('close', stop);
    req.on('close', stop);
  });
  const ctx = await startQaContext(t, {
    env: { DOC_QA_LLM_BASE_URL: mock.url },
  });

  const controller = new AbortController();
  const res = await fetch(`${ctx.baseUrl}/api/doc-qa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '如何导入 Kubernetes 集群', lang: 'zh' }),
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('"type":"delta"')) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.ok(text.includes('正在生成'));
  controller.abort();
  try {
    await reader.cancel();
  } catch {
    // ignore
  }

  const lines = await waitFor(() => {
    const current = getLogLines(ctx);
    return current.length >= 1 ? current : null;
  });
  const log = lines[0];
  assert.equal(log.type, 'qa');
  assert.equal(log.error, 'client_aborted');
  assert.ok(log.answer.startsWith('正在生成'));
  assert.equal(ctx.server.qaState.limiter.getState().activeConcurrency, 0);
});

test('missing index files cause a clear startup error (never silent empty index)', () => {
  assert.throws(
    () => createQaServer({ env: { DOC_QA_INDEX_PATH: '/tmp/definitely-missing-qa-index-dir' }, quiet: true }),
    /索引文件缺失/,
  );
});
