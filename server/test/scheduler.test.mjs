import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { config } from '../dist/config.js';
import { UNIVERSE, weightOf } from '../dist/core/universe.js';
import { McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import { bar, beijing, offline, simulate } from '../test-support/sim.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** 起一个模拟环境，测试结束自动停掉时钟。 */
const sim = async (t, options) => {
  const s = await simulate(options);
  t.after(() => s.stop());
  return s;
};
const gaps = (calls) => calls.slice(1).map((c, i) => c.at - calls[i].at);

test('全天跑满：每个工具用掉绝大部分可用额度又不超支，间隔始终稳定在 64 秒左右', async (t) => {
  const s = await sim(t);
  await s.advance(DAY - 2_000, 2_000);

  for (const tool of ['get_quote', 'get_kline', 'list_flash', 'list_news']) {
    const used = s.count(tool);
    assert.ok(used <= 1350, `${tool} 用了 ${used} 次，超过可用的 1350`);
    assert.ok(used >= 1330, `${tool} 只用了 ${used} 次，剩下的到零点就作废了`);
  }
  const steady = gaps(s.calls.filter((c) => c.tool === 'get_kline' && c.at > beijing(1)));
  assert.ok(Math.min(...steady) >= 60_000 && Math.max(...steady) <= 68_000, `间隔范围 ${Math.min(...steady)} 至 ${Math.max(...steady)}`);
});

test('傍晚才启动、账上写着今天还没用过：剩下的额度在零点前用掉，但不会快过最短间隔', async (t) => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-')), 'quota.json');
  t.after(() => fs.rmSync(path.dirname(stateFile), { recursive: true }));
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, day: '2020-01-01', counts: {}, blocked: [] }));
  const s = await sim(t, { start: beijing(18), stateFile });
  await s.advance(6 * HOUR - 2_000, 2_000);
  const calls = s.calls.filter((c) => c.tool === 'get_kline');
  assert.ok(Math.min(...gaps(calls).slice(1)) >= 30_000);
  assert.ok(calls.length > 600 && calls.length <= 1350, `用了 ${calls.length} 次`);
});

test('一个品种取不到，不影响其余品种和两条通道', async (t) => {
  const bad = 'XPTUSD';
  const s = await sim(t, {
    reply: (tool, args) => {
      if (args.code === bad) throw new McpToolError(tool, '品种不存在');
    },
  });
  await s.advance(2 * MIN);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length - 1, '其余品种应在冷启动冲刺里全部补齐');

  await s.advance(6 * HOUR, 2_000);
  for (const tool of ['get_quote', 'get_kline']) {
    const wasted = s.calls.filter((c) => c.tool === tool && c.code === bad).length;
    assert.ok(wasted <= 12, `坏品种 6 小时里白问了 ${wasted} 次 ${tool}`);
  }
  assert.ok(s.count('get_quote') > 300 && s.count('get_kline') > 300);
  const oldest = Math.max(...[...s.scheduler.quotes.values()].map((q) => Date.now() - q.at));
  assert.ok(oldest < 45 * MIN, `最旧的报价已有 ${Math.round(oldest / MIN)} 分钟`);
});

test('连着几个品种都被拒，当成通道故障整体退避，不把额度浪费在挨个试错上', async (t) => {
  const s = await sim(t, {
    reply: (tool) => {
      if (tool === 'get_quote') throw new McpToolError(tool, '服务维护中');
    },
  });
  await s.advance(HOUR);
  assert.ok(s.count('get_quote') <= 20, `维护期间一小时问了 ${s.count('get_quote')} 次`);
});

for (const [what, fail] of [
  ['账号没有权限看股指', (tool) => new McpToolError(tool, '没有权限')],
  ['上游一查股指就报 500', () => new McpTransportError('http', 'HTTP 500', { status: 500 })],
]) test(`${what}，十七个全取不到：能取的十六个几分钟内都有价，之后照常刷新`, async (t) => {
  const equities = new Set(UNIVERSE.filter((i) => i.asset === 'equity').map((i) => i.code));
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, args) => {
      if (equities.has(args.code)) throw fail(tool);
    },
  });
  const page = s.connect(UNIVERSE.map((i) => i.code));
  const rest = UNIVERSE.map((i) => i.code).filter((c) => !equities.has(c));
  await s.advance(8 * MIN);
  assert.deepEqual(rest.filter((c) => !s.scheduler.quotes.has(c)), [], '能取的应该早就都有价了');

  let oldest = 0;
  for (let i = 0; i < 180; i++) {
    await s.advance(MIN);
    oldest = Math.max(oldest, ...rest.map((c) => Date.now() - s.scheduler.quotes.get(c).at));
  }
  assert.ok(oldest < 55 * MIN, `能取的品种最久 ${Math.round(oldest / MIN)} 分钟没更新`);
  assert.deepEqual(page.of('status').filter((e) => e.detail), []);
});

