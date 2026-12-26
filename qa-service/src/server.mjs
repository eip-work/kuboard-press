#!/usr/bin/env node
/**
 * Zero-dependency HTTP Q&A service for the Kuboard docs site (M2).
 *
 * Routes (exact paths):
 *   GET  /api/doc-qa/health    -> service / index / limits info (never leaks API key)
 *   POST /api/doc-qa           -> SSE Q&A stream (meta -> delta* -> done)
 *   POST /api/doc-qa/feedback  -> JSON { requestId, helpful } -> { ok: true }
 *
 * Limits & errors:
 *   - Body limit: 64KB (413 PAYLOAD_TOO_LARGE)
 *   - Validation: 400 INVALID_REQUEST / INVALID_JSON
 *   - Per-IP rate limit: 429 RATE_LIMITED + Retry-After
 *   - Daily global cap: 429 DAILY_LIMIT_EXCEEDED
 *   - Concurrency guard: 503 BUSY + Retry-After
 *   - Upstream failure before stream starts: 502 UPSTREAM_ERROR (JSON)
 *   - Upstream failure mid-stream: SSE `{ type: 'error', ... }` then end
 *   - Unknown path: 404 NOT_FOUND; wrong method: 405 METHOD_NOT_ALLOWED
 *   All JSON errors share the shape { code, message, requestId }.
 *
 * Environment variables (all optional):
 *   DOC_QA_HOST                     default 127.0.0.1
 *   DOC_QA_PORT                     default 8000
 *   DOC_QA_INDEX_PATH               default website/qa-service/data
 *   DOC_QA_LOG_DIR                  default website/qa-service/data/logs
 *   DOC_QA_LOG_RETENTION_DAYS       default 365
 *   DOC_QA_TIMEZONE                 default Asia/Shanghai
 *   DOC_QA_LLM_BASE_URL             default http://k3s:20129/v1
 *   DOC_QA_LLM_MODEL                default kb-website-qa
 *   DOC_QA_LLM_API_KEY              optional; sent as Authorization: Bearer <key>
 *   DOC_QA_LLM_TEMPERATURE          default 0.15
 *   DOC_QA_LLM_MAX_TOKENS           default 2048
 *   DOC_QA_REQUEST_TIMEOUT_MS       default 45000
 *   DOC_QA_MIN_SCORE                default 2.0 (BM25 low-relevance threshold)
 *   DOC_QA_RATE_LIMIT_PER_MIN       default 20 (per IP, 60s sliding window)
 *   DOC_QA_DAILY_REQUEST_CAP        default 2000
 *   DOC_QA_MAX_CONCURRENCY          default 8
 *
 * Programmatic API:
 *   createQaServer({ env, indexDir, indexes, meta, logger, limiter, chat,
 *                    now, quiet }) -> http.Server (server.qaState attached)
 *   loadIndexes(indexDir, { quiet }) -> { indexes, meta }
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Bm25Index } from './bm25.mjs';
import {
  createQaLogger,
  DEFAULT_LOG_DIR,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TIME_ZONE,
} from './logger.mjs';
import {
  createRateLimiter,
  DEFAULT_DAILY_REQUEST_CAP,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_RATE_LIMIT_PER_MIN,
} from './rate-limit.mjs';
import {
  buildMessages,
  buildReferences,
  getNoAnswerText,
  MAX_HISTORY_CONTENT_CHARS,
  MAX_HISTORY_MESSAGES,
  MAX_PAGE_CHARS,
  MAX_QUESTION_CHARS,
} from './prompt.mjs';
import {
  streamChatCompletion,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  DEFAULT_TIMEOUT_MS,
} from './llm.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_INDEX_DIR = path.resolve(__dirname, '..', 'data');
export const DEFAULT_LLM_BASE_URL = 'http://k3s:20129/v1';
export const DEFAULT_LLM_MODEL = 'kb-website-qa';
export const DEFAULT_MIN_SCORE = 2.0;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8000;
export const MAX_BODY_BYTES = 64 * 1024;
export const TOP_K = 8;
export const MAX_PER_PAGE = 2;

const HEALTH_PATH = '/api/doc-qa/health';
const QA_PATH = '/api/doc-qa';
const FEEDBACK_PATH = '/api/doc-qa/feedback';

function envString(env, name, fallback) {
  const value = env?.[name];
  if (typeof value === 'string' && value.trim()) return value.trim();
  return fallback;
}

function envNumber(env, name, fallback, { min = -Infinity, integer = false } = {}) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return integer ? Math.floor(parsed) : parsed;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function writeSse(res, payload) {
  if (res.writableEnded || res.destroyed) return false;
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function writeSseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

function getClientIp(req) {
  const xRealIp = req.headers?.['x-real-ip'];
  if (typeof xRealIp === 'string' && xRealIp.trim()) {
    return xRealIp.trim();
  }
  const xff = req.headers?.['x-forwarded-for'];
  const xffText = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof xffText === 'string' && xffText.trim()) {
    const first = xffText.split(',')[0].trim();
    if (first) return first;
  }
  const remote = req.socket?.remoteAddress;
  return typeof remote === 'string' && remote ? remote : 'unknown';
}

function hashIp(ip) {
  return crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 16);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        finish({
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          message: '请求体过大（最大 64KB）',
        });
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        finish({
          ok: false,
          status: 400,
          code: 'INVALID_REQUEST',
          message: '请求体不能为空',
        });
        return;
      }
      try {
        finish({ ok: true, body: JSON.parse(raw) });
      } catch {
        finish({
          ok: false,
          status: 400,
          code: 'INVALID_JSON',
          message: '请求体不是合法的 JSON',
        });
      }
    });

    req.on('error', () => {
      finish({ ok: false, status: 400, code: 'INVALID_REQUEST', message: '读取请求体失败' });
    });
    req.on('aborted', () => {
      finish({ ok: false, status: 400, code: 'INVALID_REQUEST', message: '请求已中断' });
    });
  });
}

function validateQaRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: '请求体必须是 JSON 对象' };
  }
  if (typeof body.question !== 'string') {
    return { ok: false, message: 'question 必须是非空字符串' };
  }
  const question = body.question.trim();
  if (!question) {
    return { ok: false, message: 'question 不能为空' };
  }
  if (question.length > MAX_QUESTION_CHARS) {
    return { ok: false, message: `question 不能超过 ${MAX_QUESTION_CHARS} 字` };
  }

  let lang = 'zh';
  if (body.lang !== undefined && body.lang !== null && body.lang !== '') {
    if (typeof body.lang !== 'string') {
      return { ok: false, message: "lang 仅支持 'zh' 或 'en'" };
    }
    const normalized = body.lang.trim().toLowerCase();
    if (normalized !== 'zh' && normalized !== 'en') {
      return { ok: false, message: "lang 仅支持 'zh' 或 'en'" };
    }
    lang = normalized;
  }

  let history = [];
  if (Array.isArray(body.history)) {
    for (const item of body.history) {
      if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
      if (typeof item.content !== 'string') continue;
      const content = item.content.trim();
      if (!content) continue;
      history.push({
        role: item.role,
        content: content.slice(0, MAX_HISTORY_CONTENT_CHARS),
      });
    }
    history = history.slice(-MAX_HISTORY_MESSAGES);
  }

  let page = '';
  if (typeof body.page === 'string') {
    page = body.page
      .trim()
      .replace(/[\r\n]+/g, ' ')
      .slice(0, MAX_PAGE_CHARS);
  }

  return { ok: true, value: { question, lang, history, page } };
}

function validateFeedbackRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: '请求体必须是 JSON 对象' };
  }
  const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
  if (!requestId) {
    return { ok: false, message: 'requestId 必须是非空字符串' };
  }
  if (requestId.length > 200) {
    return { ok: false, message: 'requestId 过长' };
  }
  if (typeof body.helpful !== 'boolean') {
    return { ok: false, message: 'helpful 必须是布尔值' };
  }
  return { ok: true, value: { requestId, helpful: body.helpful } };
}

/**
 * Load the prebuilt BM25 indexes from `indexDir`. Throws a clear error when
 * any of the three index files is missing or malformed (never silently falls
 * back to an empty index).
 */
