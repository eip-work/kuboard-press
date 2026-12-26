/**
 * Markdown chunker for Kuboard docs AI Q&A (M1).
 *
 * Zero external dependencies — pure Node.js.
 *
 * Public API:
 *   parseMarkdownDoc(raw) -> { frontmatter, body, description, title, isHome, isSearchDisabled }
 *   chunkMarkdown({ relativePath, raw, lang, urlPath }) -> chunk[]
 *   relPathToUrl(relativePath) -> string
 *   (constants: TARGET_CHUNK_SIZE, MAX_CHUNK_SIZE, OVERLAP_MIN, OVERLAP_MAX)
 */

export const TARGET_CHUNK_SIZE = 800;
// Pre-overlap hard cap. Overlap (up to ~120 chars) is added afterwards, so the
// final chunk body stays around 1200 chars max (code blocks are split safely).
export const MAX_CHUNK_SIZE = 1000;
export const OVERLAP_MIN = 80;
export const OVERLAP_MAX = 120;

const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*)$/;

/**
 * Convert a docs-relative markdown path to its VitePress URL.
 * Matches docs/.vitepress/config.mts `relPathToUrl` (cleanUrls: true):
 *   zh/install/quickstart.md -> /zh/install/quickstart
 *   zh/install/index.md      -> /zh/install/
 */
export function relPathToUrl(relativePath) {
  let p = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  let url = '/' + p.replace(/\.md$/i, '');
  if (url === '/index') {
    url = '/';
  } else if (url.endsWith('/index')) {
    url = url.replace(/\/index$/, '/');
  }
  return url;
}