test('上游中断：退避从 15 秒翻倍到 5 分钟封顶，恢复后自动续上，并如实推送状态', async (t) => {
  let down = false;
  const s = await sim(t, { reply: () => { if (down) throw offline(); } });
  await s.advance(5 * MIN);
  const page = s.connect(['XAUUSD']);

  down = true;
  const from = Date.now();
  await s.advance(HOUR);
  const tries = gaps(s.calls.filter((c) => c.tool === 'get_quote' && c.at > from));
  assert.ok(tries[0] >= 15_000 && tries[0] <= 16_000, `第一次重试等了 ${tries[0]}ms`);
  assert.ok(tries.every((g, i) => i === 0 || g >= tries[i - 1] - 1_000), '等待应该越来越长');
  assert.ok(tries.at(-1) <= 300_000);
  assert.deepEqual(page.of('status').map((e) => e.mcp), ['down'], '只在状态变化时推一次');
  assert.doesNotMatch(page.of('status')[0].detail, /10\.0\.0\.7|ECONNREFUSED/, '不能把内部地址推给浏览器');
  assert.equal(s.scheduler.status.upstream.mcp, 'down');
  assert.ok(s.logs.some((l) => l.includes('ECONNREFUSED')), '原始错误要留在服务端日志里');

  down = false;
  await s.advance(6 * MIN);
  assert.deepEqual(page.of('status').map((e) => e.mcp), ['down', 'up']);
  assert.equal(s.scheduler.status.lastError, null);
});

test('从开机起每一样都被上游拒绝：几分钟后告诉页面断了，不会一直停在“连接中”；肯给了马上恢复', async (t) => {
  let refused = true;
  const s = await sim(t, { reply: (tool) => { if (refused) throw new McpToolError(tool, '服务维护中'); } });
  const page = s.connect(['XAUUSD']);
  assert.equal(s.scheduler.status.upstream.mcp, 'connecting');
  await s.advance(5 * MIN);
  assert.deepEqual(page.of('status').map((e) => [e.mcp, e.detail]), [['down', '服务维护中']]);
  refused = false;
  await s.advance(6 * MIN);
  assert.deepEqual([page.of('status').at(-1).mcp, page.of('status').at(-1).detail], ['up', undefined]);
});

test('偶尔一次失败 15 秒后就重试，不惊动用户', async (t) => {
  let failOnce = true;
  const s = await sim(t, {
    reply: (tool) => {
      if (tool === 'list_flash' && failOnce) { failOnce = false; throw offline(); }
    },
  });
  const page = s.connect();
  await s.advance(20_000);
  assert.equal(s.count('list_flash'), 2);
  assert.deepEqual(page.of('status').map((e) => e.mcp), ['up']);
});

test('上游要求等多久就等多久，但最多听它一小时', async (t) => {
  const s = await sim(t, {
    reply: (tool) => {
      if (tool === 'list_news') throw new McpTransportError('http', 'HTTP 429', { status: 429, retryAfterMs: 20 * MIN });
      if (tool === 'list_flash') throw new McpTransportError('http', 'HTTP 429', { status: 429, retryAfterMs: 5 * DAY });
    },
  });
  await s.advance(2 * HOUR + MIN);
  assert.ok(gaps(s.calls.filter((c) => c.tool === 'list_news')).every((g) => g >= 20 * MIN));
  assert.equal(s.count('list_flash'), 3);
});

test('浏览器反复进出不多花额度，也不会叠出第二条轮询链', async (t) => {
  const s = await sim(t, { latency: 400 });
  await s.advance(2 * MIN);
  const before = { get_kline: s.count('get_kline'), get_quote: s.count('get_quote') };
  for (let i = 0; i < 20; i++) {
    const page = s.connect(['XAUUSD'], 'XAUUSD');
    await s.advance(300, 100);
    page.close();
    await s.advance(300, 100);
  }
  for (const [tool, count] of Object.entries(before)) {
    assert.ok(s.count(tool) - count <= 2, `20 次进出触发了 ${s.count(tool) - count} 次 ${tool}`);
  }

  const mark = Date.now();
  await s.advance(20 * MIN);
  const after = s.count('get_kline', mark);
  assert.ok(after >= 17 && after <= 20, `单条链 20 分钟应约 19 次，实际 ${after}`);
});

