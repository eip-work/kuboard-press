/**
 * OpenAI-compatible streaming chat client (M2) — zero dependencies, uses
 * Node's built-in fetch.
 *
 * Public API:
 *   streamChatCompletion({
 *     baseUrl, model, apiKey, messages, temperature = 0.15,
 *     maxTokens = 2048, timeoutMs = 45000, signal, fetchImpl = fetch,
 *   }) -> async generator yielding:
 *     { type: 'delta', text }
 *     { type: 'done', finishReason, usage }
 *
 * Notes:
 *   - POST `${baseUrl}/chat/completions` with `stream: true`.
 *   - Only `choices[0].delta.content` (string, or array of text parts) is
 *     forwarded. `reasoning` / `reasoning_content` / `reasoning_details` fields
 *     are intentionally ignored so chain-of-thought never reaches the browser.
 *   - Handles SSE chunk boundaries, multi-line `data:` fields, comment lines,
 *     blank-line event dispatch and `[DONE]`.
 *   - Non-2xx responses throw `LlmError` (code `HTTP_ERROR`) including status
 *     and a bounded body summary.
 *   - External `AbortSignal` and total `timeoutMs` are both supported; errors
 *     are thrown as `LlmError` with code `ABORTED` or `TIMEOUT`.
 */

export const DEFAULT_TEMPERATURE = 0.15;
export const DEFAULT_MAX_TOKENS = 2048;
export const DEFAULT_TIMEOUT_MS = 45000;
const MAX_ERROR_BODY_CHARS = 2000;

export class LlmError extends Error {
  constructor(message, { code = 'UPSTREAM_ERROR', status = null, bodySummary = '' } = {}) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.status = status;
    this.bodySummary = bodySummary;
  }
}

function extractContentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') {
        out += part;
      } else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') out += part.text;
        else if (typeof part.content === 'string') out += part.content;
      }
    }
    return out;
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function summarizeBody(text) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (compact.length <= MAX_ERROR_BODY_CHARS) return compact;
  return compact.slice(0, MAX_ERROR_BODY_CHARS) + '…';
}

/**
 * @param {object} options
 * @param {string} options.baseUrl
 * @param {string} options.model
 * @param {string} [options.apiKey]
 * @param {Array<{role: string, content: string}>} options.messages
 * @param {number} [options.temperature]
 * @param {number} [options.maxTokens]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function* streamChatCompletion(options = {}) {
  const {
    baseUrl,
    model,
    apiKey,
    messages,
    temperature = DEFAULT_TEMPERATURE,
    maxTokens = DEFAULT_MAX_TOKENS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    fetchImpl = fetch,
  } = options;

  if (!baseUrl) throw new LlmError('Missing LLM baseUrl', { code: 'CONFIG_ERROR' });
  if (!model) throw new LlmError('Missing LLM model', { code: 'CONFIG_ERROR' });

  const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Number(timeoutMs));
    // Do not keep the event loop alive solely for this timer.
    if (typeof timer.unref === 'function') timer.unref();
  }
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let reader = null;
  let finishedNormally = false;

  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const body = JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true,
    });

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) throw new LlmError('Upstream model request timed out', { code: 'TIMEOUT' });
      if (signal?.aborted) throw new LlmError('Upstream model request was aborted', { code: 'ABORTED' });
      throw new LlmError(`Upstream model request failed: ${err?.message || err}`, {
        code: 'UPSTREAM_ERROR',
      });
    }

    if (!response.ok) {
      let text = '';
      try {
        text = await response.text();
      } catch {
        // ignore body read errors
      }
      const summary = summarizeBody(text);
      throw new LlmError(
        `Upstream model returned HTTP ${response.status}${summary ? `: ${summary}` : ''}`,
        { code: 'HTTP_ERROR', status: response.status, bodySummary: summary },
      );
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const isJsonResponse = contentType.includes('application/json');

    let finishReason = null;
    let usage = null;

    if (isJsonResponse) {
      // Non-streaming fallback for upstreams that ignore `stream: true`.
      let json;
      try {
        json = await response.json();
      } catch (err) {
        if (timedOut) throw new LlmError('Upstream model request timed out', { code: 'TIMEOUT' });
        if (signal?.aborted) throw new LlmError('Upstream model request was aborted', { code: 'ABORTED' });
        throw new LlmError(`Invalid JSON from upstream: ${err?.message || err}`, {
          code: 'UPSTREAM_ERROR',
        });
      }
      const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
      const text = extractContentText(choice?.message?.content ?? choice?.delta?.content);
      if (text) yield { type: 'delta', text };
      finishReason = choice?.finish_reason ?? null;
      usage = json?.usage && typeof json.usage === 'object' ? json.usage : null;
      finishedNormally = true;
      yield { type: 'done', finishReason, usage };
      return;
    }

    if (!response.body) {
      throw new LlmError('Upstream model returned an empty body', { code: 'UPSTREAM_ERROR' });
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let dataLines = [];
    let doneSeen = false;
    let pendingTexts = [];

    const handlePayload = (payload) => {
      const trimmed = payload.trim();
      if (!trimmed) return;
      if (trimmed === '[DONE]') {
        doneSeen = true;
        return;
      }
      let json;
      try {
        json = JSON.parse(trimmed);
      } catch {
        // Ignore non-JSON / malformed SSE payloads.
        return;
      }
      if (json?.usage && typeof json.usage === 'object') usage = json.usage;
      const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
      if (!choice) return;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReason = choice.finish_reason;
      }
      const delta = choice.delta ?? {};
      // Deliberately ignore delta.reasoning / delta.reasoning_content.
      const text = extractContentText(delta.content);
      if (text) pendingTexts.push(text);
    };

    const flushEvent = () => {
      if (!dataLines.length) return;
      const payload = dataLines.join('\n');
      dataLines = [];
      handlePayload(payload);
    };

    const processLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '') {
        flushEvent();
        return;
      }
      if (line.startsWith(':')) return; // SSE comment
      if (line.startsWith('data:')) {
        let value = line.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
      }
      // Other SSE fields (event:, id:, retry:) are ignored.
    };

    const emitPending = () => {
      if (!pendingTexts.length) return [];
      const chunks = pendingTexts;
      pendingTexts = [];
      return chunks;
    };

    while (!doneSeen) {
      let readResult;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (timedOut) throw new LlmError('Upstream model request timed out', { code: 'TIMEOUT' });
        if (signal?.aborted) throw new LlmError('Upstream model request was aborted', { code: 'ABORTED' });
        throw new LlmError(`Upstream stream read failed: ${err?.message || err}`, {
          code: 'UPSTREAM_ERROR',
        });
      }
      const { value, done } = readResult;
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        for (const text of emitPending()) {
          yield { type: 'delta', text };
        }
        if (doneSeen) break;
      }
    }

    if (!doneSeen && buffer.length > 0) {
      processLine(buffer);
      buffer = '';
    }
    if (!doneSeen) {
      flushEvent();
    }
    for (const text of emitPending()) {
      yield { type: 'delta', text };
    }

    finishedNormally = true;
    yield { type: 'done', finishReason, usage };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (reader) {
      try {
        if (!finishedNormally) await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }
}

export default streamChatCompletion;
