/**
 * Safe markdown renderer for LLM answers in the docs AI assistant.
 *
 * Security model:
 * - Every piece of text is HTML-escaped BEFORE any markdown-to-HTML conversion.
 * - Only http/https URLs, same-site relative paths and hash anchors are allowed
 *   as links. Any other protocol (javascript:, data:, vbscript:, protocol-relative
 *   //host, ...) drops the link and keeps the label text only.
 * - Raw HTML (including <script>, <img onerror=...>) can never survive because
 *   angle brackets are escaped first.
 */

export interface QaReference {
  index: number
  title: string
  url: string
  headings?: string[]
}

export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Allow only safe link targets. Returns '' when the URL should be dropped.
 */
export function sanitizeQaUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const url = raw.trim()
  if (!url) return ''
  // Reject control characters (can be used to smuggle schemes).
  if (/[\u0000-\u001f\u007f]/.test(url)) return ''
  if (url.startsWith('#')) return url
  if (url.startsWith('/') && !url.startsWith('//')) return url
  if (url.startsWith('./') || url.startsWith('../')) return url
  if (/^https?:\/\//i.test(url)) return url
  return ''
}

function isExternalUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

function renderTextAndCitations(raw: string, refs: Map<number, QaReference>): string {
  let out = escapeHtml(raw)
  // **bold**
  out = out.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>')
  // Citation markers [1], [12] — link only when we actually have that reference
  out = out.replace(/\[(\d{1,3})\]/g, (match, numText: string) => {
    const index = Number(numText)
    const ref = refs.get(index)
    if (!ref) return match
    const url = sanitizeQaUrl(ref.url)
    if (!url) return match
    const external = isExternalUrl(url)
    const title = escapeHtml(ref.title || `[${index}]`)
    return (
      `<a class="kb-qa-cite" href="${escapeHtml(url)}" title="${title}"` +
      `${external ? ' target="_blank" rel="noopener noreferrer"' : ''}>[${index}]</a>`
    )
  })
  return out
}

function renderInlineText(raw: string, refs: Map<number, QaReference>): string {
  // [label](url) — sanitize scheme; invalid links keep only the label text.
  const linkRe = /\[([^\]\n]+)\]\(([^)\s]+)\)/g
  let out = ''
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = linkRe.exec(raw)) !== null) {
    out += renderTextAndCitations(raw.slice(lastIndex, match.index), refs)
    const label = match[1]
    const url = sanitizeQaUrl(match[2])
    if (url) {
      const external = isExternalUrl(url)
      out +=
        `<a class="kb-qa-link" href="${escapeHtml(url)}"` +
        `${external ? ' target="_blank" rel="noopener noreferrer nofollow"' : ''}>` +
        `${renderTextAndCitations(label, refs)}</a>`
    } else {
      out += renderTextAndCitations(label, refs)
    }
    lastIndex = linkRe.lastIndex
  }
  out += renderTextAndCitations(raw.slice(lastIndex), refs)
  return out
}

function renderInline(raw: string, refs: Map<number, QaReference>): string {
  // Split inline code out first so its content is escaped verbatim and never
  // treated as bold / links / citations.
  const codeRe = /`([^`\n]+)`/g
  let out = ''
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = codeRe.exec(raw)) !== null) {
    out += renderInlineText(raw.slice(lastIndex, match.index), refs)
    out += `<code class="kb-qa-inline-code">${escapeHtml(match[1])}</code>`
    lastIndex = codeRe.lastIndex
  }
  out += renderInlineText(raw.slice(lastIndex), refs)
  return out
}

export function renderQaMarkdown(text: unknown, references?: QaReference[] | null): string {
  const source = typeof text === 'string' ? text : ''
  if (!source.trim()) return ''

  const refs = new Map<number, QaReference>()
  if (Array.isArray(references)) {
    for (const ref of references) {
      if (ref && typeof ref.index === 'number' && Number.isFinite(ref.index)) {
        refs.set(ref.index, ref)
      }
    }
  }

  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let html = ''
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block: content escaped verbatim, no <br> or inline markdown.
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1 // skip closing fence
      html += `<pre class="kb-qa-pre"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`
      continue
    }

    if (!line.trim()) {
      i += 1
      continue
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]) && !/^\s*```/.test(lines[i])) {
        items.push(renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''), refs))
        i += 1
      }
      html += `<ul class="kb-qa-list">${items.map((it) => `<li>${it}</li>`).join('')}</ul>`
      continue
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(renderInline(lines[i].replace(/^\s*\d+[.)]\s+/, ''), refs))
        i += 1
      }
      html += `<ol class="kb-qa-list">${items.map((it) => `<li>${it}</li>`).join('')}</ol>`
      continue
    }

    // Simple heading line
    const heading = line.match(/^\s*#{1,6}\s+(.+)$/)
    if (heading) {
      html += `<p class="kb-qa-p kb-qa-heading"><strong>${renderInline(heading[1], refs)}</strong></p>`
      i += 1
      continue
    }

    // Paragraph: consecutive text lines joined with <br>
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*#{1,6}\s+/.test(lines[i])
    ) {
      para.push(renderInline(lines[i], refs))
      i += 1
    }
    html += `<p class="kb-qa-p">${para.join('<br>')}</p>`
  }

  return html
}