test('100 个人看同一张图和 1 个人看，消耗一样', async (t) => {
  const used = [];
  for (const viewers of [1, 100]) {
    const s = await simulate();
    await s.advance(2 * MIN);
    for (let i = 0; i < viewers; i++) s.connect(['XAUUSD'], 'XAUUSD');
    const mark = Date.now();
    await s.advance(HOUR);
    used.push(s.count('get_kline', mark) + s.count('get_quote', mark));
    s.stop();
  }
  assert.equal(used[0], used[1]);
});

test('在途请求没回来时又被催：等它回来接着跑，同一时刻只有一个请求', async (t) => {
  let running = 0;
  let peak = 0;
  const s = await sim(t, {
    reply: async (tool) => {
      if (tool !== 'get_quote') return undefined;
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      running--;
      return undefined;
    },
  });
  for (let i = 0; i < 10; i++) {
    s.connect([UNIVERSE[i].code]);
    await s.advance(500, 100);
  }
  await s.advance(MIN);
  assert.equal(peak, 1);
});

test('正在读品种列表时又通知“变了”：读完这一遍马上再读，不会等到六小时后；这一遍失败了就先退避', async (t) => {
  for (const fails of [false, true]) {
    let list = [{ code: 'XAUUSD', name: '现货黄金' }];
    const s = await sim(t, {
      reply: async (tool) => {
        if (tool !== 'codes') return undefined;
        const answer = list;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        if (fails) throw offline();
        return answer;
      },
    });
    await s.advance(1_000);
    list = [...list, { code: 'NEW', name: '新上的品种' }];
    s.scheduler.refreshCodes();
    await s.advance(10_000);
    assert.equal(s.count('codes'), fails ? 1 : 2);
    if (!fails) assert.equal(s.scheduler.codes.length, 2);
    s.stop();
  }
});

test('刚启动时每条通道只跑一遍，不多花额度', async (t) => {
  const s = await sim(t);
  await s.advance(MIN);
  for (const tool of ['codes', 'list_calendar', 'list_news', 'list_flash']) assert.equal(s.count(tool), 1, tool);
});

test('几个人看不同的品种，图表轮流刷新，不会只顾第一个', async (t) => {
  const s = await sim(t);
  await s.advance(2 * MIN);
  const watching = ['XAUUSD', 'USOIL', 'EURUSD'];
  const pages = watching.map((code) => s.connect([code], code));
  await s.advance(20 * MIN);
  for (const [i, page] of pages.entries()) {
    const bars = page.of('kline');
    assert.ok(bars.length >= 5, `${watching[i]} 20 分钟只刷新了 ${bars.length} 次`);
    assert.ok(bars.every((e) => e.code === watching[i]), '只该收到自己在看的品种');
  }
});

test('打开图表先过访客限流：被拦下就等轮询来补，一分钟左右也有图', async (t) => {
  const s = await sim(t);
  await s.advance(5 * MIN);
  const page = s.connect(['BVSP']);
  s.bus.update(page.id, ['BVSP'], 'BVSP');
  const before = s.calls.length;
  s.scheduler.openChart('BVSP', () => { throw new Error('操作太快了'); });
  await s.flush();
  assert.equal(s.calls.length, before);
  await s.advance(70_000);
  assert.ok(page.of('kline').length >= 1);
  s.scheduler.openChart('MADEUP', () => assert.fail('不认识的代码不该走到这一步'));
});

test('新打开的图表立刻有数据；同一时刻多个入口只算一次调用', async (t) => {
  const s = await sim(t, { latency: 50 });
  await s.advance(2 * MIN);
  const before = s.count('get_kline');
  const page = s.connect(['BVSP'], 'BVSP');
  const [a, b] = [s.scheduler.kline('BVSP'), s.scheduler.kline('BVSP')];
  await s.advance(200, 50);
  assert.equal(s.count('get_kline') - before, 1);
  assert.equal((await a).at, (await b).at);
  assert.equal(page.of('kline').length, 1);
  await s.scheduler.kline('BVSP');
  assert.equal(s.count('get_kline') - before, 1, '刚取过的直接复用');
});

test('一张图一直有人在看：新来的人直接用手上的，不再各花一次额度；没人看着的图照旧现取', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  s.connect(['XAUUSD'], 'XAUUSD', '一直在看的');
  await s.advance(5 * MIN);
  let charged = 0;
  const admit = () => { charged++; return () => { charged--; }; };
  for (let i = 0; i < 30; i++) {
    await s.advance(37_000);
    const page = s.connect(['XAUUSD'], 'XAUUSD', `新来的${i}`, admit);
    const { bars, at } = await s.scheduler.kline('XAUUSD', admit);
    assert.ok(bars.length && Date.now() - at < 80_000);
    page.close();
  }
  assert.equal(charged, 0);
  s.connect(['XAGUSD'], 'XAGUSD', '看白银的', admit);
  await s.flush();
  await s.advance(40_000);
  await s.scheduler.kline('HSI', admit);
  assert.equal(charged, 2, '白银和恒指之前没人看着');
});

