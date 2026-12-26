import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import { QuotaLedger } from '../dist/core/quota.js';
import { ResearchMatrix, SyncBusyError } from '../dist/matrix/store.js';
import { WisburgMatrixSync } from '../dist/matrix/sync.js';
import { McpAuthError, McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import { cleanup } from '../test-support/cleanup.mjs';

const PAGE = 2;
const LIMITS = { pageSize: PAGE, maxPagesPerSource: 100, maxTotalDetails: 100, maxReportDetails: 0, maxArticleDetails: 0, concurrency: 1 };
const offline = () => new McpTransportError('unreachable', 'connect ECONNREFUSED');
const timeout = () => new McpTransportError('timeout', '请求超时');

/** 假的智堡：按时间倒序存一批研报，游标就是页码，新发布的内容会把旧内容往后挤。 */
function archive(count) {
  const docs = Array.from({ length: count }, (_, i) => ({ id: String(count - i), title: `第${count - i}篇`, time: '2026-07-01T00:00:00+08:00' }));
  const asked = [];
  let failAt = () => null;
  let newest = count;
  return {
    asked,
    docs,
    publish(n) { for (let i = 0; i < n; i++) docs.unshift({ id: String(++newest), title: `第${newest}篇`, time: '2026-07-02T00:00:00+08:00' }); },
    /** 让第几次列表调用失败；返回 null 表示都成功。 */
    breakOn(fn) { failAt = fn; },
    async listReports(_category, { after, first = PAGE }) {
      const pageNo = Number(after ?? 1);
      asked.push(pageNo);
      const err = failAt(asked.length, pageNo);
      if (err) throw err;
      const items = docs.slice((pageNo - 1) * first, pageNo * first);
      const more = pageNo * first < docs.length;
      return { items, next_cursor: more ? String(pageNo + 1) : null, has_more: more };
    },
  };
}

const clocked = new WeakSet();

function setup(t, wisburg, { limit = 1_000 } = {}) {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  const ledger = new QuotaLedger(limit, 0, 24);
  const messages = [];
  if (!clocked.has(t)) t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-03T00:00:00+08:00') });
  clocked.add(t);
  // 每次请求过去一秒，两次同步之间隔一小时
  const timed = new Proxy(wisburg, {
    get: (target, name) => (typeof target[name] !== 'function' ? target[name] : (...args) => { t.mock.timers.tick(1_000); return target[name](...args); }),
  });
  const run = async (options = {}) => {
    const result = await new WisburgMatrixSync(timed, ledger, matrix).run({
      ...LIMITS, sources: ['report:ib'], onProgress: (e) => messages.push(e.message), ...options,
    });
    t.mock.timers.tick(3_600_000);
    return result;
  };
  return { matrix, ledger, run, messages, state: () => matrix.getSyncState('report:ib') };
}

test('首次同步分几次跑完：每次从断点接着翻，翻过的页里只重看最后一页', async (t) => {
  const wisburg = archive(20);
  const { matrix, run, state, messages } = setup(t, wisburg);
  const first = await run({ maxPagesPerSource: 4 });
  assert.deepEqual(wisburg.asked, [1, 2, 3, 4]);
  assert.deepEqual(first.remaining.lists, ['report:ib']);
  assert.equal(matrix.stats().lastRun.status, 'partial', '没翻完不能写成 complete');
  assert.match(messages.at(-1), /1 个来源没翻到底.*从检查点接着跑/);
  assert.equal(state().cursor, '5');

  await run({ maxPagesPerSource: 4 });
  assert.deepEqual(wisburg.asked.slice(4), [4, 5, 6, 7, 8], '重看的那一页不占这次的页数上限');
  assert.equal(state().pages, 8);

  const last = await run();
  // 翻到底之后回头看一眼头页，这段时间里可能有新内容
  assert.deepEqual(wisburg.asked.slice(9), [8, 9, 10, 1]);
  assert.deepEqual(last.remaining, { lists: [], details: 0 });
  assert.equal(matrix.stats().lastRun.status, 'complete');
  assert.equal(matrix.stats().documents, 20);
  assert.equal(state().calls, wisburg.asked.length);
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
  assert.deepEqual([state().completed, state().cursor], [false, '2']);

  wisburg.breakOn(() => null);
  wisburg.asked.length = 0;
  await run();
  assert.ok(wisburg.asked.length <= 5, `只该再看几页，实际请求了 ${wisburg.asked.length} 页`);
  assert.equal(matrix.stats().documents, 46, '中断期间没取到的几页要补齐');
  assert.equal(state().completed, true);
});

test('头页就失败也一样：保持“检查新内容”，不变成全库重扫', async (t) => {
  const wisburg = archive(40);
  const { run, state } = setup(t, wisburg);
  await run();
  wisburg.breakOn(() => offline());
  const before = state().caughtUpAt;
  await run();
  assert.equal(state().caughtUpAt, before);
  wisburg.breakOn(() => null);
  wisburg.asked.length = 0;
  await run();
  assert.deepEqual(wisburg.asked, [1]);
});

/** 上游有、库里没有的编号。 */
const lost = (matrix, wisburg) => wisburg.docs.filter((d) => !matrix.getDocument(`report:ib:${d.id}`)).map((d) => d.id);

test('检查新内容时断线，第二天又发布了满满一页：断点位置上全是见过的，也不能当成查完了', async (t) => {
  const wisburg = archive(40);
  const { matrix, run } = setup(t, wisburg);
  await run();
  wisburg.publish(12);
  wisburg.asked.length = 0;
  wisburg.breakOn((n) => (n === 3 ? offline() : null));
  await run();
  wisburg.breakOn(() => null);
  wisburg.publish(PAGE);
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
  assert.equal(matrix.stats().lastRun.status, 'complete');
});

test('首次同步分好几天跑完，期间一直有新内容：一篇都不漏', async (t) => {
  const wisburg = archive(40);
  const { matrix, run } = setup(t, wisburg);
  for (let day = 0; day < 12; day++) {
    await run({ maxPagesPerSource: 6 });
    wisburg.publish(PAGE * 2);
  }
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('内容已入库、检查点还没写成就中断：下次重新看过，不漏', async (t) => {
  const wisburg = archive(40);
  const { matrix, run } = setup(t, wisburg);
  await run();
  wisburg.publish(12);
  const save = matrix.saveSyncState;
  let saves = 0;
  matrix.saveSyncState = function (state) {
    if (++saves === 2) throw new Error('database or disk is full');
    return save.call(this, state);
  };
  await assert.rejects(run(), /disk is full/);
  matrix.saveSyncState = () => { throw new Error('database or disk is full'); };
  await assert.rejects(run(), /disk is full/);
  delete matrix.saveSyncState;
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('中途改了每页条数：页码对不上原来的位置，从头翻过，不跳过一段', async (t) => {
  const wisburg = archive(40);
  const { matrix, run } = setup(t, wisburg);
  await run({ maxPagesPerSource: 5 });
  await run({ pageSize: PAGE * 4 });
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('某一页读不懂：停在原地并记为失败，下次从这一页接着翻', async (t) => {
  const wisburg = archive(40);
  const { matrix, run, state } = setup(t, wisburg);
  wisburg.breakOn((_n, page) => (page === 5 ? new McpToolError('list', '返回的内容看不懂：服务繁忙') : null));
  const broken = await run();
  assert.deepEqual([broken.failed, state().completed, state().cursor], [1, false, '5']);
  assert.equal(matrix.stats().lastRun.status, 'partial');
  wisburg.breakOn(() => null);
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('两次之间上游撤下几篇，后面的整体往前挪：挪过断点的那几篇也不漏', async (t) => {
  const wisburg = archive(20);
  const { matrix, run } = setup(t, wisburg);
  await run({ maxPagesPerSource: 1 });
  wisburg.docs.splice(0, 1); // 断点前只有头一页时
  await run({ maxPagesPerSource: 3 });
  wisburg.docs.splice(2, PAGE);
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('断点那一页一直坏着：从第二次起先把新发布的补进来，断点留着；修好后剩下的历史一篇不漏', async (t) => {
  const wisburg = archive(40);
  const { matrix, run, state } = setup(t, wisburg);
  const breakPages = (...pages) => wisburg.breakOn((_n, page) => (pages.includes(page) ? new McpToolError('list', '返回的内容看不懂') : null));
  breakPages(8);
  await run();
  const day = async (options) => { wisburg.publish(PAGE + 1); wisburg.asked.length = 0; await run(options); return lost(matrix, wisburg).filter((id) => Number(id) > 40); };
  assert.deepEqual(await day(), [], '第二次就补');
  assert.deepEqual([state().cursor, state().completed, Boolean(state().lastError)], ['8', false, true]);
  assert.equal(matrix.stats().lastRun.status, 'partial');
  assert.deepEqual(await day(), []);
  assert.ok(wisburg.asked.length <= 6, `只该看头几页，实际 ${wisburg.asked}`);

  // 看头部时也停在半路：断点改到停下的地方，下次从那里接，中间不留空档
  assert.notDeepEqual(await day({ maxPagesPerSource: 1 }), []);
  breakPages();
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
  assert.equal(state().completed, true);
});

test('发布、撤稿、坏页、断线、翻页上限随机搅在一起跑半个月：恢复后一篇都不漏', async (t) => {
  for (let seed = 1; seed <= 40; seed++) {
    let n = seed * 7_919;
    const pick = (max) => { n = (n * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((n / 2_147_483_648) * max); };
    const wisburg = archive(5 + pick(40));
    const { matrix, run, state } = setup(t, wisburg);
    for (let day = 0; day < 14; day++) {
      if (pick(2)) wisburg.publish(pick(PAGE * 4));
      if (!pick(3)) wisburg.docs.splice(pick(wisburg.docs.length - 3), 1);
      const [page, wanted] = [1 + pick(8), wisburg.docs[pick(wisburg.docs.length)].id];
      const error = pick(2) ? offline() : new McpToolError('list', '返回的内容看不懂');
      const mode = pick(4);
      wisburg.breakOn((_n, asked) => ((mode === 1 && asked === page) || (mode === 2 && wisburg.docs.slice((asked - 1) * PAGE, asked * PAGE).some((d) => d.id === wanted)) ? error : null));
      await run({ maxPagesPerSource: pick(2) ? 1 + pick(5) : 100 });
    }
    wisburg.breakOn(() => null);
    await run();
    await run();
    assert.deepEqual([lost(matrix, wisburg), state().completed], [[], true], `第 ${seed} 组`);
  }
});

test('翻到一半上游回了一张空页：不当成翻到底，下次接着翻；真到底了，第二次看到才算完', async (t) => {
  for (const next of [null, '4']) {
    const wisburg = archive(20);
    const { matrix, run, state, messages } = setup(t, wisburg);
    let blank = true;
    const list = wisburg.listReports.bind(wisburg);
    wisburg.listReports = async (category, args) => {
      const page = await list(category, args);
      return blank && args.after === '3' ? { items: [], next_cursor: next, has_more: false } : page;
    };
    const first = await run();
    assert.deepEqual([first.remaining.lists, state().cursor, matrix.stats().documents], [['report:ib'], '3', 4], '停在这一页，不记成翻完了');
    assert.match(messages.at(-1), /有 1 次没取到，还有 1 个来源没翻到底.*这一页是空的/);
    blank = false;
    await run();
    assert.deepEqual([lost(matrix, wisburg), state().completed], [[], true]);
  }

  // 篇数正好铺满整页时，上游照样说还有下一页，翻过去是空的
  const exact = archive(6);
  const { matrix, run, state } = setup(t, exact);
  const list = exact.listReports.bind(exact);
  exact.listReports = async (category, args) => ({ ...(await list(category, args)), next_cursor: String(Number(args.after ?? 1) + 1) });
  await run();
  assert.equal(state().completed, false);
  exact.asked.length = 0;
  await run();
  assert.deepEqual([state().completed, matrix.stats().documents], [true, 6]);
  assert.ok(exact.asked.length <= 5, `没完没了地给“下一页”，请求了 ${exact.asked}`);
  exact.asked.length = 0;
  exact.publish(1);
  await run();
  assert.deepEqual([exact.asked, lost(matrix, exact)], [[1, 2], []], '翻完以后照旧只看头几页');
});

test('一篇都没有的来源不算失败，之后有了照样收得到', async (t) => {
  const wisburg = archive(0);
  const { matrix, run, state } = setup(t, wisburg);
  const empty = await run();
  assert.deepEqual([empty.failed, state().completed, matrix.stats().lastRun.status], [0, true, 'complete']);
  wisburg.publish(5);
  await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('两次之间撤下了不止一页：重看的那页一篇都不认识，就从头翻，中间的不漏', async (t) => {
  for (const [seen, withdrawn] of [[6, 5], [8, 11]]) {
    const wisburg = archive(20);
    const { matrix, run } = setup(t, wisburg);
    await run({ maxPagesPerSource: seen });
    wisburg.docs.splice(0, withdrawn);
    for (let day = 0; day < 3; day++) await run();
    assert.deepEqual(lost(matrix, wisburg), [], `翻了 ${seen} 页后撤下 ${withdrawn} 篇`);
  }
});

test('上次翻完时电脑的钟走快了：后来的内容不会因为“入库时间更早”被当成看过', async (t) => {
  const wisburg = archive(20);
  const { matrix, run } = setup(t, wisburg);
  t.mock.timers.setTime(Date.parse('2026-07-03T06:00:00+08:00'));
  await run();
  t.mock.timers.setTime(Date.parse('2026-07-03T00:10:00+08:00')); // 对时之后退回了六小时
  wisburg.publish(8);
  wisburg.breakOn((n) => (n === 12 ? offline() : null)); // 新内容才翻了一页就断线
  await run();
  wisburg.breakOn(() => null);
  wisburg.publish(4);
  for (let day = 0; day < 2; day++) await run();
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('头一页就报“超出分页范围”的，不是翻到底了', async (t) => {
  const wisburg = archive(6);
  wisburg.breakOn((n) => (n === 1 ? new McpToolError('list', 'API error [1004] 参数错误') : null));
  const { matrix, run, state } = setup(t, wisburg);
  const first = await run();
  assert.deepEqual([first.failed, state().completed], [1, false]);
  await run();
  assert.deepEqual([matrix.stats().documents, state().completed], [6, true]);
});

test('收尾的话说清楚为什么停：取不到、凭证不对、上限到了各说各的；只要正文时不提列表没翻完', async (t) => {
  const last = async (wisburg, options) => {
    const { run, messages } = setup(t, wisburg);
    await run(options);
    return messages.at(-1);
  };
  const failing = (error) => ({ listReports: async () => { throw error; } });
  const sources = ['report:ib', 'report:company'];
  assert.match(await last(failing(new McpToolError('list', '服务暂时不可用')), { sources }), /^有 2 次没取到，还有 2 个来源没翻到底.*服务暂时不可用$/);
  assert.match(await last(failing(new McpAuthError(401)), { sources }), /^智堡不认这个访问凭证，已停止调用，还有 2 个来源.*HTTP 401/);
  assert.match(await last(archive(9), { maxPagesPerSource: 1 }), /^本次的调用上限已到，还有 1 个来源没翻到底，下次从检查点接着跑$/);
  assert.equal(await last(archive(9), { maxPagesPerSource: 0 }), '同步完成');
  assert.equal(await last(archive(3)), '同步完成');
});

test('存一页的时候隔几条让一让，库大写得慢，行情也不会跟着停住', async (t) => {
  const { matrix, run } = setup(t, archive(100));
  const upsert = matrix.upsertWisburgItem.bind(matrix);
  let busy = 0;
  let longest = 0;
  matrix.upsertWisburgItem = (...args) => { longest = Math.max(longest, ++busy); return upsert(...args); };
  let done = false;
  const others = () => { busy = 0; if (!done) setImmediate(others); };
  others();
  await run({ pageSize: 100 });
  done = true;
  assert.ok(longest <= 20, `连着写了 ${longest} 条才让出来`);
});

test('--reset-lists 从头重翻全部历史，补得回上游后来插到旧位置的内容', async (t) => {
  const wisburg = archive(20);
  const { matrix, run } = setup(t, wisburg);
  await run();
  wisburg.docs.splice(15, 0, { id: '900', title: '补录的旧文章', time: '2026-01-01T00:00:00+08:00' });
  await run();
  assert.deepEqual(lost(matrix, wisburg), ['900'], '平时只看头几页，看不到它');
  await run({ forceLists: true });
  assert.deepEqual(lost(matrix, wisburg), []);
});

test('收到停止信号：做完手上这一页就停，写明没做完，下次接着来', async (t) => {
  const wisburg = archive(20);
  const { matrix, run, state, messages } = setup(t, wisburg);
  const result = await run({ shouldStop: () => wisburg.asked.length >= 3 });
  assert.deepEqual([result.stopped, wisburg.asked, state().cursor], [true, [1, 2, 3], '4']);
  assert.equal(matrix.stats().lastRun.status, 'partial');
  assert.match(messages.at(-1), /已安全停止/);
});

test('写库失败时其余来源也停下，不再白花额度', async (t) => {
  let calls = 0;
  const page = async () => { calls++; await new Promise((r) => setTimeout(r, 1)); return { items: [{ id: String(calls), title: 'x', time: '' }], next_cursor: String(calls), has_more: true }; };
  const { matrix, run } = setup(t, { listReports: page, listFeed: page, listArticles: page });
  let writes = 0;
  const upsert = matrix.upsertWisburgItem.bind(matrix);
  matrix.upsertWisburgItem = (source, item) => { if (source === 'feed' && ++writes > 1) throw new Error('database or disk is full'); return upsert(source, item); };
  await assert.rejects(run({ sources: ['report:ib', 'feed', 'article'], concurrency: 3 }), /disk is full/);
  assert.equal(matrix.stats().lastRun.status, 'failed');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(calls <= 9, `写不进去之后还请求了，共 ${calls} 次`);
});

test('同一个库同时只许一个同步；对方太久没动静就接手，对方醒来后自己停下', async (t) => {
  const wisburg = archive(20);
  const { matrix, run } = setup(t, wisburg);
  const other = matrix.startRun({});
  await assert.rejects(run(), SyncBusyError);
  assert.equal(wisburg.asked.length, 0);
  assert.equal(matrix.heartbeat(other), true);
  t.mock.timers.tick(80_000); // 忙的时候漏报两次平安，不算死了
  await assert.rejects(run(), SyncBusyError);
  t.mock.timers.tick(20_000);
  await run();
  assert.equal(matrix.heartbeat(other), false);
});

test('电脑睡过一觉、已经被别的同步接手：醒来后做完手上这一页就停，不再两边各翻各的', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-07-03T00:00:00+08:00') });
  clocked.add(t);
  const wisburg = archive(40);
  const { matrix, run } = setup(t, {
    async listReports(...args) {
      const page = await wisburg.listReports(...args);
      if (wisburg.asked.length === 3) {
        matrix.db.prepare('UPDATE matrix_runs SET heartbeat_at = 0').run();
        matrix.startRun({});
        t.mock.timers.tick(30_000);
      }
      return page;
    },
  });
  const result = await run();
  assert.deepEqual([wisburg.asked, result.stopped], [[1, 2, 3], true]);
});

test('不等了：只收自己这一次的尾，别的进程正在跑的不受影响', async (t) => {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-03T00:00:00+08:00') });
  const job = () => {
    let asked;
    const waiting = new Promise((resolve) => { asked = resolve; });
    const sync = new WisburgMatrixSync({ listReports: () => { asked(); return new Promise(() => undefined); } }, new QuotaLedger(100, 0, 24), matrix);
    void sync.run({ ...LIMITS, sources: ['report:ib'] });
    return { sync, waiting };
  };
  const status = (id) => matrix.db.prepare('SELECT status FROM matrix_runs WHERE id = ?').pluck().get(id);
  const mine = job();
  await mine.waiting;
  t.mock.timers.tick(120_000); // 电脑睡过一觉，别的进程接手了
  const other = job();
  await other.waiting;
  mine.sync.abandon();
  assert.equal(matrix.heartbeat(2), true, '接手的那个还在跑');
  other.sync.abandon();
  assert.deepEqual([status(1), status(2)], ['interrupted', 'interrupted']);
  matrix.finishRun(matrix.startRun({}), 'complete', {});
  other.sync.abandon();
});

test('同步在跑时不许重建索引；库被别的程序占着时马上说一声，不把整个进程停在那里等', async (t) => {
  const owned = cleanup(t);
  const dir = owned.dir(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-busy-')));
  const file = path.join(dir, 'matrix.sqlite');
  const matrix = new ResearchMatrix(file);
  owned.stop(() => matrix.close());
  matrix.upsertWisburgItem('feed', { id: '1', title: '第一篇', time: '' });
  const id = matrix.startRun({});
  assert.throws(() => matrix.reindex(), (error) => error instanceof SyncBusyError && /同步正在写/.test(error.message));
  matrix.finishRun(id, 'complete', {});
  assert.equal(matrix.reindex(), 1);

  const other = new Database(file);
  owned.stop(() => other.close());
  other.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  assert.throws(() => matrix.startRun({}), (error) => error instanceof SyncBusyError && /占着/.test(error.message));
  assert.ok(performance.now() - start < 1_000);
  assert.equal(matrix.db.pragma('busy_timeout', { simple: true }), 5_000, '平时写库照样会等一等');
  const waiting = new WisburgMatrixSync(archive(1), new QuotaLedger(100, 0, 24), matrix).run({ ...LIMITS, sources: ['report:ib'], patienceMs: 30_000 });
  setTimeout(() => other.exec('COMMIT'), 50);
  assert.equal((await waiting).listedItems, 1);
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
/** 账本认为今天还能调用几次；被当成“额度用完”过的是 0。 */
const left = (ledger, tool) => ledger.snapshot([{ tool, intervalMs: 0 }]).tools[0].remaining;
const detail = (id) => ({ id, title: `第${id}篇`, time: '', content: '## 结论\n维持增持评级，盈利改善。', fields: {} });

test('详情按份数上限分几天补，状态如实写还差多少', async (t) => {
  const { details, matrix } = withDocuments(t, 6, async (id) => detail(id));
  const first = await details({ maxReportDetails: 4 });
  assert.deepEqual([first.reportDetails, first.remaining.details, matrix.stats().lastRun.status], [4, 2, 'partial']);
  const second = await details({ maxReportDetails: 4 });
  assert.deepEqual([second.reportDetails, second.remaining.details, matrix.stats().lastRun.status], [2, 0, 'complete']);
});

test('研报和文章共用一个总上限：研报用掉的，文章就不能再用', async (t) => {
  const { matrix, run } = setup(t, { ...archive(3), getReport: async (id) => detail(id), getArticle: async (id) => detail(id) });
  for (let id = 1; id <= 10; id++) matrix.upsertWisburgItem('article', { id: String(id), title: `文章${id}`, time: '' });
  const result = await run({ sources: ['report:ib', 'report-detail', 'article-detail'], maxTotalDetails: 5, maxReportDetails: 10, maxArticleDetails: 10 });
  assert.deepEqual([result.reportDetailCalls, result.articleDetailCalls], [3, 2]);
});

test('正文写不进库（磁盘满）：同时在取的几路都停下，不再白花额度', async (t) => {
  let calls = 0;
  const { details, matrix } = withDocuments(t, 40, async (id) => { calls++; await new Promise((r) => setTimeout(r, 1)); return detail(id); });
  const upsert = matrix.upsertDetail.bind(matrix);
  matrix.upsertDetail = (key, doc) => { if (key.endsWith(':3')) throw new Error('database or disk is full'); return upsert(key, doc); };
  await assert.rejects(details({ concurrency: 4 }), /disk is full/);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls <= 8, `写不进去之后还取了，共 ${calls} 次`);
});

test('坏的和好的夹在一起：中间成功过就重新数，不会因为累计失败多就整个停手', async (t) => {
  // 每十一篇坏的夹一篇好的；每两次断线夹一篇好的
  for (const [every, error] of [[12, () => new McpToolError('get-report-detail', '这一篇坏了')], [3, offline]]) {
    let n = 0;
    const { details } = withDocuments(t, 48, async (id) => { if (++n % every) throw error(); return detail(id); });
    assert.equal((await details()).reportDetailCalls, 48);
  }
});

test('断线不算文档的错：很快停手，恢复后每一篇都还能补上', async (t) => {
  let down = true;
  const { details, matrix, ledger } = withDocuments(t, 30, async (id) => { if (down) throw offline(); return detail(id); });
  for (let day = 0; day < 5; day++) {
    const result = await details();
    assert.ok(result.reportDetailCalls <= 3, `连不上时还打了 ${result.reportDetailCalls} 次`);
  }
  down = false;
  const recovered = await details();
  assert.equal(recovered.reportDetails, 30);
  assert.equal(left(ledger, 'get-report-detail'), 1_000, '断线不等于额度用完');
  assert.equal(matrix.countPending('report'), 0);
});

test('上游慢得全都超时：几轮下来也不放弃任何一篇，恢复后全部补上', async (t) => {
  let slow = true;
  const { details, matrix } = withDocuments(t, 20, async (id) => { if (slow) throw timeout(); return detail(id); });
  for (let day = 0; day < 5; day++) {
    const result = await details({ concurrency: 4 });
    assert.ok(result.reportDetailCalls <= 8, `等不到回音时还打了 ${result.reportDetailCalls} 次`);
  }
  slow = false;
  await details();
  assert.deepEqual([matrix.countPending('report'), matrix.stats().complete], [0, 20]);
});

test('别的都取得到、唯独一篇总超时：试三次后先放下，而且不挡在别人前面', async (t) => {
  const asked = [];
  const wisburg = { ...archive(6), getReport: async (id) => { asked.push(id); if (id === '1') throw timeout(); return detail(id); } };
  const { run, matrix } = setup(t, wisburg);
  for (let day = 0; day < 8; day++) {
    await run({ sources: ['report:ib', 'report-detail'], maxReportDetails: 3 });
    wisburg.publish(1);
  }
  assert.equal(asked.filter((id) => id === '1').length, 3);
  assert.deepEqual([matrix.stats().complete, matrix.countPending('report')], [12, 0]);
});

test('一篇总超时，每天又都取到限流为止：它的失败照样算数，试三次就先放下', async (t) => {
  const asked = [];
  let left = 0;
  const { details } = withDocuments(t, 60, async (id) => {
    asked.push(id);
    if (left-- <= 0) throw new McpRateLimitError('get-report-detail', '今日调用次数已达上限');
    if (id === asked[0]) throw timeout();
    return detail(id);
  });
  for (let day = 0; day < 6; day++) {
    left = 6;
    await details();
    t.mock.timers.tick(86_400_000);
  }
  assert.equal(asked.filter((id) => id === asked[0]).length, 3);
});

test('试过三次的先放一周再试，之后每周一次；套餐升级、正文上架以后能自己补上', async (t) => {
  const asked = [];
  let ready = false;
  const { details, matrix } = withDocuments(t, 2, async (id) => {
    asked.push(id);
    if (id === '1' && !ready) throw new McpToolError('get-report-detail', '这一篇还没有正文');
    return detail(id);
  });
  const tries = () => asked.filter((id) => id === '1').length;
  const days = async (n) => { for (let i = 0; i < n; i++) { await details(); t.mock.timers.tick(86_400_000); } };
  const status = () => matrix.stats().lastRun.status;
  await days(3);
  assert.equal(status(), 'partial', '这一次还是有一篇没取到');
  await days(3);
  assert.deepEqual([tries(), status()], [3, 'complete']);
  assert.equal(matrix.countPending('report'), 0, '放着的这一周不算没做完');
  await days(8);
  assert.equal(tries(), 4);
  await days(7);
  assert.equal(tries(), 5);
  ready = true;
  await days(8);
  assert.deepEqual([tries(), matrix.stats().complete], [6, 2]);
});

test('整类研报都取不到正文（比如不在套餐里）：只跳过这一类，别的研报和文章照取，话也说对', async (t) => {
  const asked = [];
  const wisburg = {
    ...archive(0),
    getReport: async (id, category) => {
      asked.push(category);
      if (category === 'company') throw new McpToolError('get-report-detail', '您的会员等级不支持查看该内容');
      return detail(id);
    },
    getArticle: async (id) => detail(id),
  };
  const { matrix, run, messages } = setup(t, wisburg);
  const add = (source, count) => { for (let id = 1; id <= count; id++) matrix.upsertWisburgItem(source, { id: String(id), title: `第${id}篇`, time: '' }); };
  add('report:company', 60);
  add('report:ib', 20);
  add('report:am', 5);
  add('article', 8);
  const details = () => run({ sources: ['report-detail', 'article-detail'], maxReportDetails: 60, maxArticleDetails: 60 });
  const first = await details();
  assert.deepEqual([first.reportDetails, first.articleDetails, first.remaining.details], [25, 8, 60]);
  const wasted = () => asked.filter((category) => category === 'company').length;
  assert.ok(wasted() <= 13, `在取不到的那一类上花了 ${wasted()} 次`);
  assert.match(messages.at(-1), /^企业研究的正文连着取不到，这次先跳过，还有 60 篇详情待补.*您的会员等级不支持查看该内容$/);

  // 前一类整类取不到时，后面几类各试几篇就知道了
  asked.length = 0;
  wisburg.getReport = async (_id, category) => { asked.push(category); throw new McpToolError('get-report-detail', '内部错误'); };
  add('report:ec', 40);
  add('report:archive', 40);
  await details();
  assert.ok(asked.length <= 13 + 4 + 4, `整个接口坏了还试了 ${asked.length} 次`);
});

test('整类取不到时，验证用的那一篇偏偏赶上超时：换一篇再验，不会就此把整类挨个试过去', async (t) => {
  const asked = [];
  const { details } = withDocuments(t, 60, async (id) => {
    asked.push(id);
    throw asked.length === 13 ? timeout() : new McpToolError('get-report-detail', '您的会员等级不支持查看该内容');
  });
  await details();
  assert.ok(asked.length >= 14 && asked.length <= 16, `一共试了 ${asked.length} 次`);
});

test('新稿当天都还没有正文：拿更早的一篇验过没问题，就接着往下取，不当成整类都坏了', async (t) => {
  let today = 0;
  const wisburg = { ...archive(0), getReport: async (id) => { if (Number(id) > today * 100) throw new McpToolError('get-report-detail', '正文整理中'); return detail(id); } };
  const { matrix, run } = setup(t, wisburg);
  const add = (day, n) => matrix.upsertWisburgItem('report:company', { id: String(day * 100 + n), title: `第${day}天${n}`, time: new Date(Date.parse('2026-06-01') + day * 86_400_000).toISOString() });
  for (let n = 1; n <= 30; n++) add(0, n - 1);
  for (today = 1; today <= 4; today++) {
    for (let n = 1; n <= 20; n++) add(today, n);
    await run({ sources: ['report-detail'], maxReportDetails: 60 });
  }
  assert.equal(matrix.countPending('report'), 20, '只剩最后一天的新稿');
});

test('取正文时断线：恢复后先补的还是最新那几篇，不用等整个积压取完', async (t) => {
  let down = true;
  const asked = [];
  const { details } = withDocuments(t, 60, async (id) => { asked.push(id); if (down) throw offline(); return detail(id); });
  await details({ concurrency: 4 });
  const cut = [...new Set(asked)];
  assert.ok(cut.length >= 3 && cut.length <= 7, `断线时试了 ${cut.length} 篇`);
  down = false;
  asked.length = 0;
  await details({ maxReportDetails: 28 });
  assert.deepEqual(cut.filter((id) => !asked.includes(id)), []);
});

test('有几篇每次都让上游报错：不当成断线，挡不住别人；试过三次先放下', async (t) => {
  const bad = ['1', '2', '3', '4', '5'];
  const tries = [];
  const wisburg = {
    ...archive(40),
    getReport: async (id) => {
      if (!bad.includes(id)) return detail(id);
      tries.push(id);
      throw new McpTransportError('http', '上游返回 HTTP 502', { status: 502 });
    },
  };
  const { run, matrix } = setup(t, wisburg);
  for (let day = 0; day < 8; day++) {
    await run({ sources: ['report:ib', 'report-detail'], maxReportDetails: 20 });
    if (day === 3) assert.ok(matrix.stats().complete >= 35, `第四天只取到 ${matrix.stats().complete} 篇`);
    wisburg.publish(1);
  }
  assert.deepEqual([matrix.stats().complete, matrix.countPending('report')], [42, 0]);
  // 头一天三篇排在最前面、一篇都没取到，那次算断线，不记在它们头上
  assert.deepEqual(bad.map((id) => tries.filter((tried) => tried === id).length), [4, 4, 4, 3, 3]);
});

test('研报那边取不动，不连累文章；总上限也管得住研报自己', async (t) => {
  const { matrix, run } = setup(t, { ...archive(0), getReport: async () => { throw offline(); }, getArticle: async (id) => detail(id) });
  for (let id = 1; id <= 9; id++) for (const source of ['report:ib', 'article']) matrix.upsertWisburgItem(source, { id: String(id), title: `第${id}篇`, time: '' });
  const options = { sources: ['report-detail', 'article-detail'], maxReportDetails: 9, maxArticleDetails: 9 };
  assert.equal((await run(options)).articleDetails, 9);

  const capped = setup(t, { ...archive(9), getReport: async (id) => detail(id) });
  const result = await capped.run({ sources: ['report:ib', 'report-detail'], maxTotalDetails: 4, maxReportDetails: 9 });
  assert.equal(result.reportDetailCalls, 4);
});

test('没点名要详情就不去取', async (t) => {
  const { run } = setup(t, { ...archive(4), getReport: async () => assert.fail('不该请求详情') });
  assert.equal((await run({ sources: ['report:ib'], maxReportDetails: 10 })).reportDetailCalls, 0);
});

test('凭证失效时一次就停；同一篇真的坏了，试三次后不再浪费额度', async (t) => {
  const denied = withDocuments(t, 10, async () => { throw new McpAuthError(401); });
  denied.matrix.upsertWisburgItem('article', { id: '9', title: '文章', time: '2026-07-01T00:00:00+08:00' });
  const first = await denied.details({ sources: ['report:ib', 'report-detail', 'article-detail'], maxArticleDetails: 10 });
  assert.equal(first.reportDetailCalls + first.articleDetailCalls, 1, '研报那边凭证不对，文章也不用再试');
  assert.equal(left(denied.ledger, 'get-report-detail'), 1_000, '凭证不对不等于额度用完');
  const lists = setup(t, { listReports: async () => { throw new McpAuthError(401); } });
  assert.equal((await lists.run({ sources: ['report:ib', 'report:company'] })).failed, 1);
  assert.equal(left(lists.ledger, 'list-feed'), 1_000);

  const asked = [];
  const broken = withDocuments(t, 3, async (id) => { asked.push(id); if (id === '2') throw new McpToolError('get-report-detail', '文档不存在'); return detail(id); });
  for (let day = 0; day < 6; day++) await broken.details();
  assert.equal(asked.filter((id) => id === '2').length, 3);
  assert.equal(broken.matrix.stats().complete, 2);
});

test('详情接口整个坏了：连着失败十几篇就停手，不把额度花在挨个试错上，也不当成额度用完', async (t) => {
  const { details, ledger } = withDocuments(t, 60, async () => { throw new McpToolError('get-report-detail', '内部错误'); });
  const { reportDetailCalls: calls } = await details();
  assert.ok(calls >= 12 && calls <= 16, `试了 ${calls} 次`);
  assert.equal(left(ledger, 'get-report-detail'), 1_000);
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

test('几路同时被限流只算一次：停五分钟就再试，不会一下子停到一小时', async (t) => {
  let calls = 0;
  const { details, ledger } = withDocuments(t, 40, async (id) => {
    await new Promise((resolve) => setImmediate(resolve));
    if (++calls > 8) throw new McpRateLimitError('get-report-detail', '调用次数已达上限');
    return detail(id);
  });
  t.mock.timers.tick(12 * 3_600_000); // 刚过零点时本来就只停两分钟，要到白天才看得出来
  const start = Date.now();
  await details({ concurrency: 4 });
  const waits = [...ledger.blocked.values()].map((until) => Math.round((until - start) / 60_000));
  assert.ok(waits.length > 1 && waits.every((minutes) => minutes <= 6), `封停了 ${waits} 分钟`);
});

test('写错来源名会直接报错，而不是什么都不做还显示完成', async (t) => {
  const { run } = setup(t, archive(1));
  await assert.rejects(run({ sources: ['report:company', 'raport:ib'] }), /未知的同步来源 raport:ib/);
});

test('上次被强行结束的记录不会一直显示“进行中”，不用等到下次同步', async (t) => {
  const { matrix, run } = setup(t, archive(1));
  const status = () => matrix.stats().lastRun.status;
  const stale = matrix.startRun({});
  assert.equal(status(), 'running');
  t.mock.timers.tick(120_000);
  assert.equal(status(), 'interrupted');
  const { runId } = await run();
  assert.ok(runId > stale);
  assert.equal(status(), 'complete');
});

test('电脑的钟往回拨了一大截：之前被强行结束的同步不会一直占着库', async (t) => {
  const { matrix, run } = setup(t, archive(1));
  matrix.startRun({});
  t.mock.timers.setTime(Date.now() - 3 * 3_600_000);
  assert.equal(matrix.stats().lastRun.status, 'interrupted');
  assert.equal(matrix.reindex(), 0);
  await run();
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
  raw.exec('ALTER TABLE matrix_sync_state DROP COLUMN page_size; ALTER TABLE matrix_sync_state DROP COLUMN caught_up_at');
  raw.exec('ALTER TABLE matrix_runs DROP COLUMN heartbeat_at; ALTER TABLE matrix_documents DROP COLUMN fts_rowid; PRAGMA user_version = 0');
  raw.exec("INSERT INTO matrix_sync_state (source, cursor, completed, pages, items, calls, last_synced_at) VALUES ('feed', '7', 0, 6, 600, 6, 1), ('daily', NULL, 1, 6, 600, 6, 1234)");
  raw.close();

  const matrix = new ResearchMatrix(file);
  assert.deepEqual([matrix.getSyncState('feed').cursor, matrix.getSyncState('feed').caughtUpAt], ['7', 0]);
  assert.equal(matrix.getSyncState('daily').caughtUpAt, 1234, '翻完过的不能重扫全库');
  matrix.saveSyncState({ ...matrix.getSyncState('feed'), pageSize: 50, caughtUpAt: 99 });
  assert.deepEqual([matrix.getSyncState('feed').pageSize, matrix.getSyncState('feed').caughtUpAt], [50, 99]);
  // 旧库的索引行号要补齐，否则改标题后新旧两份都搜得到
  matrix.upsertWisburgItem('feed', { id: '2', title: '新标题第二篇', time: '' });
  assert.deepEqual(matrix.search({ query: '旧标题' }).items.map((i) => i.externalId).sort(), ['1', '3']);
  assert.equal(matrix.search({ query: '新标题' }).total, 1);
  matrix.close();
});
