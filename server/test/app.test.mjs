import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createApp } from '../dist/app.js';
import { config } from '../dist/config.js';
import { StreamBus } from '../dist/core/bus.js';
import { QuotaLedger } from '../dist/core/quota.js';
import { Scheduler } from '../dist/core/scheduler.js';
import { UNIVERSE } from '../dist/core/universe.js';
import { ResearchMatrix } from '../dist/matrix/store.js';
import { McpAuthError, McpProtocolError, McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import { Jin10Service } from '../dist/mcp/jin10.js';
import { WisburgService } from '../dist/mcp/wisburg.js';
import { listen, openStream, until } from '../test-support/http.mjs';
import { beijing } from '../test-support/sim.mjs';

const START = Date.now();
const at = (minutesAgo) => new Date(START - minutesAgo * 60_000).toISOString();
const flash = (n) => ({ id: `f${n}`, content: `第${n}条快讯`, time: at(n), url: '' });
const REPORTS = '[7] 高盛：黄金目标价上调\n  date: 2026-07-23T12:00:00+08:00';
const page = (items, next = null) => ({ items, next_cursor: next, has_more: next !== null });

function answer(tool, args) {
  switch (tool) {
    case 'get_quote': return { code: args.code, name: args.code, time: at(0), open: '100', close: '101', high: '102', low: '99', volume: 1, ups_price: '1', ups_percent: '1.00' };
    case 'get_kline': return { code: args.code, name: args.code, klines: Array.from({ length: args.count }, (_, i) => ({ time: (args.time ?? 1_780_000_000) - (args.count - i) * 60, open: '1', close: '2', high: '3', low: '0.5', volume: i })) };
    case 'list_calendar': return [{ pub_time: '2026-12-25 21:30', star: 3, title: '美国GDP', previous: null, consensus: null, actual: null, revised: null, affect_txt: '' }];
    case 'get_news': return { id: args.id, title: '标题', introduction: '', time: at(5), url: '', content: '正文' };
    case 'list_flash': return page(Array.from({ length: 50 }, (_, i) => flash(i + 1)), 'upstream-cursor');
    default: return page([]);
  }
}

/** 真实的路由、调度器和账本，配上假的上游。poll=false 时后台不轮询，calls 里只有访客触发的调用。 */
async function site(t, { reply = () => undefined, codes = () => UNIVERSE.map(({ code, label }) => ({ code, name: label })), poll = false, research, matrix = null, limit = 1_500, webDist = '/nonexistent' } = {}) {
  const calls = [];
  const logs = [];
  const client = {
    async callTool(tool, args = {}) { calls.push({ tool, args }); return (await reply(tool, args)) ?? answer(tool, args); },
    async readResource() { return codes(); },
  };
  const ledger = new QuotaLedger(limit, 0.1, 24, undefined, 0.3);
  const jin10 = new Jin10Service(client, ledger);
  const bus = new StreamBus();
  const scheduler = new Scheduler(jin10, ledger, bus);
  if (poll) scheduler.start();
  else scheduler.codes = UNIVERSE.map(({ code, label }) => ({ code, name: label }));
  t.after(() => scheduler.stop());
  const wisburgLedger = new QuotaLedger(100, 0, 24);
  const wisburg = research ? { service: new WisburgService({ callToolRaw: async (tool, args) => ({ content: [{ type: 'text', text: await research(tool, args) }] }) }, wisburgLedger), ledger: wisburgLedger } : null;
  const base = await listen(t, createApp({ jin10, ledger, scheduler, bus, matrix, wisburg, webDist, log: (m) => logs.push(m) }));
  const get = async (url, init) => {
    const res = await fetch(base + url, init);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 不是 JSON */ }
    if (body && url.startsWith('/api/')) assert.equal(body.ok, res.ok, `${url} 的 ok 要和状态码一致`);
    return { status: res.status, headers: res.headers, text, body, data: body?.data, error: body?.error };
  };
  return { base, get, calls, logs, scheduler, ledger, count: (tool) => calls.filter((c) => c.tool === tool).length };
}

test('没有的接口回 JSON 的 404，不会把首页内容当成接口结果返回', async (t) => {
  const { get } = await site(t);
  for (const [url, init] of [['/api/nope'], ['/api/'], ['/api/scope'], ['/api/quotes', { method: 'POST' }], ['/api/research/nope'], ['/api/matrix/nope']]) {
    const res = await get(url, init);
    assert.equal(res.body?.ok, false, url);
    assert.ok([404, 410, 503].includes(res.status), `${url} ${res.status}`);
  }
});

test('格式坏掉的请求回 400 和一句人话，不带堆栈和请求原文', async (t) => {
  const { get } = await site(t);
  const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  for (const [url, init] of [
    ['/api/scope', json('{"scope": secret-text')],
    ['/api/topic/%E0%A4%A'],
    ['/api/kline/%3Cscript%3E'],
    ['/api/scope', json('{"scope":"everything"}')],
    ['/api/scope', json('{"scope":{"a":1}}')],
    ['/api/scope', { method: 'POST' }],
    ['/api/flash?cursor=NaN'],
    ['/api/flash?cursor=a%0d%0aX'],
    ['/api/flash/search'],
    ['/api/flash/search?keyword=%20%20'],
    [`/api/flash/search?keyword=${encodeURIComponent('长'.repeat(81))}`],
    ['/api/news/search?keyword[a]=1'],
    ['/api/news/..%2f..%2fetc%2fpasswd'],
    ['/api/report?format=exe'],
    ['/api/report?scheme=blue'],
  ]) {
    const res = await get(url, init);
    assert.equal(res.status, 400, `${url} ${res.text.slice(0, 80)}`);
    assert.equal(res.error.kind, 'bad_request', url);
    assert.doesNotMatch(res.text, /secret-text|node_modules|at .*\.js|SyntaxError|URIError/, url);
  }
  const huge = await get('/api/scope', json(JSON.stringify({ scope: 'x'.repeat(80_000) })));
  assert.equal(huge.status, 413);
  assert.equal(huge.error.message, '请求体过大');
});