function normalizeNewlines(raw) {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

function parseFenceOpen(line) {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[2];
  // Backtick fences cannot contain backticks in the info string.
  if (marker[0] === '`' && m[3].includes('`')) return null;
  return { indent: m[1], char: marker[0], length: marker.length, info: m[3].trim(), marker };
}

function isFenceClose(line, fence) {
  const m = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[2][0] === fence.char && m[2].length >= fence.length;
}

function stripClosingHashes(text) {
  return text.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

function parseHeadingLine(line) {
  const m = HEADING_RE.exec(line);
  if (!m) return null;
  const text = stripClosingHashes(m[2]);
  if (!text) return null;
  return { level: m[1].length, text };
}

/**
 * Split Markdown frontmatter from body and extract a few simple fields.
 * Frontmatter is parsed with lightweight line regexes (no YAML dependency);
 * the docs only use flat `description`, `layout`, `search` keys.
 */
export function parseMarkdownDoc(raw) {
  const text = normalizeNewlines(raw);
  let frontmatter = '';
  let body = text;

  const fmMatch = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (fmMatch) {
    frontmatter = fmMatch[1];
    body = text.slice(fmMatch[0].length);
  }

  const descriptionMatch = /^description:[ \t]*(.*)$/m.exec(frontmatter);
  let description = '';
  if (descriptionMatch) {
    description = descriptionMatch[1].trim();
    if (
      description.length >= 2 &&
      ((description.startsWith('"') && description.endsWith('"')) ||
        (description.startsWith("'") && description.endsWith("'")))
    ) {
      description = description.slice(1, -1);
    }
  }

  const isHome = /^layout:[ \t]*home[ \t]*$/m.test(frontmatter);
  const isSearchDisabled = /^search:[ \t]*false[ \t]*$/m.test(frontmatter);

  // Find the first H1 outside fenced code blocks.
  let title = '';
  {
    const lines = body.split('\n');
    let fence = null;
    for (const line of lines) {
      if (fence) {
        if (isFenceClose(line, fence)) fence = null;
        continue;
      }
      const open = parseFenceOpen(line);
      if (open) {
        fence = open;
        continue;
      }
      const h = parseHeadingLine(line);
      if (h && h.level === 1) {
        title = h.text;
        break;
      }
    }
  }

  return { frontmatter, body, description, title, isHome, isSearchDisabled };
}

/**
 * Parse a document body into H2..H6 sections while tracking fenced code blocks.
 * Returns { sections: [{ headings: string[], lines: string[] }], title: string }.
 */
function splitIntoSections(body) {
  const lines = body.split('\n');
  const sections = [];
  const stack = [];
  let current = { headings: [], lines: [] };
  let title = '';
  let fence = null;

  const flush = () => {
    sections.push(current);
  };

  for (const line of lines) {
    if (fence) {
      current.lines.push(line);
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }

    const open = parseFenceOpen(line);
    if (open) {
      fence = open;
      current.lines.push(line);
      continue;
    }

    const heading = parseHeadingLine(line);
    if (heading) {
      if (heading.level === 1) {
        if (!title) title = heading.text;
        // H1 is the page title, never a section splitter; omit the line itself.
        continue;
      }
      flush();
      while (stack.length && stack[stack.length - 1].level >= heading.level) {
        stack.pop();
      }
      stack.push({ level: heading.level, text: heading.text });
      current = { headings: stack.map((s) => s.text), lines: [] };
      continue;
    }

    current.lines.push(line);
  }
  flush();

  return { sections, title };
}

/**
 * Split section lines into top-level units:
 *   - paragraph: consecutive non-blank lines outside fences
 *   - code: a whole fenced code block (blank lines inside are preserved)
 */
function splitUnits(lines) {
  const units = [];
  let paragraph = [];
  let fence = null;
  let codeLines = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const text = paragraph.join('\n').replace(/\s+$/, '');
    if (text.trim()) units.push({ type: 'paragraph', text });
    paragraph = [];
  };

  for (const line of lines) {
    if (fence) {
      codeLines.push(line);
      if (isFenceClose(line, fence)) {
        const closing = line;
        const opening = codeLines[0];
        const inner = codeLines.slice(1, -1);
        units.push({
          type: 'code',
          text: codeLines.join('\n'),
          open: opening,
          close: closing,
          inner,
          fenceChar: fence.char,
          fenceLen: fence.length,
        });
        fence = null;
        codeLines = [];
      }
      continue;
    }

    const open = parseFenceOpen(line);
    if (open) {
      flushParagraph();
      fence = open;
      codeLines = [line];
      continue;
    }

    if (line.trim() === '') {
      flushParagraph();
    } else {
      paragraph.push(line);
    }
  }

  if (fence) {
    // Unclosed fence (malformed markdown): keep it as a code unit and synthesize
    // a closing fence so chunks never contain an unterminated fence.
    const open = codeLines[0];
    const close = open.slice(0, open.indexOf(fence.marker) + fence.length);
    units.push({
      type: 'code',
      text: [...codeLines, close].join('\n'),
      open,
      close,
      inner: codeLines.slice(1),
      fenceChar: fence.char,
      fenceLen: fence.length,
    });
  }
  flushParagraph();

  return units;
}

const SENTENCE_END_RE = /[。！？!?；;]/;

/**
 * Split an overlong paragraph into pieces <= maxLen, preferring sentence
 * boundaries, then whitespace/newlines, then a hard character cut.
 */
function splitLongText(text, maxLen) {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return [trimmed];

  const pieces = [];
  let rest = trimmed;

  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    let cut = -1;

    // Prefer the last sentence terminator within the window (keep at least half).
    const minCut = Math.floor(maxLen * 0.4);
    for (let i = window.length - 1; i >= minCut; i--) {
      const ch = window[i];
      if (SENTENCE_END_RE.test(ch)) {
        cut = i + 1;
        break;
      }
      // English period followed by whitespace
      if (ch === '.' && (i + 1 >= window.length || /\s/.test(window[i + 1]))) {
        cut = i + 1;
        break;
      }
    }
    if (cut < minCut) {
      // Next prefer a newline, then whitespace.
      const nl = window.lastIndexOf('\n');
      if (nl >= minCut) cut = nl + 1;
    }
    if (cut < minCut) {
      const ws = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\t'));
      if (ws >= minCut) cut = ws + 1;
    }
    if (cut < 1) cut = maxLen;

    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}

/**
 * Split an overlong fenced code block into several self-contained chunks.
 * Each piece keeps the original opening/closing fence lines so every chunk's
 * fence is balanced and closed.
 */
function splitLongCodeUnit(unit, maxLen) {
  if (unit.text.length <= maxLen) return [unit];

  const overhead = unit.open.length + unit.close.length + 2; // two '\n'
  const budget = Math.max(80, maxLen - overhead);
  const pieces = [];

  const pushPiece = (lines) => {
    const innerText = lines.join('\n');
    const text = innerText ? `${unit.open}\n${innerText}\n${unit.close}` : `${unit.open}\n${unit.close}`;
    pieces.push({
      type: 'code',
      text,
      open: unit.open,
      close: unit.close,
      inner: lines,
      fenceChar: unit.fenceChar,
      fenceLen: unit.fenceLen,
    });
  };

  let currentLines = [];
  let currentLen = 0;

  const flushLines = () => {
    if (!currentLines.length) return;
    pushPiece(currentLines);
    currentLines = [];
    currentLen = 0;
  };

  for (const rawLine of unit.inner) {
    const line = rawLine;
    if (line.length > budget) {
      flushLines();
      // Split a single huge line on character boundaries.
      for (let i = 0; i < line.length; i += budget) {
        pushPiece([line.slice(i, i + budget)]);
      }
      continue;
    }
    const added = (currentLines.length ? 1 : 0) + line.length;
    if (currentLines.length && currentLen + added > budget) {
      flushLines();
    }
    currentLines.push(line);
    currentLen += added + (currentLines.length === 1 ? 0 : 0);
    // Recompute precisely to account for joining '\n'.
    currentLen = currentLines.reduce((sum, l, idx) => sum + l.length + (idx ? 1 : 0), 0);
  }
  flushLines();

  if (!pieces.length) return [unit];
  return pieces;
}

function prepareUnits(units, maxLen) {
  const out = [];
  for (const unit of units) {
    if (unit.type === 'code') {
      out.push(...splitLongCodeUnit(unit, maxLen));
    } else if (unit.text.length > maxLen) {
      for (const piece of splitLongText(unit.text, maxLen)) {
        out.push({ type: 'paragraph', text: piece });
      }
    } else {
      out.push(unit);
    }
  }
  return out;
}

/**
 * Merge units into bodies of ~TARGET_CHUNK_SIZE unless over MAX_CHUNK_SIZE.
 */
function mergeUnits(units) {
  const bodies = [];
  let cur = [];
  let curLen = 0;

  const flush = () => {
    if (!cur.length) return;
    bodies.push(cur.join('\n\n'));
    cur = [];
    curLen = 0;
  };

  for (const unit of units) {
    const text = unit.text.trim();
    if (!text) continue;
    const addLen = (cur.length ? 2 : 0) + text.length;
    if (cur.length && curLen + addLen > MAX_CHUNK_SIZE) {
      flush();
    }
    if (!cur.length && text.length > MAX_CHUNK_SIZE && unit.type === 'paragraph') {
      // Should have been split already; keep as a safe fallback.
      const pieces = splitLongText(text, MAX_CHUNK_SIZE);
      for (const p of pieces) bodies.push(p);
      continue;
    }
    cur.push(text);
    curLen += (cur.length > 1 ? 2 : 0) + text.length;
    if (curLen >= TARGET_CHUNK_SIZE) flush();
  }
  flush();
  return bodies;
}

/**
 * Pick the overlap tail of the previous chunk body (80~120 chars).
 * Returns '' when the tail would slice through a fenced code block.
 */
function overlapTail(body) {
  if (!body) return '';
  let s = body.slice(-OVERLAP_MAX);
  if (/(^|\n) {0,3}(`{3,}|~{3,})/.test(s)) {
    // Tail touches a fenced code block — skip overlap instead of emitting a
    // dangling fence fragment or bare code lines.
    return '';
  }
  // Trim a leading partial word/sentence when possible, keeping 80~120 chars.
  const maxTrim = Math.max(0, s.length - OVERLAP_MIN);
  let cut = 0;
  for (let i = 0; i < Math.min(maxTrim, OVERLAP_MAX - OVERLAP_MIN); i++) {
    if (/[\s。！？；;.!?，,]/.test(s[i])) cut = i + 1;
  }
  s = s.slice(cut).trim();
  if (s.length < 1) return '';
  return s;
}

function sectionOf(relativePath, lang) {
  const p = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  let rest = p;
  if (lang && rest.startsWith(lang + '/')) {
    rest = rest.slice(lang.length + 1);
  } else if (/^(zh|en)\//.test(rest)) {
    rest = rest.slice(3);
  }
  const slash = rest.indexOf('/');
  if (slash === -1) return '';
  return rest.slice(0, slash);
}

/**
 * Chunk a Markdown document.
 *
 * @param {object} params
 * @param {string} params.relativePath  Path relative to docs dir, e.g. "zh/install/quickstart.md"
 * @param {string} params.raw           Raw Markdown file content
 * @param {string} [params.lang]        Language prefix ("zh" | "en"); inferred from relativePath if omitted
 * @param {string} [params.urlPath]     URL path override; defaults to relPathToUrl(relativePath)
 * @returns {Array<{
 *   id: string, lang: string, url: string, pageTitle: string,
 *   headings: string[], section: string, text: string
 * }>}
 */
export function chunkMarkdown({ relativePath, raw, lang, urlPath }) {
  const normalizedPath = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedLang = lang || (normalizedPath.match(/^(zh|en)\//) || [])[1] || 'zh';
  const doc = parseMarkdownDoc(raw);

  if (doc.isHome || doc.isSearchDisabled) return [];

  const url = urlPath || relPathToUrl(normalizedPath);
  const section = sectionOf(normalizedPath, resolvedLang);

  const { sections, title: h1Title } = splitIntoSections(doc.body);
  const pageTitle =
    doc.title ||
    h1Title ||
    normalizedPath.split('/').pop().replace(/\.md$/i, '') ||
    normalizedPath;

  const chunks = [];
  let idx = 0;

  for (const sectionInfo of sections) {
    const units = prepareUnits(splitUnits(sectionInfo.lines), MAX_CHUNK_SIZE);
    if (!units.length) continue;
    const bodies = mergeUnits(units);
    if (!bodies.length) continue;

    const headingParts = [pageTitle, ...sectionInfo.headings];
    const headingLine = headingParts.join(' > ');

    let prevBody = '';
    for (let i = 0; i < bodies.length; i++) {
      let body = bodies[i].trim();
      if (!body) continue;
      if (i > 0) {
        const tail = overlapTail(prevBody);
        if (tail) {
          body = `${tail}\n\n${body}`;
        }
      }
      const text = `${headingLine}\n${body}`;
      chunks.push({
        id: `${resolvedLang}:${normalizedPath}::${idx}`,
        lang: resolvedLang,
        url,
        pageTitle,
        headings: [...sectionInfo.headings],
        section,
        text,
      });
      idx += 1;
      prevBody = bodies[i];
    }
  }

  return chunks;
}
