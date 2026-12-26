import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMarkdownDoc,
  chunkMarkdown,
  relPathToUrl,
  MAX_CHUNK_SIZE,
  OVERLAP_MIN,
  OVERLAP_MAX,
} from '../src/chunker.mjs';

test('relPathToUrl mirrors VitePress cleanUrls (index mapping)', () => {
  assert.equal(relPathToUrl('zh/install/quickstart.md'), '/zh/install/quickstart');
  assert.equal(relPathToUrl('zh/install/index.md'), '/zh/install/');
  assert.equal(relPathToUrl('en/index.md'), '/en/');
  assert.equal(relPathToUrl('en/mcp/step1.md'), '/en/mcp/step1');
  assert.equal(relPathToUrl('\\zh\\guide\\a.md'), '/zh/guide/a');
});

test('parseMarkdownDoc strips frontmatter and extracts fields', () => {
  const raw = [
    '---',
    'description: 一段描述',
    'layout: home',
    '---',
    '',
    '# 页面标题',
    '',
    '正文内容',
  ].join('\n');
  const doc = parseMarkdownDoc(raw);
  assert.equal(doc.description, '一段描述');
  assert.equal(doc.isHome, true);
  assert.equal(doc.isSearchDisabled, false);
  assert.equal(doc.title, '页面标题');
  assert.ok(doc.frontmatter.includes('description: 一段描述'));
  assert.ok(!doc.body.startsWith('---'));
  assert.ok(doc.body.includes('# 页面标题'));
});

test('chunkMarkdown skips layout: home and search: false pages', () => {
  const home = ['---', 'layout: home', '---', '', '# Home', '', 'Hero content'].join('\n');
  assert.deepEqual(chunkMarkdown({ relativePath: 'zh/index.md', raw: home, lang: 'zh' }), []);

  const hidden = ['---', 'search: false', '---', '', '# Hidden', '', 'Body text'].join('\n');
  assert.deepEqual(chunkMarkdown({ relativePath: 'zh/hidden.md', raw: hidden, lang: 'zh' }), []);

  const homeEn = ['---', 'layout: home', '---', '', '# Home EN', '', 'Hero'].join('\n');
  assert.deepEqual(chunkMarkdown({ relativePath: 'en/index.md', raw: homeEn, lang: 'en' }), []);
});

test('chunkMarkdown splits by H2/H3 and builds heading path + metadata', () => {
  const raw = [
    '---',
    'description: 安装快速开始',
    '---',
    '',
    '# 快速开始',
    '',
    '前言段落。',
    '',
    '## 安装步骤',
    '',
    '步骤说明内容。',
    '',
    '### 准备工作',
    '',
    '准备工作的正文。',
    '',
    '## 常见问题',
    '',
    '常见问题的正文。',
  ].join('\n');

  const chunks = chunkMarkdown({
    relativePath: 'zh/install/quickstart.md',
    raw,
    lang: 'zh',
  });

  assert.equal(chunks.length, 4);
  assert.equal(chunks[0].pageTitle, '快速开始');
  assert.deepEqual(chunks[0].headings, []);
  assert.ok(chunks[0].text.startsWith('快速开始\n前言段落'));

  assert.deepEqual(chunks[1].headings, ['安装步骤']);
  assert.ok(chunks[1].text.startsWith('快速开始 > 安装步骤\n步骤说明内容'));

  // H3 resets/pushes onto H2 path
  assert.deepEqual(chunks[2].headings, ['安装步骤', '准备工作']);
  assert.ok(chunks[2].text.startsWith('快速开始 > 安装步骤 > 准备工作\n准备工作的正文'));

  assert.deepEqual(chunks[3].headings, ['常见问题']);

  for (const [i, c] of chunks.entries()) {
    assert.equal(c.id, `zh:zh/install/quickstart.md::${i}`);
    assert.equal(c.lang, 'zh');
    assert.equal(c.url, '/zh/install/quickstart');
    assert.equal(c.section, 'install');
  }
});

