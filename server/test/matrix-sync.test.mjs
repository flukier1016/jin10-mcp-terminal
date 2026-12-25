import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import { QuotaLedger } from '../dist/core/quota.js';
import { ResearchMatrix } from '../dist/matrix/store.js';
import { WisburgMatrixSync } from '../dist/matrix/sync.js';
import { McpAuthError, McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';

const PAGE = 2;
const LIMITS = { pageSize: PAGE, maxPagesPerSource: 100, maxTotalDetails: 100, maxReportDetails: 0, maxArticleDetails: 0, concurrency: 1 };
const offline = () => new McpTransportError('unreachable', 'connect ECONNREFUSED');

/** 假的智堡：按时间倒序存一批研报，游标就是页码，新发布的内容会把旧内容往后挤。 */
function archive(count) {
  const docs = Array.from({ length: count }, (_, i) => ({ id: String(count - i), title: `第${count - i}篇`, time: '2026-07-01T00:00:00+08:00' }));
  const asked = [];
  let failAt = () => null;
  return {
    asked,
    publish(n) { for (let i = 0; i < n; i++) docs.unshift({ id: String(docs.length + 1), title: `第${docs.length + 1}篇`, time: '2026-07-02T00:00:00+08:00' }); },
    /** 让第几次列表调用失败；返回 null 表示都成功。 */
    breakOn(fn) { failAt = fn; },
    async listReports(_category, { after }) {
      const pageNo = Number(after ?? 1);
      asked.push(pageNo);
      const err = failAt(asked.length, pageNo);
      if (err) throw err;
      const items = docs.slice((pageNo - 1) * PAGE, pageNo * PAGE);
      const more = pageNo * PAGE < docs.length;
      return { items, next_cursor: more ? String(pageNo + 1) : null, has_more: more };
    },
  };
}

function setup(t, wisburg, { limit = 1_000 } = {}) {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  const ledger = new QuotaLedger(limit, 0, 24);
  const messages = [];
  const run = (options = {}) => new WisburgMatrixSync(wisburg, ledger, matrix).run({
    ...LIMITS, sources: ['report:ib'], onProgress: (e) => messages.push(e.message), ...options,
  });
  return { matrix, ledger, run, messages, state: () => matrix.getSyncState('report:ib') };
}

test('首次同步分几次跑完：每次从断点接着翻，不重复请求已经翻过的页', async (t) => {
  const wisburg = archive(20);
  const { matrix, run, state, messages } = setup(t, wisburg);
  const first = await run({ maxPagesPerSource: 4 });
  assert.deepEqual(wisburg.asked, [1, 2, 3, 4]);
  assert.deepEqual(first.remaining.lists, ['report:ib']);
  assert.equal(matrix.stats().lastRun.status, 'partial', '没翻完不能写成 complete');
  assert.match(messages.at(-1), /1 个来源没翻到底.*从检查点接着跑/);
  assert.equal(state().cursor, '5');

  await run({ maxPagesPerSource: 4 });
  assert.deepEqual(wisburg.asked, [1, 2, 3, 4, 5, 6, 7, 8]);

  const last = await run();
  // 翻到底之后回头看一眼头页，这段时间里可能有新内容
  assert.deepEqual(wisburg.asked.slice(8), [9, 10, 1]);
  assert.deepEqual(last.remaining, { lists: [], details: 0 });
  assert.equal(matrix.stats().lastRun.status, 'complete');
  assert.equal(matrix.stats().documents, 20);
});

test('历史翻完之后，每次只检查有新内容的那几页', async (t) => {
  const wisburg = archive(20);
  const { matrix, run } = setup(t, wisburg);
  await run();
  wisburg.asked.length = 0;
  await run();
  assert.deepEqual(wisburg.asked, [1]);
  wisburg.publish(3);
  await run();
  assert.deepEqual(wisburg.asked, [1, 1, 2, 3]);
  assert.equal(matrix.stats().documents, 23);
});

test('检查新内容时中断一次，下次接着检查，不会退回去把全库重扫一遍', async (t) => {
  const wisburg = archive(40);
  const { matrix, run, state } = setup(t, wisburg);
  await run();
  wisburg.publish(6);
  wisburg.asked.length = 0;
  wisburg.breakOn((n) => (n === 2 ? offline() : null));
  const broken = await run();
  assert.equal(broken.failed, 1);
  assert.deepEqual([state().completed, state().refreshing, state().cursor], [false, true, '2']);

  wisburg.breakOn(() => null);
  wisburg.asked.length = 0;
  await run();
  assert.ok(wisburg.asked.length <= 5, `只该再看几页，实际请求了 ${wisburg.asked.length} 页`);
  assert.equal(matrix.stats().documents, 46, '中断期间没取到的几页要补齐');
  assert.deepEqual([state().completed, state().refreshing], [true, false]);
});

test('头页就失败也一样：保持“检查新内容”，不变成全库重扫', async (t) => {
  const wisburg = archive(40);
  const { run, state } = setup(t, wisburg);
  await run();
  wisburg.breakOn(() => offline());
  await run();
  assert.equal(state().refreshing, true);
  wisburg.breakOn(() => null);
  wisburg.asked.length = 0;
  await run();
  assert.deepEqual(wisburg.asked, [1]);
});

test('翻到智堡允许的最深一页算完成；同一个游标反复出现也会停', async (t) => {
  const deep = archive(100);
  deep.breakOn((_n, page) => (page === 4 ? new McpToolError('list', '分页游标超出限制') : null));
  const a = setup(t, deep);
  const result = await a.run();
  assert.equal(result.failed, 0);
  assert.equal(a.state().completed, true);
  assert.ok(a.ledger.canSpend('list-institutional-reports'), '翻到底不是限流，不能把额度封掉');

  let calls = 0;
  const looping = { listReports: async () => ({ items: [{ id: String(++calls), title: 'x', time: '' }], next_cursor: calls % 2 ? 'a' : 'b', has_more: true }) };
  const b = setup(t, looping);
  await b.run();
  assert.ok(calls <= 4, `游标打转时请求了 ${calls} 次`);
});

test('本地额度用完是正常收工，不算失败，也不封账户', async (t) => {
  const wisburg = archive(40);
  const { run, matrix, ledger } = setup(t, { listReports: async (...args) => { ledger.record('list-institutional-reports'); return wisburg.listReports(...args); } }, { limit: 5 });
  const result = await run();
  assert.equal(result.failed, 0);
  assert.equal(wisburg.asked.length, 5);
  assert.equal(matrix.stats().lastRun.status, 'partial');
  assert.equal(ledger.isBlocked('list-feed'), false);
});

function withDocuments(t, count, getReport) {
  const fake = { ...archive(count), getReport };
  const ctx = setup(t, fake);
  return { ...ctx, details: (options = {}) => ctx.run({ sources: ['report:ib', 'report-detail'], maxReportDetails: 100, ...options }) };
}
const detail = (id) => ({ id, title: `第${id}篇`, time: '', content: '## 结论\n维持增持评级，盈利改善。', fields: {} });

test('详情按份数上限分几天补，状态如实写还差多少', async (t) => {
  const { details, matrix } = withDocuments(t, 6, async (id) => detail(id));
  const first = await details({ maxReportDetails: 4 });
  assert.deepEqual([first.reportDetails, first.remaining.details, matrix.stats().lastRun.status], [4, 2, 'partial']);
  const second = await details({ maxReportDetails: 4 });
  assert.deepEqual([second.reportDetails, second.remaining.details, matrix.stats().lastRun.status], [2, 0, 'complete']);
});

test('断线不算文档的错：很快停手，恢复后每一篇都还能补上', async (t) => {
  let down = true;
  const { details, matrix } = withDocuments(t, 30, async (id) => { if (down) throw offline(); return detail(id); });
  for (let day = 0; day < 5; day++) {
    const result = await details();
    assert.ok(result.reportDetailCalls <= 3, `连不上时还打了 ${result.reportDetailCalls} 次`);
  }
  down = false;
  const recovered = await details();
  assert.equal(recovered.reportDetails, 30);
  assert.equal(matrix.countPending('report'), 0);
});

test('凭证失效时一次就停；同一篇真的坏了，试三次后不再浪费额度', async (t) => {
  const denied = withDocuments(t, 10, async () => { throw new McpAuthError(401); });
  assert.equal((await denied.details()).reportDetailCalls, 1);

  const asked = [];
  const broken = withDocuments(t, 3, async (id) => { asked.push(id); if (id === '2') throw new McpToolError('get-report-detail', '文档不存在'); return detail(id); });
  for (let day = 0; day < 6; day++) await broken.details();
  assert.equal(asked.filter((id) => id === '2').length, 3);
  assert.equal(broken.matrix.stats().complete, 2);
});

test('列表阶段被限流，就不再拿详情去试', async (t) => {
  const { details, messages } = withDocuments(t, 4, async () => assert.fail('不该再请求详情'));
  const fake = { listReports: async () => { throw new McpRateLimitError('x', '调用次数已达上限'); }, getReport: async () => assert.fail('不该再请求详情') };
  const limited = setup(t, fake);
  const result = await limited.run({ sources: ['report:ib', 'report-detail'], maxReportDetails: 10 });
  assert.equal(result.reportDetailCalls, 0);
  assert.match(limited.messages.at(-1), /限流/);
  void details; void messages;
});

test('写错来源名会直接报错，而不是什么都不做还显示完成', async (t) => {
  const { run } = setup(t, archive(1));
  await assert.rejects(run({ sources: ['report:company', 'raport:ib'] }), /未知的同步来源 raport:ib/);
});

test('上次被强行结束的记录不会永远显示“进行中”', async (t) => {
  const { matrix, run } = setup(t, archive(1));
  const stale = matrix.startRun({});
  assert.equal(matrix.stats().lastRun.status, 'running');
  const { runId } = await run();
  assert.ok(runId > stale);
  assert.equal(matrix.stats().lastRun.status, 'complete');
});

test('旧版本建的库能直接打开续用，断点信息不丢', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-old-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'matrix.sqlite');
  const fresh = new ResearchMatrix(file);
  for (const id of ['1', '2', '3']) fresh.upsertWisburgItem('feed', { id, title: `旧标题第${id}篇`, time: '' });
  fresh.close();
  const raw = new Database(file);
  raw.exec('ALTER TABLE matrix_sync_state DROP COLUMN refreshing');
  raw.exec('ALTER TABLE matrix_documents DROP COLUMN fts_rowid');
  raw.exec("INSERT INTO matrix_sync_state (source, cursor, completed, pages, items, calls, last_synced_at) VALUES ('feed', '7', 0, 6, 600, 6, 1)");
  raw.close();

  const matrix = new ResearchMatrix(file);
  assert.deepEqual([matrix.getSyncState('feed').cursor, matrix.getSyncState('feed').refreshing], ['7', false]);
  matrix.saveSyncState({ ...matrix.getSyncState('feed'), refreshing: true });
  assert.equal(matrix.getSyncState('feed').refreshing, true);
  // 旧库的索引行号要补齐，否则改标题后新旧两份都搜得到
  matrix.upsertWisburgItem('feed', { id: '2', title: '新标题第二篇', time: '' });
  assert.deepEqual(matrix.search({ query: '旧标题' }).items.map((i) => i.externalId).sort(), ['1', '3']);
  assert.equal(matrix.search({ query: '新标题' }).total, 1);
  matrix.close();
});