test('上游和内部报错都翻译成人话：不带地址、凭证、堆栈，细节只进日志', async (t) => {
  let fault;
  const { get, logs } = await site(t, { reply: () => { throw fault; } });
  const secret = 'https://10.0.0.7:443/mcp?token=abcdef';
  const cases = [
    [new McpTransportError('unreachable', `connect ECONNREFUSED ${secret}`), 502, 'upstream'],
    [new McpTransportError('timeout', `timeout ${secret}`), 504, 'timeout'],
    [new McpTransportError('http', `429 ${secret}`, { status: 429, retryAfterMs: 7_000 }), 503, 'busy'],
    [new McpAuthError(401), 502, 'auth'],
    [new McpProtocolError({ code: -32603, message: `boom ${secret}` }), 502, 'protocol'],
    [new McpToolError('get_news', '资讯不存在'), 502, 'tool'],
    [new TypeError(`Cannot read properties of undefined ${secret}`), 500, 'internal'],
    [new McpRateLimitError('get_news', '今日调用次数已达上限'), 429, 'rate_limit'], // 放最后：之后本地就不再请求了
  ];
  for (const [i, [err, status, kind]] of cases.entries()) {
    fault = err;
    const res = await get(`/api/news/${i}`);
    assert.deepEqual([res.status, res.error.kind], [status, kind]);
    assert.doesNotMatch(res.text, /10\.0\.0\.7|token=|ECONNREFUSED|TypeError/);
    assert.equal(res.headers.get('cache-control'), 'no-store', '报错不能被缓存');
    if (kind === 'busy') assert.equal(res.headers.get('retry-after'), '7');
  }
  assert.equal(logs.filter((l) => l.includes(secret)).length, 5, '服务端日志里要留下原始原因');
});

test('没有这个品种回 404，代码写错回 400，都不花额度；没传才给默认自选', async (t) => {
  const { get, calls } = await site(t);
  assert.equal((await get('/api/quotes?codes=!!!')).status, 400);
  assert.deepEqual([(await get('/api/kline/FAKE1')).status, (await get('/api/quotes?codes=FAKE1,FAKE2')).error.kind], [404, 'unknown_code']);
  assert.equal(calls.length, 0);
  assert.deepEqual((await get('/api/quotes?codes=')).data.map((q) => q.code), config.watchlist);
  assert.equal(calls.length, config.watchlist.length);
});

test('批量报价：个别品种取不到，其余照常返回；全都取不到才报错', async (t) => {
  const { get } = await site(t, { reply: (_tool, { code }) => { if (code !== 'XAUUSD') throw new McpToolError('get_quote', '暂无报价'); } });
  const some = await get('/api/quotes?codes=USOIL,xauusd,XAUUSD');
  assert.deepEqual(some.data.map((q) => q.code), ['XAUUSD']);
  const none = await get('/api/quotes?codes=USOIL');
  assert.deepEqual([none.status, none.error.message], [502, '暂无报价']);
});

test('历史 K 线：同一分钟、不同根数共用一次调用；根数和时间写错不会原样发给上游', async (t) => {
  const { get, calls } = await site(t);
  const a = await get('/api/kline/XAUUSD?time=1780000000&count=2');
  const b = await get('/api/kline/xauusd?time=1780000019&count=100');
  assert.deepEqual([a.data.klines.length, b.data.klines.length], [2, 100]);
  assert.equal(a.data.klines.at(-1).time, b.data.klines.at(-1).time);
  assert.deepEqual(calls.map((c) => c.args), [{ code: 'XAUUSD', count: 100, time: 1_779_999_960 }]);
  await get('/api/kline/XAUUSD?time=abc&count=-5');
  await get('/api/kline/XAUUSD?time=1e999&count=1e9');
  assert.deepEqual(calls.slice(1).map((c) => c.args), [{ code: 'XAUUSD', count: 100 }], '写错时按最新的给，而且走同一份快照');
});

test('翻看缓冲区里的快讯不花额度，翻到底才问上游，不重不漏', async (t) => {
  const { get, scheduler, count } = await site(t, { poll: true, reply: (tool, { cursor }) => (tool === 'list_flash' && cursor ? page([flash(51), flash(52)]) : undefined) });
  await until(() => scheduler.flashes.length === 50 && scheduler.news !== undefined);
  const polled = count('list_flash');
  const seen = [];
  let url = '/api/flash';
  for (let i = 0; i < 3; i++) {
    const { data } = await get(url);
    assert.equal(data.has_more, i < 2);
    seen.push(...data.items.map((f) => f.id).filter((id) => !seen.includes(id)));
    url = `/api/flash?cursor=${data.next_cursor ?? new Date(data.items.at(-1).time).getTime()}`;
    if (i < 2) assert.equal(count('list_flash'), polled, `第 ${i + 1} 页不该花额度`);
  }
  assert.equal(count('list_flash'), polled + 1);
  assert.deepEqual(seen, Array.from({ length: 52 }, (_, i) => `f${i + 1}`));
});