export function loadIndexes(indexDir, { quiet = false } = {}) {
  const dir = indexDir ? path.resolve(String(indexDir)) : DEFAULT_INDEX_DIR;
  const files = {
    zh: path.join(dir, 'qa-index.zh.json'),
    en: path.join(dir, 'qa-index.en.json'),
    meta: path.join(dir, 'qa-index-meta.json'),
  };

  for (const [key, filePath] of Object.entries(files)) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`索引文件缺失 (${key}): ${filePath}，请先运行 pnpm qa:index`);
    }
  }

  const readJson = (filePath, label) => {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw new Error(`索引文件解析失败 (${label}): ${filePath}: ${err?.message || err}`);
    }
    return parsed;
  };

  const zhJson = readJson(files.zh, 'zh');
  const enJson = readJson(files.en, 'en');
  const metaJson = readJson(files.meta, 'meta');

  if (!Array.isArray(zhJson?.chunks)) {
    throw new Error(`索引文件格式错误: ${files.zh} 缺少 chunks 数组`);
  }
  if (!Array.isArray(enJson?.chunks)) {
    throw new Error(`索引文件格式错误: ${files.en} 缺少 chunks 数组`);
  }

  const indexes = {
    zh: Bm25Index.fromJSON(zhJson),
    en: Bm25Index.fromJSON(enJson),
  };

  const meta = {
    docsCommit: metaJson?.docsCommit ?? zhJson.docsCommit ?? 'unknown',
    generatedAt: metaJson?.generatedAt ?? zhJson.generatedAt ?? null,
    counts: metaJson?.counts ?? {
      zh: indexes.zh.N,
      en: indexes.en.N,
      total: indexes.zh.N + indexes.en.N,
    },
    documents: metaJson?.documents ?? null,
  };

  if (!quiet) {
    console.log(
      `[qa-service] index loaded: zh=${indexes.zh.N} chunks, en=${indexes.en.N} chunks, ` +
        `total=${indexes.zh.N + indexes.en.N} (docsCommit=${meta.docsCommit}, generatedAt=${meta.generatedAt})`,
    );
  }

  return { indexes, meta, indexDir: dir };
}

