import type { QaReference } from './qaMarkdown'

export interface QaHistoryMessage {
  role: 'user' | 'assistant'
  content: string
}

export type QaSseEvent =
  | { type: 'meta'; requestId?: string; references?: QaReference[] }
  | { type: 'delta'; text?: string }
  | { type: 'done'; requestId?: string; finishReason?: string; latencyMs?: number }
  | { type: 'error'; code?: string; message?: string; requestId?: string }
  | { type: string; [key: string]: unknown }

export interface QaHistorySource {
  role: 'user' | 'assistant'
  content: string
  status?: string
}

export const MAX_QA_HISTORY_MESSAGES = 4

/**
 * Build the `history` payload sent to /api/doc-qa: only completed Q&A rounds
 * (assistant status === 'done' with non-empty content), last 2 rounds, no
 * error / stopped / loading placeholders.
 */
export function buildQaHistory(messages: QaHistorySource[]): QaHistoryMessage[] {
  const pairs: Array<[QaHistoryMessage, QaHistoryMessage]> = []

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg.role !== 'assistant' || msg.status !== 'done') continue
    const answer = (msg.content || '').trim()
    if (!answer) continue

    let question = ''
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = messages[j]
      if (prev.role !== 'user') continue
      question = (prev.content || '').trim()
      break
    }
    if (!question) continue

    pairs.push([
      { role: 'user', content: question },
      { role: 'assistant', content: answer },
    ])
  }

  const recent = pairs.slice(-2)
  return recent.flat().slice(-MAX_QA_HISTORY_MESSAGES)
}

function parseSseFrame(frame: string, onEvent: (event: QaSseEvent) => void): void {
  let dataLines: string[] = []
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      let value = line.slice(5)
      if (value.startsWith(' ')) value = value.slice(1)
      dataLines.push(value)
    }
  }
  if (dataLines.length === 0) return
  const payload = dataLines.join('\n').trim()
  if (!payload) return
  try {
    const parsed = JSON.parse(payload)
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
      onEvent(parsed as QaSseEvent)
    }
  } catch {
    // Ignore malformed frames; a single bad frame must not break the stream.
  }
}

/**
 * Incremental SSE parser for `data: <json>\n\n` frames. Supports frames split
 * across chunks, multiple frames in one chunk, multi-line data fields, comments
 * and blank lines.
 */
export function createSseParser(onEvent: (event: QaSseEvent) => void): {
  feed: (text: string) => void
  flush: () => void
} {
  let buffer = ''

  const drain = () => {
    let sepIndex: number
    while ((sepIndex = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sepIndex)
      buffer = buffer.slice(sepIndex + 2)
      if (frame.trim()) parseSseFrame(frame, onEvent)
    }
  }

  return {
    feed(text: string) {
      if (!text) return
      buffer = (buffer + text).replace(/\r\n/g, '\n')
      // A lone trailing '\r' might be the first half of a '\r\n' pair.
      if (buffer.endsWith('\r')) {
        const tail = buffer.slice(0, -1)
        buffer = tail
        drain()
        buffer += '\r'
        return
      }
      drain()
    },
    flush() {
      buffer = buffer.replace(/\r/g, '')
      if (buffer.trim()) {
        const frame = buffer
        buffer = ''
        parseSseFrame(frame, onEvent)
      }
    },
  }
}