test('额度写不进磁盘：日志里说一次就够，不会每隔几秒重复', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(path.join(dir, '是个文件'), '');
  const s = await sim(t, { stateFile: path.join(dir, '是个文件', 'quota.json') });
  await s.advance(HOUR, 5_000);
  assert.equal(s.logs.filter((line) => line.includes('额度状态写入失败')).length, 1);
});

test('访客把临时额度用光之后，只有手动查询被拒，常规刷新照旧', async (t) => {
  const s = await sim(t, { limit: 100, demandRatio: 0.2 });
  for (let i = 0; i < 18; i++) await s.service.getKline('XAUUSD', { time: 1_700_000_000 + i * 60 }, { onDemand: true });
  await assert.rejects(s.service.getKline('XAUUSD', { time: 1 }, { onDemand: true }), /手动查询/);
  const mark = s.count('get_kline');
  await s.advance(HOUR);
  assert.ok(s.count('get_kline') > mark, '常规轮询应该继续');
});

test('K 线额度用完时，正在看的品种改由报价通道重点照看，覆盖度也不再假装有两条通道', async (t) => {
  let spent = false;
  const s = await sim(t, {
    start: beijing(10),
    reply: (tool) => { if (spent && tool === 'get_kline') throw new McpRateLimitError(tool, '今日该工具调用次数已达上限'); },
  });
  await s.advance(2 * MIN);
  const both = s.scheduler.coverage().cycleMs;
  s.connect(['XAUUSD'], 'XAUUSD');
  spent = true;
  await s.advance(2 * MIN);
  assert.ok(s.scheduler.coverage().cycleMs > both * 1.8);

  const from = Date.now();
  await s.advance(50 * MIN);
  assert.ok(s.count('get_kline', from + 1) <= 4, `五十分钟里又问了 ${s.count('get_kline', from + 1)} 次`);
  assert.ok(s.calls.filter((c) => c.code === 'XAUUSD' && c.at > from).length >= 8, '50 分钟里至少该刷新 8 次');
});

test('分钟线推动报价：涨跌按今开重算，小数位不丢，坏掉的最高最低不会变成 NaN', async (t) => {
  const s = await sim(t, {
    reply: (tool, args) => {
      if (tool === 'get_quote') {
        return { code: args.code, name: '欧元', time: '2026-12-25 00:00:00', open: '1.1400', close: '1.14', high: '', low: '1.1390', volume: 7 };
      }
      if (tool === 'get_kline') return { klines: [bar(Math.floor(Date.now() / 1000), '1.1457', { high: '1.1460', low: '1.1450' })] };
      return undefined;
    },
  });
  await s.advance(MIN);
  s.connect(['EURUSD'], 'EURUSD');
  await s.flush();
  const { quote } = s.scheduler.quotes.get('EURUSD');
  assert.equal(quote.close, '1.1457');
  assert.equal(quote.ups_price, '0.0057');
  assert.equal(quote.ups_percent, '0.50');
  assert.equal(quote.high, '1.1460');
  assert.equal(quote.low, '1.1390');
  assert.equal(quote.volume, 7);
});

test('休市时的旧分钟线不能把价格往回拉', async (t) => {
  const s = await sim(t, {
    reply: (tool) => (tool === 'get_kline' ? { klines: [bar(Math.floor((Date.now() - 3 * HOUR) / 1000), '55.00')] } : undefined),
  });
  await s.advance(30 * MIN);
  const snaps = [...s.scheduler.quotes.values()];
  assert.equal(snaps.length, UNIVERSE.length);
  assert.ok(snaps.every((q) => q.quote.close === '101.00'));
});

test('链接为空的快讯各算各的；重复的只推一次；迟到的旧闻排在后面', async (t) => {
  const pages = [
    [{ content: '甲', time: '2026-12-25 00:03:00', url: '' }, { content: '乙', time: '2026-12-25 00:02:00', url: '' }],
    [{ content: '丙', time: '2026-12-25 00:04:00', url: '' }, { content: '迟到的', time: '2026-12-25 00:01:00', url: '' }, { content: '甲', time: '2026-12-25 00:03:00', url: '' }],
  ];
  let n = 0;
  const s = await sim(t, { reply: (tool) => (tool === 'list_flash' ? { items: pages[Math.min(n++, 1)] } : undefined) });
  const page = s.connect();
  await s.advance(3 * MIN);
  assert.deepEqual(s.scheduler.flashes.map((f) => f.content), ['丙', '甲', '乙', '迟到的']);
  assert.deepEqual(page.of('flash').map((e) => e.items.map((i) => i.content)), [['甲', '乙'], ['丙', '迟到的']]);
});