/**
 * Create the Q&A HTTP server.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.indexDir]
 * @param {{ zh: Bm25Index, en: Bm25Index }} [options.indexes] Prebuilt indexes (tests).
 * @param {object} [options.meta] Prebuilt meta (tests).
 * @param {object} [options.logger]
 * @param {object} [options.limiter]
 * @param {Function} [options.chat] Async-generator-compatible chat function.
 * @param {() => Date} [options.now]
 * @param {boolean} [options.quiet]
 */
export function createQaServer(options = {}) {
  const env = options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const quiet = options.quiet === true;

  const host = envString(env, 'DOC_QA_HOST', DEFAULT_HOST);
  const port = envNumber(env, 'DOC_QA_PORT', DEFAULT_PORT, { min: 0, integer: true });

  const timeZone = envString(env, 'DOC_QA_TIMEZONE', DEFAULT_TIME_ZONE);
  const logDir = envString(env, 'DOC_QA_LOG_DIR', DEFAULT_LOG_DIR);
  const logRetentionDays = envNumber(env, 'DOC_QA_LOG_RETENTION_DAYS', DEFAULT_RETENTION_DAYS, {
    min: 0,
    integer: true,
  });

  const llm = {
    baseUrl: envString(env, 'DOC_QA_LLM_BASE_URL', DEFAULT_LLM_BASE_URL),
    model: envString(env, 'DOC_QA_LLM_MODEL', DEFAULT_LLM_MODEL),
    apiKey: envString(env, 'DOC_QA_LLM_API_KEY', ''),
    temperature: envNumber(env, 'DOC_QA_LLM_TEMPERATURE', DEFAULT_TEMPERATURE),
    maxTokens: envNumber(env, 'DOC_QA_LLM_MAX_TOKENS', DEFAULT_MAX_TOKENS, { min: 1, integer: true }),
    timeoutMs: envNumber(env, 'DOC_QA_REQUEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, { min: 1 }),
  };

  const minScore = envNumber(env, 'DOC_QA_MIN_SCORE', DEFAULT_MIN_SCORE, { min: 0 });
  const rateLimitPerMin = envNumber(env, 'DOC_QA_RATE_LIMIT_PER_MIN', DEFAULT_RATE_LIMIT_PER_MIN, {
    min: 0,
    integer: true,
  });
  const dailyRequestCap = envNumber(env, 'DOC_QA_DAILY_REQUEST_CAP', DEFAULT_DAILY_REQUEST_CAP, {
    min: 0,
    integer: true,
  });
  const maxConcurrency = envNumber(env, 'DOC_QA_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY, {
    min: 0,
    integer: true,
  });

  const indexDir = options.indexDir
    ? path.resolve(String(options.indexDir))
    : envString(env, 'DOC_QA_INDEX_PATH', DEFAULT_INDEX_DIR);

  let indexes = options.indexes;
  let meta = options.meta;
  let resolvedIndexDir = indexDir;
  if (!indexes || !meta) {
    const loaded = loadIndexes(indexDir, { quiet });
    indexes = loaded.indexes;
    meta = loaded.meta;
    resolvedIndexDir = loaded.indexDir;
  } else if (!quiet) {
    console.log(
      `[qa-service] index loaded: zh=${indexes.zh.N} chunks, en=${indexes.en.N} chunks ` +
        `(docsCommit=${meta.docsCommit})`,
    );
  }

  const logger =
    options.logger ||
    createQaLogger({
      logDir,
      retentionDays: logRetentionDays,
      timeZone,
      now,
    });

  const limiter =
    options.limiter ||
    createRateLimiter({
      rateLimitPerMin,
      dailyRequestCap,
      maxConcurrency,
      timeZone,
      now,
      logger,
    });

  const chat = typeof options.chat === 'function' ? options.chat : streamChatCompletion;

  const config = {
    host,
    port,
    timeZone,
    indexDir: resolvedIndexDir,
    logDir,
    minScore,
    topK: TOP_K,
    maxPerPage: MAX_PER_PAGE,
    llm,
    limits: {
      rateLimitPerMin,
      dailyRequestCap,
      maxConcurrency,
    },
  };

  const buildHealth = () => ({
    status: 'ok',
    index: {
      docsCommit: meta?.docsCommit ?? 'unknown',
      generatedAt: meta?.generatedAt ?? null,
      counts: meta?.counts ?? {
        zh: indexes.zh.N,
        en: indexes.en.N,
        total: indexes.zh.N + indexes.en.N,
      },
      loaded: Boolean(indexes?.zh && indexes?.en),
    },
    model: {
      baseUrl: llm.baseUrl,
      model: llm.model,
    },
    limits: {
      rateLimitPerMin,
      dailyRequestCap,
      maxConcurrency,
    },
  });

  async function handleHealth(req, res, requestId) {
    if (req.method !== 'GET') {
      sendJson(
        res,
        405,
        { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET 请求', requestId },
        { Allow: 'GET' },
      );
      return;
    }
    sendJson(res, 200, buildHealth());
  }

  async function handleFeedback(req, res, requestId) {
    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST 请求', requestId },
        { Allow: 'POST' },
      );
      return;
    }
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, parsed.status, { code: parsed.code, message: parsed.message, requestId });
      return;
    }
    const validation = validateFeedbackRequest(parsed.body);
    if (!validation.ok) {
      sendJson(res, 400, { code: 'INVALID_REQUEST', message: validation.message, requestId });
      return;
    }
    logger.logFeedback(validation.value);
    sendJson(res, 200, { ok: true });
  }

  async function handleQa(req, res, requestId) {
    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST 请求', requestId },
        { Allow: 'POST' },
      );
      return;
    }

    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, parsed.status, { code: parsed.code, message: parsed.message, requestId });
      return;
    }

    const validation = validateQaRequest(parsed.body);
    if (!validation.ok) {
      sendJson(res, 400, { code: 'INVALID_REQUEST', message: validation.message, requestId });
      return;
    }
    const { question, lang, history, page } = validation.value;

    const ip = getClientIp(req);
    const ipHash = hashIp(ip);
    const clockMs = () => {
      const value = now();
      return value instanceof Date ? value.getTime() : Number(value);
    };
    const startedAt = clockMs();

    // 1. Per-IP rate limit
    const ipResult = limiter.checkIp(ip);
    if (!ipResult.allowed) {
      sendJson(
        res,
        429,
        {
          code: 'RATE_LIMITED',
          message:
            lang === 'en'
              ? 'Too many requests, please try again later.'
              : '请求过于频繁，请稍后再试',
          requestId,
          retryAfterSeconds: ipResult.retryAfterSeconds,
        },
        { 'Retry-After': String(ipResult.retryAfterSeconds) },
      );
      return;
    }

    // 2. Daily global cap (peek before acquiring concurrency so a BUSY
    //    rejection does not consume the daily quota)
    const dailyPeek = limiter.peekDaily();
    if (!dailyPeek.allowed) {
      sendJson(res, 429, {
        code: 'DAILY_LIMIT_EXCEEDED',
        message:
          lang === 'en'
            ? 'Daily AI Q&A request limit reached, please try again tomorrow.'
            : '今日 AI 问答请求已达上限，请明天再试',
        requestId,
        limit: dailyPeek.limit,
        used: dailyPeek.used,
        dateKey: dailyPeek.dateKey,
      });
      return;
    }

    // 3. Concurrency guard
    const release = limiter.acquire();
    if (!release) {
      sendJson(
        res,
        503,
        {
          code: 'BUSY',
          message:
            lang === 'en'
              ? 'The Q&A service is busy, please try again shortly.'
              : '当前问答请求较多，请稍后再试',
          requestId,
        },
        { 'Retry-After': '1' },
      );
      return;
    }

    // Accepted request — commit the daily count.
    const daily = limiter.consumeDaily();
    if (!daily.allowed) {
      release();
      sendJson(res, 429, {
        code: 'DAILY_LIMIT_EXCEEDED',
        message:
          lang === 'en'
            ? 'Daily AI Q&A request limit reached, please try again tomorrow.'
            : '今日 AI 问答请求已达上限，请明天再试',
        requestId,
        limit: daily.limit,
        used: daily.used,
        dateKey: daily.dateKey,
      });
      return;
    }

    let logged = false;
    const logOnce = (record) => {
      if (logged) return;
      logged = true;
      logger.logQa({
        requestId,
        lang,
        question,
        ipHash,
        ...(page ? { page } : {}),
        ...record,
      });
    };

    const upstreamController = new AbortController();
    let clientAborted = false;
    const markClientAborted = () => {
      if (clientAborted) return;
      clientAborted = true;
      try {
        upstreamController.abort();
      } catch {
        // ignore
      }
    };
    req.on('aborted', markClientAborted);
    const onResClose = () => {
      if (!res.writableEnded) markClientAborted();
    };
    res.on('close', onResClose);

    let answer = '';
    let finishReason = null;
    let usage = null;
    let references = [];
    let streamStarted = false;

    const startSse = () => {
      if (streamStarted || res.writableEnded || res.destroyed) return;
      streamStarted = true;
      writeSseHeaders(res);
      writeSse(res, { type: 'meta', requestId, references });
    };

    try {
      const index = indexes[lang] || indexes.zh;
      const searchResults = index.search(question, { topK: TOP_K, maxPerPage: MAX_PER_PAGE });
      const filtered = searchResults.filter(
        (item) => item && item.chunk && Number.isFinite(item.score) && item.score >= minScore,
      );
      const chunks = filtered.map((item) => item.chunk);
      references = buildReferences(chunks);

      const latencyNow = () => Math.max(0, Math.round(clockMs() - startedAt));

      if (!chunks.length) {
        // No relevant docs — skip the model entirely.
        if (clientAborted) {
          logOnce({
            answer,
            references,
            latencyMs: latencyNow(),
            finishReason: 'aborted',
            error: 'client_aborted',
            model: llm.model,
            usage,
          });
          return;
        }
        startSse();
        answer = getNoAnswerText(lang);
        finishReason = 'no_answer';
        writeSse(res, { type: 'delta', text: answer });
        const latencyMs = latencyNow();
        writeSse(res, { type: 'done', requestId, finishReason, latencyMs });
        if (!res.writableEnded && !res.destroyed) res.end();
        logOnce({
          answer,
          references,
          latencyMs,
          finishReason,
          model: llm.model,
          usage,
        });
        return;
      }

      const messages = buildMessages({
        question,
        lang,
        page,
        history,
        chunks,
        references,
      });

      let upstreamErrorMessage = null;
      try {
        for await (const event of chat({
          baseUrl: llm.baseUrl,
          model: llm.model,
          apiKey: llm.apiKey,
          messages,
          temperature: llm.temperature,
          maxTokens: llm.maxTokens,
          timeoutMs: llm.timeoutMs,
          signal: upstreamController.signal,
        })) {
          if (clientAborted) break;
          if (!event) continue;
          if (event.type === 'delta' && typeof event.text === 'string' && event.text.length > 0) {
            if (!streamStarted) startSse();
            answer += event.text;
            writeSse(res, { type: 'delta', text: event.text });
          } else if (event.type === 'done') {
            if (event.finishReason !== undefined && event.finishReason !== null) {
              finishReason = event.finishReason;
            }
            if (event.usage && typeof event.usage === 'object') {
              usage = event.usage;
            }
          }
        }
      } catch (err) {
        if (!clientAborted) {
          upstreamErrorMessage = err?.message || String(err);
        }
      }

      if (clientAborted) {
        logOnce({
          answer,
          references,
          latencyMs: latencyNow(),
          finishReason: finishReason ?? 'aborted',
          error: 'client_aborted',
          model: llm.model,
          usage,
        });
        return;
      }

      if (upstreamErrorMessage) {
        const latencyMs = latencyNow();
        const message =
          lang === 'en'
            ? 'The AI service is temporarily unavailable, please try again later.'
            : 'AI 服务暂时不可用，请稍后重试';
        if (!streamStarted) {
          sendJson(res, 502, {
            code: 'UPSTREAM_ERROR',
            message,
            requestId,
          });
        } else {
          writeSse(res, {
            type: 'error',
            code: 'UPSTREAM_ERROR',
            message,
            requestId,
          });
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        logOnce({
          answer,
          references,
          latencyMs,
          finishReason,
          error: upstreamErrorMessage,
          model: llm.model,
          usage,
        });
        return;
      }

      if (!streamStarted) startSse();
      const latencyMs = latencyNow();
      writeSse(res, { type: 'done', requestId, finishReason, latencyMs });
      if (!res.writableEnded && !res.destroyed) res.end();
      logOnce({
        answer,
        references,
        latencyMs,
        finishReason,
        model: llm.model,
        usage,
      });
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(clockMs() - startedAt));
      const internalMessage = '服务内部错误';
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(res, 500, { code: 'INTERNAL_ERROR', message: internalMessage, requestId });
      } else if (streamStarted && !res.writableEnded && !res.destroyed) {
        writeSse(res, {
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: internalMessage,
          requestId,
        });
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      logOnce({
        answer,
        references,
        latencyMs,
        finishReason,
        error: err?.message || String(err),
        model: llm.model,
        usage,
      });
    } finally {
      req.removeListener?.('aborted', markClientAborted);
      res.removeListener?.('close', onResClose);
      release();
    }
  }

  async function route(req, res) {
    const requestId = crypto.randomUUID();
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { code: 'INVALID_REQUEST', message: '无效的请求路径', requestId });
      return;
    }

    if (pathname === HEALTH_PATH) {
      await handleHealth(req, res, requestId);
      return;
    }
    if (pathname === QA_PATH) {
      await handleQa(req, res, requestId);
      return;
    }
    if (pathname === FEEDBACK_PATH) {
      await handleFeedback(req, res, requestId);
      return;
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not Found', requestId });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      console.error(`[qa-service] unhandled error: ${err?.stack || err}`);
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(res, 500, {
          code: 'INTERNAL_ERROR',
          message: '服务内部错误',
          requestId: crypto.randomUUID(),
        });
      } else if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    });
  });

  server.qaState = { indexes, meta, logger, limiter, config };
  return server;
}

function parsePort(value, fallback) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  return fallback;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isMainModule()) {
  const env = process.env;
  const host = envString(env, 'DOC_QA_HOST', DEFAULT_HOST);
  const port = parsePort(env.DOC_QA_PORT, DEFAULT_PORT);
  let server;
  try {
    server = createQaServer({ env });
  } catch (err) {
    console.error(`[qa-service] 启动失败: ${err?.message || err}`);
    process.exit(1);
  }
  server.listen(port, host, () => {
    console.log(`[qa-service] listening on http://${host}:${port}`);
  });
  server.on('error', (err) => {
    console.error(`[qa-service] server error: ${err?.message || err}`);
    process.exit(1);
  });
  const shutdown = (signal) => {
    console.log(`[qa-service] received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

export default createQaServer;