test('chunkMarkdown keeps # inside ``` and ~~~ fences out of heading splitting', () => {
  const raw = [
    '# 终端操作',
    '',
    '## 命令示例',
    '',
    '```bash',
    '# 这是代码里的注释，不是标题',
    'echo hello',
    '## 也不是标题',
    '```',
    '',
    '~~~yaml',
    '# tongyang bushi biaoti',
    'key: value',
    '~~~',
    '',
    '## 第二节',
    '',
    '第二节正文。',
  ].join('\n');

  const chunks = chunkMarkdown({ relativePath: 'zh/ops/terminal.md', raw, lang: 'zh' });
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0].headings, ['命令示例']);
  assert.ok(chunks[0].text.includes('# 这是代码里的注释，不是标题'));
  assert.ok(chunks[0].text.includes('## 也不是标题'));
  assert.ok(chunks[0].text.includes('~~~yaml'));
  assert.deepEqual(chunks[1].headings, ['第二节']);
  assert.equal(chunks[1].section, 'ops');
});

test('chunkMarkdown splits long text with overlap and stays within max size', () => {
  const sentence = '这是一段用于测试长文本分块的说明文字，内容需要足够长才能触发切分逻辑。';
  const longParagraph = Array.from({ length: 60 }, () => sentence).join('');
  const raw = ['# 长文档', '', '## 很长的章节', '', longParagraph].join('\n');

  const chunks = chunkMarkdown({ relativePath: 'zh/guide/long.md', raw, lang: 'zh' });
  assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);

  for (let i = 0; i < chunks.length; i++) {
    const body = chunks[i].text.split('\n').slice(1).join('\n');
    assert.ok(body.length <= MAX_CHUNK_SIZE + OVERLAP_MAX + 10, `chunk ${i} too long: ${body.length}`);
    if (i > 0) {
      const prevBody = chunks[i - 1].text.split('\n').slice(1).join('\n');
      const prefix = body.slice(0, OVERLAP_MAX + 5);
      // Overlap keeps 80~120 chars from the tail of the previous chunk body.
      const mustOverlap = prevBody.slice(-OVERLAP_MIN);
      assert.ok(
        prefix.includes(mustOverlap),
        'expected 80-char overlap from previous chunk at start of next chunk',
      );
      assert.ok(prefix.length >= OVERLAP_MIN);
    }
  }
});

test('chunkMarkdown does not break fenced code blocks when splitting long content', () => {
  const codeLines = Array.from({ length: 120 }, (_, i) => `line_${i}: value_${'x'.repeat(20)}`);
  const raw = [
    '# 部署配置',
    '',
    '## 完整配置',
    '',
    '```yaml',
    ...codeLines,
    '```',
    '',
    '配置说明结尾段落。',
  ].join('\n');

  const chunks = chunkMarkdown({ relativePath: 'zh/install/config.md', raw, lang: 'zh' });
  assert.ok(chunks.length >= 2);
  for (const c of chunks) {
    const fences = c.text.split('\n').filter((l) => /^\s{0,3}```/.test(l));
    assert.equal(fences.length % 2, 0, `unbalanced fences in chunk ${c.id}`);
    if (c.text.includes('```yaml')) {
      assert.ok(c.text.includes('```'), 'code chunk must have closing fence');
    }
  }
  // All code lines are preserved somewhere.
  const joined = chunks.map((c) => c.text).join('\n');
  for (const probe of ['line_0:', 'line_60:', 'line_119:']) {
    assert.ok(joined.includes(probe), `missing ${probe}`);
  }
});

test('chunkMarkdown handles English docs and metadata', () => {
  const raw = [
    '---',
    'description: English doc',
    '---',
    '',
    '# Quick Start',
    '',
    'This is the intro paragraph about Kuboard.',
    '',
    '## Install Steps',
    '',
    'Run docker compose to start the service.',
  ].join('\n');

  const chunks = chunkMarkdown({ relativePath: 'en/install/quickstart.md', raw, lang: 'en' });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].pageTitle, 'Quick Start');
  assert.equal(chunks[0].url, '/en/install/quickstart');
  assert.equal(chunks[0].section, 'install');
  assert.equal(chunks[0].lang, 'en');
  assert.equal(chunks[1].id, 'en:en/install/quickstart.md::1');
  assert.deepEqual(chunks[1].headings, ['Install Steps']);
  assert.ok(chunks[1].text.includes('Run docker compose'));
});

test('chunkMarkdown gives empty section for top-level docs and skips empty sections', () => {
  const raw = [
    '# Top Level',
    '',
    '## Empty Heading',
    '',
    '## Real Heading',
    '',
    'Real content.',
  ].join('\n');
  const chunks = chunkMarkdown({ relativePath: 'zh/about.md', raw, lang: 'zh' });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].section, '');
  assert.deepEqual(chunks[0].headings, ['Real Heading']);
});
