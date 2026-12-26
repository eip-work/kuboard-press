import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, STOPWORDS } from '../src/tokenize.mjs';
import { Bm25Index } from '../src/bm25.mjs';

test('tokenize produces English words and Chinese bigrams (unigram for single char)', () => {
  assert.deepEqual(tokenize('Kuboard 安装指南'), ['kuboard', '安装', '装指', '指南']);
  assert.deepEqual(tokenize('中'), ['中']);
  assert.deepEqual(tokenize('docker-compose pod_name', { removeStopwords: false }), [
    'docker-compose',
    'pod_name',
  ]);
  assert.ok(STOPWORDS.has('the'));
  assert.deepEqual(tokenize('the of and'), []);
});

test('BM25 Chinese bigram query finds the relevant chunk', () => {
  const chunks = [
    {
      id: 'zh:a::0',
      url: '/zh/install/quickstart',
      pageTitle: '快速开始',
      headings: ['安装步骤'],
      text: '快速开始 > 安装步骤\n使用 docker compose 启动 Kuboard 服务。',
    },
    {
      id: 'zh:b::0',
      url: '/zh/ops/audit-log',
      pageTitle: '审计日志',
      headings: ['查询审计事件'],
      text: '审计日志 > 查询审计事件\n按操作类型和时间范围筛选审计事件记录。',
    },
    {
      id: 'zh:c::0',
      url: '/zh/guide/cluster/import',
      pageTitle: '导入集群',
      headings: ['凭据'],
      text: '导入集群 > 凭据\n填写 kubeconfig 凭据并测试连接。',
    },
  ];

  const index = new Bm25Index(chunks);
  const results = index.search('审计事件记录');
  assert.ok(results.length > 0);
  assert.equal(results[0].chunk.id, 'zh:b::0');
  assert.ok(results[0].score > 0);
});

test('BM25 English query finds the relevant chunk', () => {
  const chunks = [
    {
      id: 'en:a::0',
      url: '/en/install/quickstart',
      pageTitle: 'Quick Start',
      headings: ['Install Steps'],
      text: 'Quick Start > Install Steps\nRun docker compose to start Kuboard.',
    },
    {
      id: 'en:b::0',
      url: '/en/mcp/overview',
      pageTitle: 'MCP Overview',
      headings: ['Authentication'],
      text: 'MCP Overview > Authentication\nCreate an access key for the agent.',
    },
  ];
  const index = new Bm25Index(chunks);
  const results = index.search('docker compose');
  assert.ok(results.length >= 1);
  assert.equal(results[0].chunk.id, 'en:a::0');
});

test('BM25 weights pageTitle/headings higher than body text', () => {
  const titleChunk = {
    id: 'a::0',
    url: '/a',
    pageTitle: 'Backup Snapshot Guide',
    headings: [],
    text: 'Backup Snapshot Guide\nThis page explains how to operate.',
  };
  const bodyChunk = {
    id: 'b::0',
    url: '/b',
    pageTitle: 'General Operations',
    headings: [],
    text: 'General Operations\nThis page mentions snapshot once among many other unrelated topic words about cluster monitoring and alerts metrics dashboards.',
  };
  const index = new Bm25Index([bodyChunk, titleChunk]);
  const results = index.search('snapshot');
  assert.equal(results.length, 2);
  assert.equal(results[0].chunk.id, 'a::0', 'title match should outrank single body mention');
  assert.ok(results[0].score > results[1].score);
});

test('BM25 respects maxPerPage per url', () => {
  const chunks = [
    { id: 'p::0', url: '/zh/same', pageTitle: 'Map', headings: [], text: 'Map\nredis 集群 配置 一' },
    { id: 'p::1', url: '/zh/same', pageTitle: 'Map', headings: [], text: 'Map\nredis 集群 配置 二' },
    { id: 'p::2', url: '/zh/same', pageTitle: 'Map', headings: [], text: 'Map\nredis 集群 配置 三' },
    { id: 'q::0', url: '/zh/other', pageTitle: 'Other', headings: [], text: 'Other\nredis 集群 配置 其他' },
  ];
  const index = new Bm25Index(chunks);
  const results = index.search('redis 集群', { topK: 8, maxPerPage: 2 });
  const sameCount = results.filter((r) => r.chunk.url === '/zh/same').length;
  assert.equal(sameCount, 2);
  assert.ok(results.some((r) => r.chunk.url === '/zh/other'));

  const top1 = index.search('redis 集群', { topK: 1, maxPerPage: 2 });
  assert.equal(top1.length, 1);
});

test('BM25 returns empty array when nothing matches', () => {
  const chunks = [
    { id: 'a::0', url: '/a', pageTitle: '安装', headings: [], text: '安装\n使用 docker compose 启动。' },
  ];
  const index = new Bm25Index(chunks);
  assert.deepEqual(index.search('完全不存在的关键词'), []);
  assert.deepEqual(index.search(''), []);
  assert.deepEqual(index.search('the and of'), []);
  assert.deepEqual(new Bm25Index([]).search('anything'), []);
});

test('BM25 fromJSON builds from index JSON shape', () => {
  const chunks = [
    { id: 'a::0', url: '/a', pageTitle: 'Helm', headings: ['Install'], text: 'Helm > Install\nhelm install command' },
  ];
  const index = Bm25Index.fromJSON({ lang: 'en', chunks });
  const results = index.search('helm install');
  assert.equal(results[0].chunk.id, 'a::0');
  assert.ok(index.toJSON().chunks.length === 1);
});