test('同一个词反复搜只花一次；一个人换着词猛刷会被拦下，别人不受影响', async (t) => {
  const { get, count } = await site(t);
  const search = (word, ip) => get(`/api/flash/search?keyword=${word}`, from(ip));
  for (let i = 0; i < 40; i++) assert.equal((await search('黄金', '203.0.113.1')).status, 200);
  assert.equal(count('search_flash'), 1);

  const results = [];
  for (let i = 0; i < 40; i++) results.push(await search(`词${i}`, '203.0.113.1'));
  const blocked = results.filter((r) => r.status === 429);
  assert.ok(count('search_flash') <= 22, `放行了 ${count('search_flash')} 次`);
  assert.equal(blocked[0].error.kind, 'busy');
  assert.ok(Number(blocked[0].headers.get('retry-after')) >= 1);
  assert.equal((await search('黄金', '203.0.113.1')).status, 200, '缓存里有的照常能看');
  assert.equal((await search('原油', '203.0.113.2')).status, 200);
});

const from = (ip) => ({ headers: { 'X-Forwarded-For': ip } });

test('一个人一天最多用掉手动额度的三分之一：搜索、翻主题、切图表都算，别人照常', async (t) => {
  // 上限 100 次，留一成余量，手动部分三成 = 27 次，每人 9 次
  const { base, get, count } = await site(t, { limit: 100 });
  const me = from('203.0.113.1');
  for (let i = 0; i < 4; i++) assert.equal((await get(`/api/flash/search?keyword=${i}`, me)).status, 200);
  for (const q of ['铜', '铝', '锌']) assert.equal((await get(`/api/topic/custom?q=${q}`, me)).status, 200);
  for (const { code } of UNIVERSE.slice(0, 5)) {
    const page = await openStream(`${base}/api/stream?codes=${code}&focus=${code}`, me.headers);
    t.after(() => page.close());
    await page.until((e) => e.some((x) => x.type === 'status'));
  }
  assert.equal(count('get_kline'), 2, '前面用了 7 次，只剩 2 次能马上取图，其余等轮询');
  const refused = await get('/api/news/search?keyword=x', me);
  assert.deepEqual([refused.status, refused.error.kind, refused.headers.get('retry-after')], [429, 'busy', null]);
  assert.match(refused.error.message, /今天的手动查询次数已用完/);
  assert.equal((await get('/api/news/search?keyword=x', from('203.0.113.2'))).status, 200);
});

test('一次额度也没花掉的查询不算在访客头上：断网时、当天次数用完时点的都不算', async (t) => {
  let down = true;
  // 每人每天 9 次
  const { get, ledger, count } = await site(t, { limit: 100, reply: () => { if (down) throw new McpTransportError('unreachable', '连不上'); } });
  const me = from('203.0.113.1');
  for (let i = 0; i < 5; i++) assert.equal((await get(`/api/flash/search?keyword=断${i}`, me)).status, 502);
  down = false;
  for (let i = 0; i < 90; i++) ledger.record('get_kline');
  for (const { code } of UNIVERSE.slice(0, 5)) assert.equal((await get(`/api/kline/${code}`, me)).error.kind, 'rate_limit');
  const before = count('search_flash');
  const later = [];
  for (let i = 0; i < 10; i++) later.push((await get(`/api/flash/search?keyword=${i}`, me)).status);
  assert.deepEqual(later, [...Array(9).fill(200), 429]);
  assert.equal(count('search_flash') - before, 9);
});

test('主题页两边的次数一起记：智堡那边用完被拦时，不白白扣掉金十的', async (t) => {
  // 金十每人 9 次，智堡每人 34 次
  const { get } = await site(t, { limit: 100, research: () => REPORTS });
  const me = from('203.0.113.1');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const spend = async (url) => { t.mock.timers.tick(3_000); return (await get(url, me)).status; };
  for (let i = 1; i <= 34; i++) assert.equal(await spend(`/api/research/feed?first=${i}`), 200);
  for (let i = 0; i < 5; i++) assert.equal(await spend(`/api/topic/custom?q=词${i}`), 429);
  const later = [];
  for (let i = 0; i < 10; i++) later.push(await spend(`/api/flash/search?keyword=${i}`));
  assert.deepEqual(later, [...Array(9).fill(200), 429]);
});

test('智堡按智堡自己的额度限人，不受金十的上限影响；猛刷同样会被拦', async (t) => {
  const asked = [];
  const { get } = await site(t, { limit: 10, research: (tool, args) => { asked.push(args); return REPORTS; } });
  const me = from('203.0.113.1');
  assert.equal((await get('/api/flash/search?keyword=a', me)).status, 200);
  assert.equal((await get('/api/flash/search?keyword=b', me)).status, 429, '金十这边每人只有 1 次');
  const lists = [];
  for (let i = 1; i <= 30; i++) lists.push((await get(`/api/research/feed?first=${i}`, me)).status);
  assert.ok(lists.slice(0, 20).every((s) => s === 200));
  assert.ok(lists.includes(429));
  assert.ok(asked.length <= 23, `放行了 ${asked.length} 次`);
  const before = asked.length;
  assert.equal((await get('/api/report?format=json')).data.research, undefined);
  assert.equal(asked.length, before, '没要研究内容的报告不去问智堡');
  const report = await get('/api/report?format=json&research=1', me);
  assert.equal(report.status, 200, '附加的研究内容被拦，报告照样能下');
  assert.equal(report.data.research.missing.length, 2);
});