test('品种列表没拿到会一直重试；拿到后只认列表里的代码', async (t) => {
  let ready = false;
  const s = await sim(t, { reply: (tool) => { if (tool === 'codes' && !ready) throw offline(); } });
  await s.advance(MIN);
  assert.deepEqual(s.scheduler.codes, []);
  ready = true;
  await s.advance(2 * MIN);
  assert.equal(s.scheduler.codes.length, UNIVERSE.length);

  s.connect(['XAUUSD', 'MADEUP1', 'MADEUP2'], 'MADEUP1');
  await s.advance(10 * MIN);
  assert.equal(s.calls.filter((c) => c.code?.startsWith('MADEUP')).length, 0, '编造的代码不该花掉一次调用');
});

test('额度快照只在用量变化时推，没变化也至少一分钟一次', async (t) => {
  const s = await sim(t);
  await s.advance(5 * MIN);
  const page = s.connect();
  await s.advance(10 * MIN);
  const sent = page.of('quota');
  // 四条通道每 64 秒各一次，合并在 5 秒一跳的检查里
  assert.ok(sent.length >= 10 && sent.length <= 50, `10 分钟推了 ${sent.length} 次`);
  assert.equal(sent.at(-1).coverage.codes, UNIVERSE.length);
  assert.equal(sent.at(-1).quota.tools.find((x) => x.tool === 'get_quote').used, s.count('get_quote'));
});

test('没人看就停的模式：离开期间零调用；隔很久回来，几分钟内把旧价全部换新', async (t) => {
  config.quota.pollWhenIdle = false;
  t.after(() => { config.quota.pollWhenIdle = true; });
  const s = await sim(t, { start: beijing(8) });
  await s.advance(10 * MIN);
  assert.equal(s.calls.filter((c) => c.tool !== 'codes').length, 0, '一直没人就一直不花额度');

  const first = s.connect();
  await s.advance(5 * MIN);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length);
  first.close();
  await s.advance(10_000);
  const left = s.calls.length;
  await s.advance(3 * HOUR);
  assert.ok(s.calls.length - left <= 1, '离开之后不再轮询');

  const back = Date.now();
  s.connect();
  await s.advance(2 * MIN);
  const stale = [...s.scheduler.quotes.values()].filter((q) => q.seededAt < back);
  assert.equal(stale.length, 0, `还有 ${stale.length} 个品种是三小时前的价`);
});

test('系统时钟被往回拨三小时：行情和图表照常轮流刷新，不会停到时钟追上来', async (t) => {
  const s = await sim(t, { start: beijing(10) });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(40 * MIN, 2_000);
  s.turnBack(3 * HOUR);
  const before = s.calls.length;
  await s.advance(50 * MIN, 2_000);
  const later = s.calls.slice(before);
  const quoted = later.filter((c) => c.tool === 'get_quote');
  assert.equal(new Set(quoted.map((c) => c.code)).size, UNIVERSE.length, '每个品种都重新取过');
  assert.ok(quoted.length <= 45, `50 分钟取了 ${quoted.length} 次报价`);
  assert.ok(later.filter((c) => c.tool === 'get_kline' && c.code === 'XAUUSD').length >= 35, '正在看的图表照常补');
});

test('没人看就停的模式：刚回来补完，时钟就被往回拨，不会当成一直没补完、连着猛刷', async (t) => {
  config.quota.pollWhenIdle = false;
  t.after(() => { config.quota.pollWhenIdle = true; });
  const s = await sim(t, { start: beijing(8) });
  s.connect().close();
  await s.advance(3 * HOUR);
  s.connect();
  await s.advance(5 * MIN);
  s.turnBack(30 * MIN);
  const before = s.count('get_quote');
  await s.advance(10 * MIN);
  assert.ok(s.count('get_quote') - before <= 15, `10 分钟取了 ${s.count('get_quote') - before} 次`);
});

test('刚启动时先补有人在看的品种，不用等前面三十个都取完', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  const mine = ['USDCAD', 'JKSE', 'NGAS'];
  const page = s.connect(mine);
  await s.advance(4_000, 200);
  assert.deepEqual(new Set(page.of('quote').map((e) => e.quote.code)), new Set(mine));
});

