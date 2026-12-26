/**
 * Tokenizer for the BM25 docs search (M1).
 *
 * - Latin/digit words are lowercased; hyphen/underscore are allowed inside a word
 *   (e.g. "docker-compose", "pod_name").
 * - Runs of CJK characters produce character bigrams; a single CJK char stays
 *   as a unigram.
 * - Punctuation and whitespace produce no tokens.
 * - Common English stopwords are filtered by default (Chinese bigrams are never
 *   filtered).
 *
 * Public API:
 *   tokenize(text, { removeStopwords = true } = {}) -> string[]
 *   removeEnglishStopwords(tokens) -> string[]
 *   STOPWORDS (Set<string>)
 */

export const STOPWORDS = new Set([
  'a', 'about', 'after', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as', 'at',
  'be', 'because', 'been', 'before', 'being', 'between', 'both', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'doing', 'done', 'down', 'during',
  'each', 'few', 'for', 'from', 'further',
  'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'him', 'his', 'how',
  'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'may', 'me', 'might', 'more', 'most', 'my', 'myself',
  'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'over', 'own',
  'same', 'shall', 'she', 'should', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too',
  'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would',
  'you', 'your', 'yours', 'yourself', 'yourselves',
]);

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const TOKEN_SCAN_RE = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)|([a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*)/g;

export function removeEnglishStopwords(tokens) {
  const out = [];
  for (const token of tokens) {
    if (!CJK_RE.test(token) && STOPWORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

/**
 * @param {string} text
 * @param {{ removeStopwords?: boolean }} [options]
 * @returns {string[]}
 */
export function tokenize(text, { removeStopwords = true } = {}) {
  if (text == null) return [];
  const input = String(text).toLowerCase();
  const tokens = [];
  TOKEN_SCAN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_SCAN_RE.exec(input)) !== null) {
    if (match[1]) {
      const run = match[1];
      if (run.length === 1) {
        tokens.push(run);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    } else if (match[2]) {
      tokens.push(match[2]);
    }
  }
  return removeStopwords ? removeEnglishStopwords(tokens) : tokens;
}