test('演示模式也限人：账是照记的，一个人刷光了，别人当天都搜不了', async (t) => {
  config.demoMode = true;
  t.after(() => { config.demoMode = false; });
  const { get, count } = await site(t);
  const results = [];
  for (let i = 0; i < 40; i++) results.push((await get(`/api/flash/search?keyword=${i}`)).status);
  assert.ok(results.includes(429));
  assert.ok(count('search_flash') <= 22);
});

test('直接对外时编造 X-Forwarded-For 绕不过限流；隔着代理时只认代理加上去的那一段', async (t) => {
  const { proxyHops } = config;
  t.after(() => { config.proxyHops = proxyHops; });
  for (const [hops, forged] of [[0, (i) => `198.51.100.${i}`], [1, (i) => `198.51.100.${i}, 203.0.113.5`]]) {
    config.proxyHops = hops;
    const { get, count } = await site(t);
    const results = [];
    for (let i = 0; i < 30; i++) results.push((await get(`/api/flash/search?keyword=${i}`, from(forged(i)))).status);
    assert.ok(results.includes(429), `${hops} 层`);
    assert.ok(count('search_flash') <= 22, `${hops} 层放行了 ${count('search_flash')} 次`);
  }
});

test('访客翻历史只能动用手动那部分额度；留给常驻刷新的，再怎么翻也动不了', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(1) });
  const { get, ledger, calls } = await site(t);
  for (const tool of ['get_kline', 'get_quote', 'list_flash', 'list_news', 'list_calendar']) for (let i = 0; i < 500; i++) ledger.record(tool);
  for (const url of ['/api/kline/XAUUSD', '/api/kline/XAUUSD?time=1780000000', '/api/quotes?codes=XAUUSD', '/api/flash', '/api/flash?cursor=abc', '/api/news', '/api/news?cursor=abc', '/api/calendar']) {
    const res = await get(url);
    assert.deepEqual([res.status, res.error?.kind], [429, 'rate_limit'], url);
  }
  assert.equal(calls.length, 0);
  assert.ok(ledger.canSpend('get_kline'), '常驻刷新还有得用');
  assert.equal((await get('/api/flash/search?keyword=x')).status, 200, '搜索没人轮询，不用给谁留');
});

test('翻页游标原样交给上游，快讯和资讯各翻各的；日历和品种列表取得到', async (t) => {
  const news = { id: 'n1', title: '资讯', introduction: '', time: at(3), url: '' };
  const { get, scheduler, calls } = await site(t, { reply: (tool) => (tool === 'list_news' ? page([news], 'more') : undefined) });
  assert.deepEqual((await get('/api/news?cursor=abc%3D')).data.items.map((i) => i.id), ['n1']);
  assert.equal((await get('/api/flash?cursor=xyz')).data.items[0].id, 'f1');
  await get('/api/news/search?keyword=k&cursor=next');
  assert.deepEqual(calls.map((c) => [c.tool, c.args.cursor]), [['list_news', 'abc='], ['list_flash', 'xyz'], ['search_news', 'next']]);

  await scheduler.tickNews();
  await scheduler.tickFlash();
  assert.deepEqual((await get('/api/news')).data.items.map((i) => i.id), ['n1']);
  assert.equal((await get('/api/flash')).data.items.length, 30);

  assert.equal((await get('/api/calendar')).data[0].title, '美国GDP');
  assert.deepEqual((await get('/api/codes')).data.map((c) => c.code).slice(0, 2), UNIVERSE.map((c) => c.code).slice(0, 2));
});

test('品种列表还没取到时直接说明，不替来问的人一次次去打上游', async (t) => {
  let reads = 0;
  const { get, logs } = await site(t, { poll: true, codes: () => { reads++; throw new McpTransportError('unreachable', 'down'); } });
  await until(() => reads === 1);
  for (let i = 0; i < 5; i++) {
    const { status, error, headers } = await get('/api/codes');
    assert.deepEqual([status, error.message, headers.get('retry-after')], [503, '品种列表还没取到，稍后再试', '15']);
  }
  assert.equal(reads, 1);
  assert.deepEqual(logs, []);
});

test('自选加到八十多个也都收得到，内置的一个不少', async (t) => {
  const { base, scheduler } = await site(t);
  const own = Array.from({ length: 87 }, (_, i) => `X${i}`);
  const all = [...own, ...UNIVERSE.map((c) => c.code)];
  for (const code of all) scheduler.quotes.set(code, { quote: { code, close: '1' }, at: 1, seededAt: 1 });
  const stream = await openStream(`${base}/api/stream?codes=${all}`);
  await stream.until(() => stream.of('quote').length === all.length);
  assert.deepEqual(stream.of('quote').map((e) => e.quote.code), all);
});