test('不断线切换图表：K 线通道跟着改盯新的品种，不再盯旧的', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(10 * MIN);
  const charts = (code, since) => s.calls.filter((c) => c.tool === 'get_kline' && c.code === code && c.at > since).length;
  assert.ok(charts('XAUUSD', 0) >= 4);
  s.bus.update(page.id, ['XAUUSD', 'NGAS'], 'NGAS');
  const mark = Date.now();
  await s.advance(10 * MIN);
  assert.ok(charts('NGAS', mark) >= 4, `新图表只取了 ${charts('NGAS', mark)} 次`);
  assert.ok(charts('XAUUSD', mark) <= 1);
});

test('没人看就停的模式：短时间内反复进出，不会每次都重取一整轮', async (t) => {
  config.quota.pollWhenIdle = false;
  t.after(() => { config.quota.pollWhenIdle = true; });
  const s = await sim(t, { start: beijing(8) });
  s.connect().close();
  const page = s.connect();
  await s.advance(5 * MIN);
  page.close();
  const before = s.count('get_quote');
  for (let i = 0; i < 20; i++) {
    const visit = s.connect();
    await s.advance(20_000);
    visit.close();
    await s.advance(40_000);
  }
  assert.ok(s.count('get_quote') - before <= 25, `20 分钟里进出 20 次，多花了 ${s.count('get_quote') - before} 次`);
});

test('翻更早的快讯先从缓冲区里找；上游断过一段时间，断档之前的内容不能冒充连续', async (t) => {
  let page = [];
  const item = (minute) => ({ id: `m${minute}`, title: `第${minute}分钟`, content: `第${minute}分钟`, time: new Date(beijing(9, minute)).toISOString(), url: '' });
  const range = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => item(from - i));
  const s = await sim(t, { start: beijing(10), reply: (tool) => (['list_flash', 'list_news'].includes(tool) ? { items: page, next_cursor: 'x', has_more: true } : undefined) });
  const ids = (result) => result?.items.map((i) => i.id) ?? null;
  const viewer = s.connect();
  /** 每次推送带了哪些、有没有注明断档。 */
  const pushed = (type) => viewer.of(type).map((e) => [e.items[0].id, e.items.length, e.gap ?? false]);

  page = range(20, 1);
  await s.advance(2 * MIN);
  assert.equal(s.scheduler.flashes.length, 20);
  assert.deepEqual(ids(s.scheduler.olderFlash(beijing(9, 5))), ['m5', 'm4', 'm3', 'm2', 'm1']);
  assert.equal(s.scheduler.olderFlash(beijing(9, 1)), null, '翻到头就交给上游');
  assert.equal(s.scheduler.olderFlash(NaN), null, '上游自己发的游标不由本地处理');

  page = range(25, 6); // 正常衔接
  await s.advance(2 * MIN);
  assert.equal(ids(s.scheduler.olderFlash(beijing(9, 25))).length, 25);

  page = range(59, 40); // 26 到 39 分钟的漏掉了
  await s.advance(2 * MIN);
  assert.equal(s.scheduler.flashes.length, 45);
  assert.deepEqual(ids(s.scheduler.olderFlash(beijing(9, 42))), ['m42', 'm41', 'm40'], '只给到断档为止');
  assert.equal(s.scheduler.olderFlash(beijing(9, 40)), null);

  // 新打开的页面：首屏也只给到断档为止；早就开着的页面：推送里注明接不上
  for (const latest of [s.scheduler.latestFlash(40), s.scheduler.latestNews(40)]) {
    assert.deepEqual([latest.length, latest[0].id, latest.at(-1).id], [20, 'm59', 'm40']);
  }
  assert.equal(s.scheduler.latestFlash(5).length, 5);
  await s.advance(3 * MIN); // 资讯比快讯轮得慢，等它也推过来
  for (const type of ['flash', 'news']) {
    assert.deepEqual(pushed(type), [['m20', 20, true], ['m25', 5, false], ['m59', 20, true]], type);
  }
});

test('停止之后不再有任何调用', async (t) => {
  const s = await sim(t);
  await s.advance(MIN);
  s.scheduler.stop();
  const total = s.calls.length;
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(HOUR, 10_000);
  assert.equal(s.calls.length, total);
});

test('上游更正了一条快讯：换掉原来的文字并推给页面，不会一条变两条，也不算断档', async (t) => {
  const flash = (n, content) => ({ content, time: `2026-12-25 09:0${n}:00`, url: `https://flash.example/${n}` });
  let items = [flash(2, '美联储降息50基点'), flash(1, '甲')];
  const s = await sim(t, { start: beijing(9, 5), reply: (tool) => (tool === 'list_flash' ? { items, next_cursor: null, has_more: false } : undefined) });
  const page = s.connect();
  await s.advance(MIN);
  items = [flash(2, '美联储降息25基点'), flash(1, '甲')];
  await s.advance(3 * MIN);
  assert.deepEqual(s.scheduler.latestFlash(10).map((f) => f.content), ['美联储降息25基点', '甲']);
  const pushed = page.of('flash').slice(1);
  assert.deepEqual(pushed.map((e) => [e.items.map((f) => f.content), e.gap]), [[['美联储降息25基点'], undefined]], '只推一次');
});

