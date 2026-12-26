/**
 * Pure-lexical BM25 index (zero dependencies) for the Kuboard docs Q&A (M1).
 *
 * Field weighting: the weighted token list per document is built by merging
 *   - pageTitle tokens with weight 3
 *   - headings (H2..H6 path) tokens with weight 2
 *   - text tokens with weight 1
 * into one weighted term-frequency map, and document length = sum of weighted
 * frequencies. (Note: chunk.text embeds the heading path line, so title/heading
 * terms also contribute their normal weight-1 occurrence via `text`; the
 * effective title/heading boost remains strictly higher than body text.)
 *
 * Standard BM25 scoring with k1 = 1.2, b = 0.75 and a positive IDF form:
 *   idf = ln(1 + (N - df + 0.5) / (df + 0.5))
 *
 * Public API:
 *   new Bm25Index(chunks)
 *   Bm25Index.fromJSON(indexJson) -> Bm25Index
 *   index.search(query, { topK = 8, maxPerPage = 2 }) -> [{ chunk, score }]
 *   index.toJSON() -> { k1, b, chunks }
 */

import { tokenize } from './tokenize.mjs';

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

export const FIELD_WEIGHTS = Object.freeze({
  title: 3,
  headings: 2,
  text: 1,
});

function addWeightedTokens(target, tokens, weight) {
  for (const token of tokens) {
    target.set(token, (target.get(token) || 0) + weight);
  }
}

export class Bm25Index {
  /**
   * @param {Array<{id?: string, pageTitle?: string, headings?: string[], text?: string, url?: string}>} chunks
   * @param {{ k1?: number, b?: number }} [options]
   */
  constructor(chunks = [], options = {}) {
    this.k1 = options.k1 ?? BM25_K1;
    this.b = options.b ?? BM25_B;
    this.chunks = Array.isArray(chunks) ? chunks : [];
    this.N = this.chunks.length;

    /** @type {Map<string, Array<{ docIdx: number, tf: number }>>} */
    this.postings = new Map();
    /** @type {Float64Array} */
    this.docLengths = new Float64Array(this.N);
    /** @type {Map<string, number>} */
    this.idf = new Map();

    let totalLength = 0;
    const df = new Map();

    for (let docIdx = 0; docIdx < this.N; docIdx++) {
      const chunk = this.chunks[docIdx];
      const weighted = new Map();

      addWeightedTokens(weighted, tokenize(chunk.pageTitle || ''), FIELD_WEIGHTS.title);
      addWeightedTokens(
        weighted,
        tokenize(Array.isArray(chunk.headings) ? chunk.headings.join(' ') : ''),
        FIELD_WEIGHTS.headings,
      );
      addWeightedTokens(weighted, tokenize(chunk.text || ''), FIELD_WEIGHTS.text);

      let docLen = 0;
      for (const [term, tf] of weighted) {
        docLen += tf;
        let list = this.postings.get(term);
        if (!list) {
          list = [];
          this.postings.set(term, list);
        }
        list.push({ docIdx, tf });
        df.set(term, (df.get(term) || 0) + 1);
      }
      this.docLengths[docIdx] = docLen;
      totalLength += docLen;
    }

    this.avgdl = this.N > 0 ? totalLength / this.N : 0;

    for (const [term, termDf] of df) {
      this.idf.set(term, Math.log(1 + (this.N - termDf + 0.5) / (termDf + 0.5)));
    }
  }

  /**
   * Build an index from the JSON shape `{ chunks: [...] }` (or a chunks array).
   */
  static fromJSON(indexJson, options = {}) {
    const chunks = Array.isArray(indexJson)
      ? indexJson
      : Array.isArray(indexJson?.chunks)
        ? indexJson.chunks
        : [];
    return new Bm25Index(chunks, options);
  }

  toJSON() {
    return { k1: this.k1, b: this.b, chunks: this.chunks };
  }

  /**
   * @param {string} query
   * @param {{ topK?: number, maxPerPage?: number }} [options]
   * @returns {Array<{ chunk: object, score: number }>}
   */
  search(query, { topK = 8, maxPerPage = 2 } = {}) {
    if (!this.N || topK <= 0) return [];
    const queryTokens = tokenize(query || '');
    if (!queryTokens.length) return [];

    // Query term frequency (a repeated query term contributes proportionally).
    const queryTf = new Map();
    for (const token of queryTokens) {
      queryTf.set(token, (queryTf.get(token) || 0) + 1);
    }

    const scores = new Map();
    for (const [term, qtf] of queryTf) {
      const list = this.postings.get(term);
      if (!list) continue;
      const idf = this.idf.get(term) ?? 0;
      if (idf <= 0) continue;
      for (const { docIdx, tf } of list) {
        const dl = this.docLengths[docIdx];
        const norm = 1 - this.b + (this.b * dl) / (this.avgdl || 1);
        const score = qtf * idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * norm));
        scores.set(docIdx, (scores.get(docIdx) || 0) + score);
      }
    }

    const ranked = [];
    for (const [docIdx, score] of scores) {
      if (score <= 0) continue;
      ranked.push({ docIdx, score, chunk: this.chunks[docIdx] });
    }

    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const idA = String(a.chunk?.id ?? a.docIdx);
      const idB = String(b.chunk?.id ?? b.docIdx);
      return idA.localeCompare(idB);
    });

    const results = [];
    const perPage = new Map();
    const pageLimit = maxPerPage > 0 ? maxPerPage : Infinity;
    for (const item of ranked) {
      if (results.length >= topK) break;
      const page = item.chunk?.url ?? item.chunk?.id ?? '';
      const count = perPage.get(page) || 0;
      if (count >= pageLimit) continue;
      perPage.set(page, count + 1);
      results.push({ chunk: item.chunk, score: item.score });
    }

    return results;
  }
}

export default Bm25Index;