test('上游断过一阵：首屏只给断档之后的，不把前后两段拼在一起', async (t) => {
  let latest = Array.from({ length: 10 }, (_, i) => flash(200 + i));
  const { get, base, scheduler } = await site(t, { reply: (tool) => (tool === 'list_flash' ? page(latest) : undefined) });
  await scheduler.tickFlash();
  latest = Array.from({ length: 10 }, (_, i) => flash(i + 1));
  await scheduler.tickFlash();
  assert.equal(scheduler.flashes.length, 20, '旧的还留着，日报要用');
  const wanted = latest.map((f) => f.id);
  assert.deepEqual((await get('/api/flash')).data.items.map((f) => f.id), wanted);
  const stream = await openStream(`${base}/api/stream`);
  t.after(() => stream.close());
  await stream.until((e) => e.some((x) => x.type === 'flash'));
  assert.deepEqual(stream.of('flash')[0].items.map((f) => f.id), wanted);
});

test('上游断开时健康检查仍是 200（否则平台会反复重启），连接情况写在里面', async (t) => {
  const { get, scheduler } = await site(t, { poll: true, reply: () => { throw new McpTransportError('unreachable', 'connect ECONNREFUSED 10.0.0.7'); } });
  await until(() => scheduler.status.upstream.mcp === 'down');
  const { status, data, text } = await get('/api/health');
  assert.deepEqual([status, data.status, data.upstream, data.matrix], [200, 'ok', 'down', 'unavailable']);
  assert.doesNotMatch(text, /10\.0\.0\.7/);
});

test('覆盖范围：只有自己一个人开着页面时才能切到核心，别人一打开页面就恢复全部', async (t) => {
  const { base, get, scheduler } = await site(t, { poll: true });
  const post = (scope, ip) => get('/api/scope', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...from(ip).headers }, body: JSON.stringify({ scope }),
  });
  const outcome = async (...args) => { const { status, error, data } = await post(...args); return [status, error?.message ?? data.scope]; };
  assert.deepEqual(await outcome('core', '1.1.1.1'), [409, '要开着页面才能切换覆盖范围']);

  const mine = await openStream(`${base}/api/stream`, from('1.1.1.1').headers);
  assert.deepEqual(await outcome('core', '1.1.1.1'), [200, 'core']);
  assert.deepEqual(await outcome('core', '2.2.2.2'), [409, '要开着页面才能切换覆盖范围']);
  const other = await openStream(`${base}/api/stream`, from('2.2.2.2').headers);
  await other.until((events) => events.some((e) => e.type === 'hello'));
  assert.equal(other.of('hello')[0].coverage.scope, 'full');
  assert.deepEqual(await outcome('core', '1.1.1.1'), [409, '还有别人在看，现在不能切换覆盖范围']);
  assert.deepEqual(await outcome('full', '1.1.1.1'), [200, 'full']);
  assert.equal(scheduler.scope, 'full');
  await mine.close();
  await other.close();
});

test('元数据齐全', async (t) => {
  const { get } = await site(t);
  const { data } = await get('/api/universe');
  assert.equal(data.instruments.length, UNIVERSE.length);
  assert.deepEqual(data.sources, { jin10: true, wisburg: false, demo: false });
  assert.ok(data.regions && data.assets && data.core.length && data.coverage.cycleMs > 0);
  assert.deepEqual(data.watchlist, config.watchlist, '新访客的自选照服务端的配置来');
});

test('数据库打不开时研究矩阵单独停用，其他接口照常', async (t) => {
  const { get } = await site(t);
  const { status, error } = await get('/api/matrix/stats');
  assert.deepEqual([status, error.kind], [503, 'unavailable']);
  assert.equal((await get('/api/research/feed')).status, 410);
  assert.equal((await get('/api/quota')).status, 200);
});

function library(t) {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  for (let i = 1; i <= 3; i++) matrix.upsertWisburgItem('report:ib', { id: String(i), title: `黄金观察第${i}篇`, summary: '短期偏强，美国通胀回落', time: at(i) });
  matrix.upsertDetail('report:ib:1', { id: '1', title: '黄金观察第1篇', time: at(1), content: `## 结论\n机密正文只给管理员看，维持增持评级。\n\n## 附录\n${'背景说明。'.repeat(20)}这一句只在正文里出现。`, fields: { internal: '内部字段' } });
  matrix.finishRun(matrix.startRun({}), 'failed', {}, '连接 https://10.0.0.7 失败');
  matrix.saveSyncState({ ...matrix.getSyncState('feed'), lastError: '连接 https://10.0.0.7 失败' });
  return matrix;
}

test('公司分面：两个来源合着数，反复打开只查一次；坏了一个照样给，全坏了报错', async (t) => {
  const list = (...titles) => titles.map((title, i) => `[${i + 1}] ${title}\n  date: 2026-12-01T09:00:00+08:00`).join('\n\n');
  const company = list('英伟达：数据中心收入超预期', '台积电：上调资本开支', '英伟达：新品发布');
  const calls = list('英伟达 2026财年第三季度业绩电话会');
  const asked = [];
  const research = (down) => async (tool) => {
    asked.push(tool);
    if (down.includes(tool)) throw new McpTransportError('timeout', '超时');
    return tool === 'list-company-reports' ? company : calls;
  };
  const names = ({ data }) => data.facets.map((f) => [f.name, f.count]);

  const both = await site(t, { research: research([]) });
  const first = await both.get('/api/companies');
  assert.equal(first.data.scanned, 4);
  assert.deepEqual(names(first), [['英伟达', 3], ['台积电', 1]]);
  await both.get('/api/companies');
  assert.equal(asked.length, 2, '第二次用缓存');

  assert.deepEqual(first.data.missing, []);

  const half = await site(t, { research: research(['list-earning-calls']) });
  const partial = await half.get('/api/companies');
  assert.deepEqual(names(partial), [['英伟达', 2], ['台积电', 1]]);
  assert.deepEqual(partial.data.missing, ['电话会纪要'], '少了一半要说出来');
  const none = await site(t, { research: research(['list-earning-calls', 'list-company-reports']) });
  assert.equal((await none.get('/api/companies')).status, 504);

  const cachedOnly = await site(t);
  assert.deepEqual((await cachedOnly.get('/api/companies')).data, { scanned: 0, facets: [], missing: [] });
});