test('上游偶尔回一份空的分钟线：图上已有的不清空，也不占着通道，别人的图照常刷新', async (t) => {
  let empty = false;
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, args) => (empty && tool === 'get_kline' && args.code === 'XAUUSD' ? { code: 'XAUUSD', name: '黄金', klines: [] } : undefined),
  });
  const page = s.connect(['XAUUSD'], 'XAUUSD', '同一个人');
  s.connect(['USOIL'], 'USOIL', '同一个人');
  await s.advance(5 * MIN);
  empty = true;
  const mark = Date.now();
  await s.advance(20 * MIN);
  assert.ok(page.of('kline').every((e) => e.bars.length > 0));
  assert.ok((await s.scheduler.kline('XAUUSD')).bars.length > 0);
  const oil = s.calls.filter((c) => c.tool === 'get_kline' && c.code === 'USOIL' && c.at >= mark).length;
  assert.ok(oil >= 7, `另一张图二十分钟只刷新了 ${oil} 次`);
});

test('上游偶尔回一份空的日历：当天的还留着；换了一天还是空的，才算真的没有', async (t) => {
  let empty = false;
  const events = [{ title: '美国GDP', pub_time: '2026-12-25 21:30' }];
  const s = await sim(t, { start: beijing(22), reply: (tool) => (tool === 'list_calendar' ? (empty ? [] : events) : undefined) });
  const page = s.connect();
  await s.advance(MIN);
  empty = true;
  await s.advance(HOUR);
  assert.ok(s.scheduler.calendar.length > 0 && page.of('calendar').at(-1).events.length > 0);
  await s.advance(90 * MIN);
  assert.deepEqual([s.scheduler.calendar.length, page.of('calendar').at(-1).events.length], [0, 0]);
});

test('上游连着通知“品种列表变了”：一分钟最多读一次，最后一次变动也不会漏', async (t) => {
  let reads = 0;
  let extra = [];
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool) => {
      if (tool !== 'codes') return undefined;
      reads++;
      return [...UNIVERSE.map(({ code }) => ({ code, name: code })), ...extra];
    },
  });
  await s.advance(5_000);
  s.scheduler.refreshCodes();
  await s.advance(1_000);
  assert.equal(reads, 2, '刚启动就来的变动马上读');
  for (let i = 0; i < 300; i++) {
    s.scheduler.refreshCodes();
    await s.advance(200, 200);
  }
  extra = [{ code: 'NEW', name: '新品种' }];
  s.scheduler.refreshCodes();
  await s.advance(MIN + 1_000);
  assert.ok(reads <= 5, `两分钟读了 ${reads} 次`);
  assert.ok(s.scheduler.codes.some((c) => c.code === 'NEW'));
});

test('核心档位下单独查圈外的品种：一分钟内复用，再久就现取，不拿旧报价充数', async (t) => {
  const s = await sim(t);
  s.scheduler.scope = 'core';
  await s.advance(MIN);
  s.scheduler.quotes.delete('KS11');
  const asked = () => s.calls.filter((c) => c.tool === 'get_quote' && c.code === 'KS11').length;
  const before = asked();
  const first = await s.scheduler.quote('KS11');
  await s.advance(50_000);
  assert.equal(await s.scheduler.quote('KS11'), first);
  await s.advance(20_000);
  assert.notEqual(await s.scheduler.quote('KS11'), first);
  assert.equal(asked() - before, 2);
});

test('临时切到核心：换图时断开重连不受影响；本人走开一分钟，或只剩别人在看，就恢复全部', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  await s.advance(5 * MIN);
  const { scheduler } = s;
  let page = s.connect(['XAUUSD'], 'XAUUSD', '甲');
  assert.equal(scheduler.setScope('core', '甲'), null);
  await s.advance(10 * MIN);
  page.close();
  await s.advance(20_000);
  page = s.connect(['XAUUSD'], 'XAGUSD', '甲');
  await s.advance(10 * MIN);
  assert.equal(scheduler.coverage().scope, 'core');

  page.close();
  await s.advance(70_000);
  assert.equal(scheduler.coverage().scope, 'full');

  page = s.connect(['XAUUSD'], null, '甲');
  scheduler.setScope('core', '甲');
  page.close();
  s.connect(['XAUUSD'], null, '乙');
  assert.equal(scheduler.scope, 'full');
});

