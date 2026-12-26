#!/usr/bin/env node
/**
 * Build local BM25 document chunk indexes for zh / en docs (M1).
 *
 * Outputs (under website/qa-service/data/):
 *   qa-index.zh.json  -> { lang, generatedAt, docsCommit, chunks }
 *   qa-index.en.json  -> { lang, generatedAt, docsCommit, chunks }
 *   qa-index-meta.json-> { docsCommit, generatedAt, counts: { zh, en, total }, documents: { zh, en, total } }
 *
 * Usage:
 *   node qa-service/src/build-index.mjs
 *   node qa-service/src/build-index.mjs --docs-dir /path/to/docs
 *   QA_DOCS_DIR=/path/to/docs node qa-service/src/build-index.mjs
 *
 * Zero npm dependencies — Node built-ins only. Idempotent: fixed traversal
 * order, stable chunk ids; timestamps/commit are refreshed each run.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chunkMarkdown, relPathToUrl } from './chunker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEBSITE_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_DOCS_DIR = path.join(WEBSITE_ROOT, 'docs');
const DEFAULT_OUT_DIR = path.resolve(__dirname, '..', 'data');
const LANGS = ['zh', 'en'];

function parseArgs(argv) {
  let docsDir = process.env.QA_DOCS_DIR || '';
  let outDir = process.env.QA_OUT_DIR || '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--docs-dir' && i + 1 < argv.length) {
      docsDir = argv[++i];
    } else if (arg.startsWith('--docs-dir=')) {
      docsDir = arg.slice('--docs-dir='.length);
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = argv[++i];
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    }
  }
  return {
    docsDir: docsDir ? path.resolve(docsDir) : DEFAULT_DOCS_DIR,
    outDir: outDir ? path.resolve(outDir) : DEFAULT_OUT_DIR,
  };
}

function resolveDocsCommit(websiteRoot) {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT.trim();
  try {
    const res = spawnSync('git', ['-C', websiteRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // fall through
  }
  return 'unknown';
}

function walkMarkdownFiles(dir) {
  const files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkMarkdownFiles(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Build indexes for all languages.
 * @param {{ docsDir?: string, outDir?: string, websiteRoot?: string, write?: boolean }} [options]
 */
export function buildIndex(options = {}) {
  const docsDir = options.docsDir ? path.resolve(options.docsDir) : DEFAULT_DOCS_DIR;
  const outDir = options.outDir ? path.resolve(options.outDir) : DEFAULT_OUT_DIR;
  const websiteRoot = options.websiteRoot ? path.resolve(options.websiteRoot) : WEBSITE_ROOT;
  const write = options.write !== false;

  const generatedAt = new Date().toISOString();
  const docsCommit = resolveDocsCommit(websiteRoot);

  const indexes = {};
  const counts = {};
  const documents = {};
  let totalChunks = 0;
  let totalDocs = 0;

  for (const lang of LANGS) {
    const langDir = path.join(docsDir, lang);
    const chunks = [];
    let docCount = 0;
    let skipped = 0;

    if (fs.existsSync(langDir)) {
      for (const file of walkMarkdownFiles(langDir)) {
        const relativePath = path.relative(docsDir, file).split(path.sep).join('/');
        const raw = fs.readFileSync(file, 'utf8');
        const fileChunks = chunkMarkdown({
          relativePath,
          raw,
          lang,
          urlPath: relPathToUrl(relativePath),
        });
        if (fileChunks.length === 0) {
          skipped += 1;
          continue;
        }
        chunks.push(...fileChunks);
        docCount += 1;
      }
    }

    indexes[lang] = { lang, generatedAt, docsCommit, chunks };
    counts[lang] = chunks.length;
    documents[lang] = docCount;
    totalChunks += chunks.length;
    totalDocs += docCount;

    if (write) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, `qa-index.${lang}.json`), JSON.stringify(indexes[lang]) + '\n', 'utf8');
    }

    console.log(
      `[qa:index] ${lang}: ${docCount} docs (skipped ${skipped}) -> ${chunks.length} chunks` +
        (write ? ` -> ${path.join(outDir, `qa-index.${lang}.json`)}` : ''),
    );
  }

  counts.total = totalChunks;
  documents.total = totalDocs;

  const meta = {
    docsCommit,
    generatedAt,
    counts,
    documents,
  };

  if (write) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'qa-index-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
    console.log(`[qa:index] meta -> ${path.join(outDir, 'qa-index-meta.json')}`);
    console.log(
      `[qa:index] total: ${totalDocs} docs, ${totalChunks} chunks (commit ${docsCommit})`,
    );
  }

  return { indexes, meta, outDir };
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
  const { docsDir, outDir } = parseArgs(process.argv.slice(2));
  buildIndex({ docsDir, outDir, websiteRoot: WEBSITE_ROOT, write: true });
}