test('研究矩阵：参数写错明说；筛选、分页正常', async (t) => {
  const { get } = await site(t, { matrix: library(t) });
  for (const url of ['/api/matrix/grid?row=nope', '/api/matrix/facets?dimension=nope', `/api/matrix/search?q=${'a'.repeat(200)}`]) {
    assert.equal((await get(url)).status, 400, url);
  }
  const first = await get('/api/matrix/search?q=黄金&horizon=短期&region=美国&limit=2');
  assert.deepEqual([first.data.total, first.data.items.length], [3, 2]);
  assert.equal((await get('/api/matrix/search?limit=abc&offset=-3')).data.items.length, 3);
  assert.ok((await get('/api/matrix/grid')).data.cells.length > 0);
  assert.equal((await get('/api/matrix/document/none:1')).status, 404);
});

test('研究矩阵：一个人不停地搜会被拦，别人和管理员照常；交叉统计半分钟内只算一次', async (t) => {
  const { adminToken } = config.matrix;
  config.matrix.adminToken = 'let-me-in';
  t.after(() => { config.matrix.adminToken = adminToken; });
  const asked = [];
  const matrix = { search: () => ({ total: 0, items: [] }), grid: (...args) => { asked.push(args); return []; } };
  const { get } = await site(t, { matrix });
  const search = async (init) => (await get('/api/matrix/search?q=黄金', init)).status;
  const mine = [];
  for (let i = 0; i < 45; i++) mine.push(await search(from('203.0.113.1')));
  assert.ok(mine.slice(0, 30).every((status) => status === 200), '正常翻看不受影响');
  assert.ok(mine.includes(429));
  assert.equal(await search(from('203.0.113.2')), 200);
  assert.equal(await search({ headers: { ...from('203.0.113.1').headers, Authorization: 'Bearer let-me-in' } }), 200);

  for (const url of ['/api/matrix/grid', '/api/matrix/grid?row=topic&column=stance', '/api/matrix/grid?row=company']) assert.equal((await get(url)).status, 200);
  assert.deepEqual(asked, [['topic', 'stance'], ['company', 'stance']]);
});

test('研究矩阵：概览和分类统计要扫全库，几个人同时看只算一次；管理员看到的是眼下的', async (t) => {
  const { adminToken } = config.matrix;
  config.matrix.adminToken = 'let-me-in';
  t.after(() => { config.matrix.adminToken = adminToken; });
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const matrix = library(t);
  const count = (name) => { const real = matrix[name].bind(matrix); let n = 0; matrix[name] = (...args) => { n++; return real(...args); }; return () => n; };
  const [stats, facets] = [count('stats'), count('facets')];
  const { get } = await site(t, { matrix });
  const documents = async (init) => (await get('/api/matrix/stats', init)).data.documents;
  for (let i = 0; i < 5; i++) assert.equal(await documents(), 3);
  assert.equal(stats(), 1);
  matrix.upsertWisburgItem('report:ib', { id: '9', title: '原油：库存回落', time: '' });
  assert.equal(await documents({ headers: { Authorization: 'Bearer let-me-in' } }), 4);
  assert.equal(await documents(), 3);
  t.mock.timers.tick(15_001);
  assert.equal(await documents(), 4);

  // 换着花样要条数，也不会多算
  const values = async (query) => (await get(`/api/matrix/facets?${query}`)).data;
  const all = await values('limit=200');
  assert.ok(all.filter((f) => f.dimension === 'topic').length >= 2 && new Set(all.map((f) => f.dimension)).size > 2);
  for (const limit of [1, 2, 200]) assert.deepEqual(await values(`limit=${limit}`), matrix.facets(undefined, limit), `每一类最多 ${limit} 个`);
  assert.deepEqual(await values('dimension=topic&limit=1'), matrix.facets('topic', 1));
  assert.equal(facets(), 2 + 4, '接口只算了两次，其余是上面对照用的');
});

test('研究矩阵：翻到一万条以后照样往下给，不重复同一页', async (t) => {
  const asked = [];
  const matrix = { search: ({ offset }) => { asked.push(offset); return { total: 60_000, items: [] }; } };
  const { get } = await site(t, { matrix });
  for (const offset of [10_000, 10_030, 59_990]) assert.equal((await get(`/api/matrix/search?offset=${offset}`)).status, 200);
  assert.deepEqual(asked, [10_000, 10_030, 59_990]);
});