test('没人看就停的模式：停了之后单独查一个品种也要现取，手上的可能是几小时前的', async (t) => {
  config.quota.pollWhenIdle = false;
  t.after(() => { config.quota.pollWhenIdle = true; });
  const s = await sim(t);
  const page = s.connect();
  await s.advance(5 * MIN);
  page.close();
  await s.advance(6 * HOUR);
  const { at } = await s.scheduler.quote('XAUUSD');
  assert.equal(Date.now() - at, 0);
});

test('上游刚说过没有这个品种：反复再问也只花一次额度', async (t) => {
  const s = await sim(t, { reply: (tool, { code }) => { if (code === 'NOPE') throw new McpToolError(tool, '品种不存在'); } });
  let charged = 0;
  for (let i = 0; i < 50; i++) await assert.rejects(s.scheduler.quote('NOPE', () => { charged++; return () => undefined; }), /品种不存在/);
  assert.deepEqual([s.calls.filter((c) => c.code === 'NOPE').length, charged], [1, 1]);
});

test('品种列表偶尔回一份空的：手上的留着，几分钟后再读一次', async (t) => {
  let empty = false;
  const s = await sim(t, { reply: (tool) => (tool === 'codes' && empty ? [] : undefined) });
  await s.advance(2 * MIN);
  empty = true;
  s.scheduler.refreshCodes();
  await s.advance(1_000);
  assert.equal(s.scheduler.codes.length, UNIVERSE.length);
  assert.equal(s.scheduler.known('随手编的'), false);
  const read = s.count('codes');
  await s.advance(5 * MIN);
  assert.equal(s.count('codes') - read, 1);
});

test('正在看的品种偏偏分钟线取不到：完整报价多照看它，不会等上一整圈', async (t) => {
  const s = await sim(t, { reply: (tool, { code }) => { if (tool === 'get_kline' && code === 'KS11') throw new McpToolError(tool, '处理出错'); } });
  await s.advance(10 * MIN);
  s.connect(['KS11'], 'KS11');
  await s.advance(20 * MIN);
  let oldest = 0;
  for (let i = 0; i < 180; i++) {
    await s.advance(MIN, 5_000);
    oldest = Math.max(oldest, Date.now() - s.scheduler.quotes.get('KS11').at);
  }
  assert.ok(oldest <= 20 * MIN, `最久 ${(oldest / MIN).toFixed(1)} 分钟没更新`);
});

test('一群人同时点开同一张还没取过的图：只算一次调用，也只记在第一个人头上，其余的照样拿到', async (t) => {
  const s = await sim(t, { latency: 500 });
  await s.advance(5_000);
  s.scheduler.klines.clear();
  let charged = 0;
  const all = Promise.all(Array.from({ length: 30 }, () => s.scheduler.kline('US30', () => { if (++charged > 1) throw new Error('被拦了'); return () => undefined; })));
  await s.advance(2_000, 100);
  assert.equal((await all).filter((snap) => snap.bars.length).length, 30);
  assert.equal(charged, 1);
});

test('手动查过的分钟线只留最近的六十份，先忘掉最久没人看的', async (t) => {
  const s = await sim(t);
  for (let i = 0; i < 70; i++) await s.scheduler.kline(`T${i}`);
  await s.advance(31_000);
  await s.scheduler.kline('T10');
  assert.equal(s.scheduler.klines.size, 60);
  for (const [code, kept] of [['T9', false], ['T10', true], ['T69', true]]) assert.equal(s.scheduler.klines.has(code), kept, code);
});

test('插队补一份完整报价，正常的轮次往后让一个间隔；一直有要补的，也挤不掉正常的轮次', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  await s.advance(20 * MIN);
  const regular = s.calls.findLast((c) => c.tool === 'get_quote').at;
  const since = (at) => s.calls.filter((c) => c.tool === 'get_quote' && c.at > at).map((c) => c.code);
  const reopen = (code) => { s.scheduler.reseedAt.set(code, Date.now()); s.scheduler.kick('quote'); };
  await s.advance(regular + 40_000 - Date.now(), 1_000);
  reopen('HSI');
  await s.advance(60_000, 1_000);
  assert.deepEqual(since(regular), ['HSI']);
  await s.advance(10_000, 1_000);
  assert.equal(since(regular).length, 2);

  const busy = ['HSI', 'N225', 'GDAXI'];
  const from = Date.now();
  for (let i = 0; i < 90; i++) {
    reopen(busy[i % 3]);
    await s.advance(20_000, 1_000);
  }
  const others = since(from).filter((c) => !busy.includes(c)).length;
  assert.ok(others >= 6, `半小时里正常只轮到 ${others} 次`);
});
