import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { QuotaLedger } from '../dist/core/quota.js';
import { parseTime } from '../dist/core/time.js';
import { flashKey, mergeLatest, pageBefore, takeFresh } from '../dist/core/feed.js';
import { parseCodes } from '../dist/core/universe.js';
import { toPublicError } from '../dist/core/errors.js';
import { Jin10Service } from '../dist/mcp/jin10.js';
import { McpAuthError, McpClient, McpProtocolError, McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import { envelope, startFakeMcp, toolError } from '../test-support/fake-mcp.mjs';

/** 只替换上游答复，账本和清洗都用真的。 */
function service(reply, options = {}) {
  const ledger = new QuotaLedger(options.limit ?? 1500, 0, 24, undefined, options.demandRatio ?? 1);
  const asked = [];
  const client = {
    async callTool(tool, args) {
      asked.push({ tool, args });
      return typeof reply === 'function' ? reply(tool, args) : reply;
    },
    readResource: async () => reply,
  };
  return { jin10: new Jin10Service(client, ledger), ledger, asked };
}

test('报价：缺字段补空、数字转字符串，代码以请求为准', async () => {
  const { jin10 } = service({ code: 'xauusd ', name: '', close: 4026.4, open: '4000', volume: '12', time: null });
  assert.deepEqual(await jin10.getQuote('XAUUSD'), {
    code: 'XAUUSD', name: 'XAUUSD', time: '', open: '4000', close: '4026.4', high: '', low: '', volume: 12, ups_price: '', ups_percent: '',
  });
});

test('报价没有有效的最新价时按取不到处理，不让 NaN 流到界面上', async () => {
  for (const bad of [null, undefined, [], 'text', {}, { close: '' }, { close: '--' }, { close: null }]) {
    await assert.rejects(service(bad).jin10.getQuote('XAUUSD'), McpToolError, JSON.stringify(bad));
  }
});

test('K 线：倒序转升序，重复时间只留一根，坏数据剔除', async () => {
  const bar = (time, close = '1') => ({ time, open: '1', high: '1', low: '1', close, volume: 1 });
  const { jin10, asked } = service({
    name: '黄金',
    klines: [bar(180, '3'), bar(120, '旧'), bar(120, '2'), null, bar(60), { ...bar(240), high: 'NaN' }, bar(null), bar('300', '5')],
  });
  const series = await jin10.getKline('XAUUSD', { count: 500.7 });
  assert.deepEqual(series.klines.map((b) => [b.time, b.close]), [[60, '1'], [120, '2'], [180, '3'], [300, '5']]);
  assert.ok(series.klines.every((b) => b.volume === 1));
  assert.equal(asked[0].args.count, 100);
  assert.deepEqual(await service({ name: 'x' }).jin10.getKline('XAUUSD'), { code: 'XAUUSD', name: 'x', klines: [] });
  assert.equal((await service({ klines: [] }).jin10.getKline('XAUUSD')).name, 'XAUUSD', '没给名字就用代码');
  await assert.rejects(service(null).jin10.getKline('XAUUSD'), McpToolError);
});

test('列表：数组和分页信封都认；没有游标就不能再翻页', async () => {
  const item = { content: '内容', time: '2026-12-25 10:00:00', url: '' };
  assert.deepEqual(await service([item]).jin10.searchFlash('x'), { items: [item], next_cursor: null, has_more: false });
  assert.deepEqual(await service({ items: [item], next_cursor: 123, has_more: true }).jin10.listFlash(), { items: [item], next_cursor: 123, has_more: true });
  assert.equal((await service({ items: [item], next_cursor: null, has_more: true }).jin10.listFlash()).has_more, false);
  assert.equal((await service({ items: [item], next_cursor: 'abc' }).jin10.listFlash()).has_more, true);
  assert.deepEqual(await service(undefined).jin10.listFlash(), { items: [], next_cursor: null, has_more: false });
});

test('快讯和资讯：没有正文或标题的丢掉，编号统一成字符串', async () => {
  const flashes = await service({ items: [{ content: ' ', title: '只有标题' }, { content: '' }, null, { content: '正常', id: 7 }] }).jin10.listFlash();
  assert.deepEqual(flashes.items.map((i) => [i.content, i.id]), [['只有标题', undefined], ['正常', '7']]);
  const news = await service({ items: [{ id: 1, title: 'A' }, { id: 2 }, { title: '没有编号' }] }).jin10.listNews();
  assert.deepEqual(news.items, [{ id: '1', title: 'A', introduction: '', time: '', url: '' }]);
});

test('日历：不是数组也不报错，没公布的数值统一是 null', async () => {
  const raw = { title: 'CPI', pub_time: '2026-12-25 21:30', star: '9', previous: 3.2, consensus: '', actual: undefined, revised: '-', affect_txt: null };
  const expected = [{ title: 'CPI', pub_time: '2026-12-25 21:30', star: 5, previous: '3.2', consensus: null, actual: null, revised: '-', affect_txt: '' }];
  assert.deepEqual(await service([raw, { title: '' }]).jin10.listCalendar(), expected);
  assert.deepEqual(await service({ items: [raw] }).jin10.listCalendar(), expected);
  for (const junk of [null, undefined, 'x', {}]) assert.deepEqual(await service(junk).jin10.listCalendar(), []);
});

test('有内容却一条都认不出来，是上游换了格式：当成取不到，不能悄悄显示成没有内容', async () => {
  const renamed = { list: [{ content: '快讯', title: '标题', id: 1 }], has_more: true };
  const fields = { items: [{ text: '快讯', headline: '标题' }] };
  for (const odd of [renamed, fields, [{ text: '快讯' }]]) {
    const { jin10 } = service(odd);
    const reads = [() => jin10.listFlash(), () => jin10.searchFlash('x'), () => jin10.listNews(), () => jin10.searchNews('x'), () => jin10.listCalendar(), () => jin10.quoteCodes()];
    for (const read of reads) {
      await assert.rejects(read(), (err) => err instanceof McpToolError && /认不出来/.test(err.detail), `${read} ${JSON.stringify(odd)}`);
    }
  }
  for (const odd of [{ klines: [{ t: 1_780_000_000, c: '1' }] }, { bars: [{ time: 1_780_000_000 }] }]) {
    await assert.rejects(service({ name: '黄金', ...odd }).jin10.getKline('XAUUSD'), McpToolError, JSON.stringify(odd));
  }
  const blank = { content: '', title: ' ', time: '2026-12-25 10:00:00' };
  for (const empty of [{ items: null }, { items: [] }, [], { items: [], tags: ['黄金'] }, { items: null, tags: ['黄金'] }, '暂无数据', { items: [blank] }, [blank]]) {
    assert.deepEqual((await service(empty).jin10.listFlash()).items, [], JSON.stringify(empty));
  }
});

test('资讯详情：上游没给就报错；列表里没带编号时用请求的编号', async () => {
  assert.equal((await service({ title: 'A', content: '正文' }).jin10.getNews('42')).id, '42');
  await assert.rejects(service(null).jin10.getNews('42'), McpToolError);
});

test('账本：每次调用记一次；重发补记；本地额度不足时不碰上游', async (t) => {
  let n = 0;
  const fake = await startFakeMcp({ answer: (rpc) => (rpc.method === 'tools/call' ? (++n === 1 ? { status: 502 } : envelope({ close: '1' })) : undefined) });
  const mcp = new McpClient({ url: fake.url, token: 't', protocolVersion: '2025-11-25', retryDelayMs: 1 });
  t.after(async () => { await mcp.close(); await fake.close(); });
  const ledger = new QuotaLedger(3, 0, 24);
  const jin10 = new Jin10Service(mcp, ledger);
  await jin10.getQuote('XAUUSD');
  assert.equal(ledger.used('get_quote'), 2, '网关 502 之后重发了一次，上游可能两次都计了数');
  await jin10.getQuote('XAUUSD');
  await assert.rejects(jin10.getQuote('XAUUSD'), (err) => err instanceof McpRateLimitError && err.detail === '今天的行情次数用完了，最迟北京时间零点恢复');
  assert.equal(fake.count('tools/call'), 3);
});

test('上游回限流后，这个工具先停下来，其他工具不受影响', async (t) => {
  const fake = await startFakeMcp({ answer: (rpc) => (rpc.method === 'tools/call' ? toolError('今日该工具调用次数已达上限') : undefined) });
  const mcp = new McpClient({ url: fake.url, token: 't', protocolVersion: '2025-11-25' });
  t.after(async () => { await mcp.close(); await fake.close(); });
  const ledger = new QuotaLedger(1500, 0.1, 24);
  const jin10 = new Jin10Service(mcp, ledger);
  await assert.rejects(jin10.getQuote('XAUUSD'), McpRateLimitError);
  await assert.rejects(jin10.getQuote('XAUUSD'), McpRateLimitError);
  assert.equal(fake.count('tools/call'), 1);
  assert.equal(ledger.canSpend('get_kline'), true);
});

test('时间：带时区的按原样，不带时区的一律当北京时间，和机器时区无关', () => {
  const expected = Date.UTC(2026, 6, 23, 4, 34, 56);
  for (const raw of ['2026-07-23T12:34:56+08:00', '2026-07-23T04:34:56Z', '2026-07-23 12:34:56', '2026-07-23T12:34:56', ' 2026-7-23 12:34:56.789 ']) {
    assert.equal(parseTime(raw), expected, raw);
  }
  assert.equal(parseTime('2026-07-23 12:34'), Date.UTC(2026, 6, 23, 4, 34));
  assert.equal(parseTime('2026-07-23'), Date.UTC(2026, 6, 22, 16));
  for (const junk of ['', '待定', '2026-13-40 99:99', null, undefined, 5]) assert.ok(Number.isNaN(parseTime(junk)), String(junk));
});

test('快讯去重键：空编号和空链接不能让不同的快讯撞在一起', () => {
  const a = { content: '甲', time: '2026-12-25 10:00:00', url: '' };
  const b = { content: '乙', time: '2026-12-25 10:00:00', url: '' };
  assert.notEqual(flashKey(a), flashKey(b));
  assert.equal(flashKey({ ...a, url: 'https://x/1' }), 'https://x/1');
  assert.equal(flashKey({ ...a, id: '9', url: 'https://x/1' }), '9');
});

test('缓冲区按时间从新到旧，超量丢最旧的，时间认不出的垫底', () => {
  const item = (time) => ({ time });
  const buffer = [item('2026-12-25 10:03'), item('2026-12-25 10:01')];
  mergeLatest(buffer, [item('2026-12-25 10:02'), item('待定'), item('2026-12-25T10:04:00+08:00')], 4, (i) => i.time);
  assert.deepEqual(buffer.map((i) => i.time.slice(-8)), ['00+08:00', '25 10:03', '25 10:02', '25 10:01']);
});

test('挑新条目：见过的不要，文字更正过的算新的；同一页里撞了键的只留靠前那条', () => {
  const seen = new Map();
  const item = (id, text) => ({ id, text });
  const take = (...page) => takeFresh(page, seen, (i) => i.id, 3).map((i) => i.text);
  assert.deepEqual(take(item('b', '降息25基点'), item('a', '甲')), ['降息25基点', '甲']);
  assert.deepEqual(take(item('b', '降息25基点'), item('a', '甲')), []);
  assert.deepEqual(take(item('c', '丙'), item('b', '降息50基点'), item('a', '甲')), ['丙', '降息50基点']);
  assert.deepEqual(take(item('b', '降息50基点')), []);
  assert.deepEqual(take(item('d', '新'), item('d', '旧')), ['新']);
  assert.equal(seen.size, 3, '只记最近几条');
});

test('更正过的条目换掉原来那条，不会一条变两条', () => {
  const buffer = [{ id: 'b', time: '2026-12-25 10:02', text: '错的' }, { id: 'a', time: '2026-12-25 10:01', text: '甲' }];
  mergeLatest(buffer, [{ id: 'b', time: '2026-12-25 10:02', text: '对的' }], 10, (i) => i.id);
  assert.deepEqual(buffer.map((i) => i.text), ['对的', '甲']);
});

test('从缓冲区翻页：够一页就停，不多给；边界那一秒的重给一遍', () => {
  const at = (sec) => Date.UTC(2026, 11, 25, 1, 0, sec);
  const buffer = [9, 8, 8, 7, 6, 5, 4].map((sec) => ({ sec, time: new Date(at(sec)).toISOString() }));
  const page = pageBefore(buffer, at(8), 0, 4);
  assert.deepEqual(page.items.map((i) => i.sec), [8, 8, 7, 6]);
  assert.equal(page.next, at(6));
  assert.equal(pageBefore(buffer, at(8), at(8), 4), null, '只剩边界那一秒的，再给一遍就永远翻不下去');
});

test('品种代码：大小写、空格、重复、超量、注入都能处理', () => {
  assert.deepEqual(parseCodes(' xauusd, XAUUSD ,usoil,,'), ['XAUUSD', 'USOIL']);
  assert.deepEqual(parseCodes(['eurusd', 'a,b']), ['EURUSD', 'A', 'B']);
  assert.deepEqual(parseCodes('<script>,../../etc,A B,ＸＡＵ,' + 'X'.repeat(21)), []);
  for (const junk of [undefined, null, 5, {}, [{}]]) assert.deepEqual(parseCodes(junk), []);
  assert.equal(parseCodes(Array.from({ length: 500 }, (_, i) => `C${i}`).join(',')).length, 120);
});

test('对外的错误说人话、分状态码，绝不带出上游正文和地址', () => {
  const secret = 'https://mcp.internal/mcp token=abc123 at Object.<anonymous> (/srv/app.js:1:1)';
  const cases = [
    [new McpTransportError('http', `get_quote HTTP 500: ${secret}`, { status: 500 }), 502, 'upstream'],
    [new McpTransportError('unreachable', secret), 502, 'upstream'],
    [new McpTransportError('timeout', secret), 504, 'timeout'],
    [new McpTransportError('http', secret, { status: 429, retryAfterMs: 1_500 }), 503, 'busy'],
    [new McpAuthError(401), 502, 'auth'],
    [new McpProtocolError({ code: -32602, message: secret }), 502, 'protocol'],
    [new TypeError(secret), 500, 'internal'],
    [secret, 500, 'internal'],
  ];
  for (const [err, status, kind] of cases) {
    const out = toPublicError(err);
    assert.deepEqual([out.status, out.kind], [status, kind]);
    assert.doesNotMatch(JSON.stringify(out), /internal\/mcp|abc123|app\.js/);
    assert.match(out.message, /^[\u4e00-\u9fa5，]+$/);
  }
  assert.equal(toPublicError(cases[3][0]).retryAfterSec, 2);
  assert.deepEqual(toPublicError(new McpToolError('get_quote', '品种不存在')), { status: 502, kind: 'tool', tool: 'get_quote', message: '品种不存在' });
  assert.equal(toPublicError(new McpToolError('x', '长'.repeat(5_000))).message.length, 201);
});

test('千分位照样能读；恰好为 0 的价格是占位，不能当成真的', async () => {
  const quote = await service({ close: '45,112.50', open: '1,045,000', volume: '12,345' }).jin10.getQuote('US30');
  assert.deepEqual([quote.close, quote.open, quote.volume], ['45112.50', '1045000', 12345]);
  await assert.rejects(service({ close: '0.000' }).jin10.getQuote('XAUUSD'), McpToolError);
  assert.equal((await service({ close: '-37.63' }).jin10.getQuote('USOIL')).close, '-37.63', '负油价真的出现过');
});

test('K 线同一分钟有两根时留先到的那根：上游从新到旧排，先到的更新', async () => {
  const bar = (close) => ({ time: 120, open: '1', high: '9', low: '1', close, volume: 1 });
  const { klines } = await service({ klines: [bar('新'), bar('3'), bar('2')] }).jin10.getKline('XAUUSD');
  assert.deepEqual(klines.map((b) => b.close), ['3']);
});

test('资讯有正文没标题也给看，不能白花一次额度', async () => {
  const news = await service({ id: 7, content: '正文' }).jin10.getNews('7');
  assert.deepEqual([news.title, news.content], ['（无标题）', '正文']);
});

test('没发出去的调用不扣额度', async () => {
  const ledger = new QuotaLedger(10, 0, 24);
  const jin10 = new Jin10Service({
    async callTool(_tool, _args, { onUnsent }) { onUnsent(); throw new McpTransportError('unreachable', '连不上'); },
    readResource: async () => [],
  }, ledger);
  for (let i = 0; i < 30; i++) await assert.rejects(jin10.getQuote('XAUUSD'), McpTransportError);
  assert.equal(ledger.used('get_quote'), 0);
});

test('认不出的时间就是认不出，不硬凑日期；斜杠和点分隔的按北京时间', () => {
  for (const raw of ['待定 5', '5', '昨天', '', null]) assert.ok(Number.isNaN(parseTime(raw)), String(raw));
  assert.equal(parseTime('2026/07/23 12:34'), Date.parse('2026-07-23T12:34:00+08:00'));
  assert.equal(parseTime('2026.7.3'), Date.parse('2026-07-03T00:00:00+08:00'));
});

test('同一秒里开头相同的两条长快讯不能并成一条', () => {
  const item = (tail) => ({ content: `${'同一段开头'.repeat(10)}${tail}`, time: '2026-07-23 12:34:56', url: '' });
  assert.notEqual(flashKey(item('甲')), flashKey(item('乙')));
});

test('上游把地址、路径或密钥写进业务错误时，对外换成通用说法', () => {
  for (const detail of ['调用 http://10.0.0.8/api 失败', '无法读取 /srv/app/config.json', 'invalid api_key', 'token 已过期', `签名 ${'a1'.repeat(20)} 不对`,
    'connect ECONNREFUSED', 'cache.internal:6379 没有响应', 'java.lang.NullPointerException', 'SQL syntax error near', 'failed at load (index.js)']) {
    assert.equal(toPublicError(new McpToolError('get_quote', detail)).message, '数据源返回了一个错误，请稍后再试', detail);
  }
  assert.equal(toPublicError(new McpToolError('get_quote', 'XAUUSD 暂无报价（错误码 1003）')).message, 'XAUUSD 暂无报价（错误码 1003）');
});

test('再长、再怪的上游报错也很快处理完，截断时不把表情切成两半', () => {
  const start = performance.now();
  for (const text of ['a.'.repeat(100_000), 'a-'.repeat(100_000), 'x '.repeat(100_000)]) assert.ok(toPublicError(new McpToolError('get_quote', text)).message.length <= 201);
  assert.ok(performance.now() - start < 500, `用了 ${Math.round(performance.now() - start)} 毫秒`);
  const { message } = toPublicError(new McpToolError('get_quote', `${'长'.repeat(199)}📈📈`));
  assert.equal(message, `${'长'.repeat(199)}…`);
});