test('研究矩阵：正文、原始字段、内部报错只给管理员，且不会被公共缓存存下来', async (t) => {
  const { adminToken } = config.matrix;
  config.matrix.adminToken = 'let-me-in';
  t.after(() => { config.matrix.adminToken = adminToken; });
  const { get } = await site(t, { matrix: library(t) });
  const url = '/api/matrix/document/report:ib:1';
  const admin = { headers: { Authorization: 'Bearer let-me-in' } };

  const open = await get(url);
  assert.equal(open.status, 200);
  assert.doesNotMatch(open.text, /内部字段|机密正文只给管理员看，维持增持评级。\n/);
  assert.equal(open.data.fields, undefined);
  for (const headers of [{}, { Authorization: 'Bearer wrong' }, { Authorization: 'let-me-in' }, { Authorization: 'Bearer ' }]) {
    assert.equal((await get(`${url}?content=1`, { headers })).status, 403);
  }
  const search = '/api/matrix/search?q=只在正文里出现';
  assert.equal((await get(search)).data.total, 0, '正文里的词，没口令搜不到');
  const found = await get(search, admin);
  assert.equal(found.data.total, 1);
  assert.match(found.headers.get('cache-control'), /private, no-store/);

  const full = await get(`${url}?content=1`, admin);
  assert.match(full.data.content, /机密正文/);
  assert.equal(full.data.fields.internal, '内部字段');
  assert.match(full.headers.get('cache-control'), /private, no-store/);

  const stats = await get('/api/matrix/stats');
  assert.doesNotMatch(stats.text, /10\.0\.0\.7/);
  assert.deepEqual([stats.data.lastRun.status, stats.data.sync[0].failed], ['failed', true]);
  const full2 = await get('/api/matrix/stats', admin);
  assert.match(full2.text, /10\.0\.0\.7/);
  assert.match(full2.headers.get('cache-control'), /private, no-store/);
});

test('研究矩阵：部署的人选择公开全文后，不用口令也能搜正文、看正文', async (t) => {
  const { publicContent } = config.matrix;
  config.matrix.publicContent = true;
  t.after(() => { config.matrix.publicContent = publicContent; });
  const { get } = await site(t, { matrix: library(t) });
  assert.equal((await get('/api/matrix/search?q=只在正文里出现')).data.total, 1);
  const { status, data } = await get('/api/matrix/document/report:ib:1?content=1');
  assert.equal(status, 200);
  assert.match(data.content, /只在正文里出现/);
});

test('没有设管理员口令时，空口令不能当成口令用', async (t) => {
  const { get } = await site(t, { matrix: library(t) });
  for (const Authorization of ['Bearer ', 'Bearer undefined', 'Bearer null']) {
    assert.equal((await get('/api/matrix/document/report:ib:1?content=1', { headers: { Authorization } })).status, 403);
  }
});

test('主题页：两个分类里恰好同号的两篇都在，同一篇出现在两个来源里只算一次', async (t) => {
  const research = (tool) => (tool === 'list-company-reports' ? '[7] 紫金矿业与黄金\n  date: 2026-07-22T12:00:00+08:00' : REPORTS);
  const { get } = await site(t, { reply: () => page([]), research });
  assert.deepEqual((await get('/api/topic/gold')).data.items.map((i) => i.title), ['高盛：黄金目标价上调', '紫金矿业与黄金']);
});

test('主题页：自己给了关键词，就不配上路径里那个主题的名字和报价', async (t) => {
  const { get, scheduler } = await site(t, { reply: () => page([]), research: () => REPORTS });
  scheduler.quotes.set('XAUUSD', { at: 7, seededAt: 7, quote: { code: 'XAUUSD', name: '现货黄金', close: '4026.47' } });
  const [gold, tesla] = [(await get('/api/topic/gold')).data, (await get('/api/topic/gold?q=特斯拉')).data];
  assert.deepEqual([gold.label, gold.code, gold.keyword], ['黄金', 'XAUUSD', '黄金']);
  assert.deepEqual([gold.quote.close, gold.quote._at], ['4026.47', 7], '顶上带着这个品种的最新价和取到的时间');
  assert.deepEqual([tesla.label, tesla.code, tesla.keyword, tesla.quote], ['特斯拉', undefined, '特斯拉', null]);
});

test('搜索词里的全角字母数字按半角搜；标点不动', async (t) => {
  const asked = [];
  const { get } = await site(t, { matrix: { search: ({ query }) => { asked.push(query); return { total: 0, items: [] }; } } });
  for (const q of ['ＡＩ　２０２７', '高盛：展望，５％']) await get(`/api/matrix/search?q=${encodeURIComponent(q)}`);
  assert.deepEqual(asked, ['AI 2027', '高盛：展望，5％']);
});

test('主题页：快讯再多也只取最新的二十五条，不把研报和资讯挤到看不见', async (t) => {
  const { get } = await site(t, { reply: (tool) => (tool === 'search_flash' ? page(Array.from({ length: 80 }, (_, i) => flash(i + 1))) : undefined), research: () => REPORTS });
  const { counts, items } = (await get('/api/topic/gold')).data;
  assert.equal(counts.flash, 25);
  assert.ok(items.some((i) => i.title.startsWith('高盛')));
});

test('主题页：几个来源合在一起按时间排；有来源没取到就写明，并很快重试', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  let down = true;
  const { get, calls } = await site(t, {
    reply: (tool) => (tool === 'search_flash' ? page([flash(1)]) : page([{ id: 'n1', title: '资讯', introduction: '', time: at(3), url: '' }])),
    research: (tool) => { if (down && tool === 'list-feed') throw new McpTransportError('timeout', 'x'); return REPORTS; },
  });
  const first = await get('/api/topic/gold');
  assert.deepEqual(first.data.missing, ['投研资讯']);
  assert.deepEqual(first.data.items.map((i) => i.kind).slice(0, 2), ['flash', 'news']);
  assert.ok(first.data.items.some((i) => i.title.startsWith('高盛')));
  const total = Object.values(first.data.counts).reduce((a, b) => a + b, 0);
  assert.equal(total, first.data.items.length);
  const spent = calls.length;
  down = false;
  await get('/api/topic/gold');
  assert.equal(calls.length, spent, '半分钟内先用着手上的');
  t.mock.timers.tick(31_000);
  assert.deepEqual((await get('/api/topic/gold')).data.missing, []);
  const complete = calls.length;
  t.mock.timers.tick(200_000);
  await get('/api/topic/gold');
  assert.equal(calls.length, complete, '取全了就多用几分钟');
});

test('主题页：所有来源都失败要报错，不能显示成“没有消息”', async (t) => {
  const { get } = await site(t, { reply: () => { throw new McpTransportError('unreachable', 'x'); } });
  const res = await get('/api/topic/gold');
  assert.deepEqual([res.status, res.error.kind], [502, 'upstream']);
  assert.equal((await get('/api/topic/nope')).status, 404);
  assert.equal((await get('/api/topics')).status, 200);
});

test('智堡路由：编号和分类先核对再发请求，写错不花额度', async (t) => {
  const asked = [];
  const { get } = await site(t, { research: (tool, args) => { asked.push([tool, args]); return tool.startsWith('get') ? '# 标题\n\n正文' : REPORTS; } });
  for (const url of ['/api/research/report/ib/abc', '/api/research/report/ib/1e3', '/api/research/report/ib/9007199254740993', '/api/research/report/nope/1', '/api/research/reports/nope', '/api/research/article/0x10', '/api/research/feed?startTime=yesterday']) {
    assert.equal((await get(url)).status, 400, url);
  }
  assert.equal(asked.length, 0);
  assert.equal((await get('/api/research/reports/ib?first=9999')).data.items[0].id, '7');
  assert.equal(asked[0][1].first, 100);
  await get('/api/research/report/ib/0042');
  await get('/api/research/report/ib/42');
  assert.equal(asked.length, 2, '同一篇只取一次');
  assert.ok((await get('/api/research/meta')).data.categories.length > 0);
});

test('跨域：只放行配置过的网站；声明响应随来源变化，免得缓存串用', async (t) => {
  config.corsOrigins = ['https://a.example'];
  t.after(() => { config.corsOrigins = []; });
  const { get } = await site(t);
  const visit = (Origin, method = 'GET') => get('/api/quota', { method, headers: Origin ? { Origin } : {} });
  const good = await visit('https://a.example');
  assert.equal(good.headers.get('access-control-allow-origin'), 'https://a.example');
  for (const origin of ['https://evil.example', 'https://a.example.evil.example', 'null', '']) {
    const res = await visit(origin);
    assert.equal(res.headers.get('access-control-allow-origin'), null, origin);
    assert.match(res.headers.get('vary') ?? '', /Origin/i, origin);
  }
  assert.equal((await visit('https://a.example', 'OPTIONS')).status, 204);
  assert.equal((await visit('https://evil.example', 'OPTIONS')).status, 403);
});

test('推送流不压缩：压缩会把事件攒住，页面就不实时了；普通接口照常压缩', async (t) => {
  const { base } = await site(t);
  const headers = { 'Accept-Encoding': 'gzip' };
  const stream = await openStream(`${base}/api/stream?codes=XAUUSD`, headers);
  t.after(() => stream.close());
  assert.equal(stream.res.headers.get('content-encoding'), null);
  await stream.until((events) => events.some((e) => e.type === 'hello'));
  assert.equal((await fetch(`${base}/api/universe`, { headers })).headers.get('content-encoding'), 'gzip');
});

test('静态文件：带指纹的长期缓存，页面每次核对，旧脚本不存在时不回首页内容', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-dist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const webDist = path.join(dir, '.releases/dist'); // 上级目录以点开头，页面也要能打开
  fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDist, 'index.html'), '<title>首页</title>');
  fs.writeFileSync(path.join(webDist, 'assets/app-1a2b.js'), 'export {}');
  const { get } = await site(t, { webDist });
  assert.match((await get('/assets/app-1a2b.js')).headers.get('cache-control'), /immutable/);
  const gone = await get('/assets/app-0000.js');
  assert.equal(gone.status, 404);
  assert.doesNotMatch(gone.text, /首页/);
  for (const url of ['/', '/research', '/index.html', '/a/b/c']) {
    const res = await get(url);
    assert.match(res.text, /首页/, url);
    assert.doesNotMatch(res.headers.get('cache-control'), /max-age=[1-9]/, url);
  }
  assert.equal((await get('/..%2f..%2fpackage.json')).text.includes('"scripts"'), false);
});

test('前端还没构建时说清楚该怎么做；接口默认不许缓存，也不透露用了什么框架', async (t) => {
  const { get } = await site(t);
  const home = await get('/');
  assert.equal(home.status, 404);
  assert.match(home.text, /npm run build/);
  const api = await get('/api/quota');
  assert.equal(api.headers.get('cache-control'), 'no-store');
  assert.equal(api.headers.get('x-powered-by'), null);
  assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
});
