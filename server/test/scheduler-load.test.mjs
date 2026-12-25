import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { config } from '../dist/config.js';
import { VisitorLimiter } from '../dist/core/limiter.js';
import { CORE_CODES, UNIVERSE, weightOf } from '../dist/core/universe.js';
import { McpAuthError, McpProtocolError, McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import { guardWith } from '../dist/routes/http.js';
import { bar, beijing, offline, simulate } from '../test-support/sim.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** 起一个模拟环境，测试结束自动停掉时钟。 */
const sim = async (t, options) => {
  const s = await simulate(options);
  t.after(() => s.stop());
  return s;
};
const gaps = (calls) => calls.slice(1).map((c, i) => c.at - calls[i].at);
/** 往前走，直到条件成立，返回花了多少分钟；超过 max 分钟还不成立就返回 Infinity。 */
const minutesUntil = async (s, check, max, step = 5_000) => {
  const from = Date.now();
  while (!check()) {
    if (Date.now() - from >= max * MIN) return Infinity;
    await s.advance(step, step);
  }
  return (Date.now() - from) / MIN;
};
/** 从 since 到现在，这个工具两次调用之间最长隔了多久。 */
const longestGap = (s, tool, since) => {
  const at = [since, ...s.calls.filter((c) => c.tool === tool && c.at >= since).map((c) => c.at), Date.now()];
  return Math.max(...at.slice(1).map((v, i) => v - at[i]));
};

const CHARTED = ['XAUUSD', 'USOIL', 'SPX', 'BVSP', 'HSI'];
for (const [name, setup, scope] of [
  ['没人看图表', () => {}, 'full'],
  ['一个人在看图表', (s) => s.connect(['XAUUSD'], 'XAUUSD'), 'full'],
  ['五个人在看不同的图表', (s) => CHARTED.forEach((c) => s.connect([c], c)), 'full'],
  ['核心档位', () => {}, 'core'],
]) {
  test(`界面显示的刷新周期和实际测出来的一致：${name}`, async (t) => {
    const s = await sim(t);
    s.scheduler.scope = scope;
    await s.advance(5 * MIN);
    setup(s);
    const claimed = s.scheduler.coverage();

    const updates = new Map();
    const publish = s.scheduler.quotes.set.bind(s.scheduler.quotes);
    s.scheduler.quotes.set = (code, snap) => {
      updates.set(code, [...(updates.get(code) ?? []), snap.at]);
      return publish(code, snap);
    };
    await s.advance(8 * HOUR, 2_000);

    const period = (code) => {
      const at = updates.get(code);
      return (at.at(-1) - at[0]) / (at.length - 1);
    };
    const mean = (codes) => codes.reduce((sum, c) => sum + period(c), 0) / codes.length;
    const near = (actual, promised, what) => assert.ok(
      Math.abs(actual / promised - 1) < 0.15,
      `${what}：界面说 ${(promised / MIN).toFixed(1)} 分钟，实测 ${(actual / MIN).toFixed(1)} 分钟`,
    );
    const seen = [...updates.keys()].filter((c) => !CHARTED.includes(c));
    near(mean(seen.filter((c) => weightOf(c) === 3)), claimed.coreCycleMs, '核心品种');
    if (scope === 'full') near(mean(seen.filter((c) => weightOf(c) === 1)), claimed.cycleMs, '长尾品种');
  });
}

test('今开定期更新：无论有没有人盯着看，每个品种都不会太久没取完整报价', async (t) => {
  const s = await sim(t);
  await s.advance(MIN);
  s.connect(['XAUUSD'], 'XAUUSD'); // 有人整天开着黄金的图表
  await s.advance(12 * HOUR, 2_000);
  for (const { code } of UNIVERSE) {
    const longest = Math.max(...gaps(s.calls.filter((c) => c.tool === 'get_quote' && c.code === code)));
    assert.ok(longest <= 90 * MIN, `${code} 有 ${Math.round(longest / MIN)} 分钟没更新今开`);
  }
});

test('刚启动、或长时间没人看之后回来：品种不会挤在一起排队，头两小时就按正常周期轮流刷新', async (t) => {
  for (const [scope, tail, core] of [['full', 45, 16], ['core', 9, 7]]) {
    const s = await simulate({ start: beijing(10) });
    s.scheduler.scope = scope;
    const worst = { tail: 0, core: 0 };
    for (let minute = 0; minute < 120; minute++) {
      await s.advance(MIN, 5_000);
      for (const [code, { at }] of s.scheduler.quotes) {
        if (scope === 'core' && !CORE_CODES.includes(code)) continue;
        const kind = weightOf(code) === 3 ? 'core' : 'tail';
        worst[kind] = Math.max(worst[kind], (Date.now() - at) / MIN);
      }
    }
    s.stop();
    assert.ok(worst.tail <= tail, `${scope}：长尾最久 ${worst.tail.toFixed(0)} 分钟`);
    assert.ok(worst.core <= core, `${scope}：核心最久 ${worst.core.toFixed(0)} 分钟`);
  }
});

test('断网期间有人反复刷新页面：恢复后图表几分钟内就更新，不会因为断网被罚停', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down) throw offline(); } });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(5 * MIN);
  down = true;
  for (let i = 0; i < 10; i++) {
    await s.scheduler.kline('XAUUSD').catch(() => undefined);
    await s.advance(18_000);
  }
  down = false;
  const back = Date.now();
  const took = await minutesUntil(s, () => s.scheduler.klines.get('XAUUSD').at > back, 60);
  assert.ok(took <= 3, `恢复后 ${took.toFixed(1)} 分钟才更新`);
});

test('断网三个多小时，没人刷新页面：恢复后图表和总览都很快续上', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down) throw offline(); } });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(5 * MIN);
  down = true;
  await s.advance(195 * MIN, 5_000);
  down = false;
  const back = Date.now();
  const took = await minutesUntil(s, () => s.scheduler.klines.get('XAUUSD').at > back, 60);
  assert.ok(took <= 6, `恢复后 ${took.toFixed(1)} 分钟才更新`); // 最长的一次退避是 5 分钟
  await s.advance(40 * MIN);
  assert.deepEqual([...s.scheduler.quotes].filter(([, q]) => q.at < back).map(([code]) => code), []);
});

test('上游维护、访客还在不停刷新：恢复后图表不用再等它自己的停歇时间', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: (tool) => { if (down && tool.startsWith('get_')) throw new McpToolError(tool, '系统维护'); } });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(5 * MIN);
  down = true;
  for (let i = 0; i < 40; i++) {
    await s.scheduler.kline('XAUUSD').catch(() => undefined);
    await s.advance(3 * MIN, 5_000);
  }
  down = false;
  const back = Date.now();
  const took = await minutesUntil(s, () => s.scheduler.klines.get('XAUUSD').at > back, 60);
  assert.ok(took <= 7, `恢复后 ${took.toFixed(1)} 分钟才更新`); // 退避 5 分钟，再加正常的一轮
});

test('访客订阅一批上游拒绝报价的品种：别人的刷新照旧，坏品种最多占两成调用', async (t) => {
  const bad = Array.from({ length: 12 }, (_, i) => `BAD${i}`);
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, args) => {
      if (tool === 'codes') return [...UNIVERSE.map(({ code }) => ({ code, name: code })), ...bad.map((code) => ({ code, name: code }))];
      if (bad.includes(args.code)) throw new McpToolError(tool, '该品种暂无报价');
      return undefined;
    },
  });
  await s.advance(5 * MIN);
  s.connect(['XAUUSD', ...bad], bad[0]);
  await s.advance(5 * MIN);
  const mark = Date.now();
  await s.advance(2 * HOUR);
  const calls = s.calls.filter((c) => c.tool === 'get_quote' && c.at >= mark);
  const wasted = calls.filter((c) => bad.includes(c.code)).length;
  assert.ok(wasted <= calls.length * 0.25, `${calls.length} 次报价里有 ${wasted} 次花在坏品种上`);
  const stale = UNIVERSE.filter(({ code }) => s.scheduler.quotes.get(code).at < mark + HOUR);
  assert.deepEqual(stale.map((i) => i.code), [], '内置品种一小时内都刷新过');
});

test('白天重新部署时账本丢了：按已经过去的时间预记，当晚不断供', async (t) => {
  // 上游那边已经记了 10 小时的用量，只有本地不知道
  const upstream = { get_quote: 562, get_kline: 562 };
  const s = await sim(t, {
    start: beijing(10),
    reply: (tool) => {
      if (!(tool in upstream)) return undefined;
      if (++upstream[tool] > 1500) throw new McpRateLimitError(tool, '今日该工具调用次数已达上限');
      return undefined;
    },
  });
  await s.advance(5 * MIN);
  const mark = Date.now();
  await s.advance(14 * HOUR - 10 * MIN, 2_000);
  assert.ok(longestGap(s, 'get_quote', mark) <= 3 * MIN, `报价最长停了 ${(longestGap(s, 'get_quote', mark) / MIN).toFixed(0)} 分钟`);
  assert.ok(upstream.get_quote <= 1500);
});

test('傍晚集中翻历史：手动查询先被拒，常规刷新只变慢、不断供', async (t) => {
  const s = await sim(t, { start: beijing(17) });
  await s.advance(5 * MIN);
  let served = 0;
  for (let i = 0; i < 400; i++) {
    await s.service.getKline('XAUUSD', { time: 1_700_000_000 + i * 60 }, { onDemand: true }).then(() => served++, () => undefined);
  }
  assert.ok(served >= 80 && served <= 160, `放行了 ${served} 次`);
  const mark = Date.now();
  await s.advance(7 * HOUR - 10 * MIN, 2_000);
  assert.ok(longestGap(s, 'get_kline', mark) <= 3 * MIN, `K 线最长停了 ${(longestGap(s, 'get_kline', mark) / MIN).toFixed(0)} 分钟`);
});

test('额度用完的日历，零点过后几分钟内就续上', async (t) => {
  const s = await sim(t, {
    start: beijing(22, 30),
    reply: (tool) => {
      if (tool !== 'list_calendar') return undefined;
      if (Date.now() < beijing(24)) throw new McpRateLimitError(tool, '今日该工具调用次数已达上限');
      return [{ title: '非农就业', star: 5 }];
    },
  });
  await s.advance(90 * MIN + 10 * MIN, 5_000);
  assert.ok(s.scheduler.calendar.length > 0);
});

test('报价当天用完：越隔越久地探一次，零点前页面一直显示用完，不来回跳；零点一过恢复', async (t) => {
  const s = await sim(t, {
    start: beijing(18),
    reply: (tool) => { if (tool === 'get_quote' && Date.now() >= beijing(19) && Date.now() < beijing(24)) throw new McpRateLimitError(tool, '今日该工具调用次数已达上限'); },
  });
  const page = s.connect(['XAUUSD']);
  const shown = () => page.of('quota').map((e) => e.quota.tools.find((x) => x.tool === 'get_quote'));
  await s.advance(70 * MIN, 5_000);
  const [from, mark] = [shown().length, Date.now()];
  await s.advance(4 * HOUR + 40 * MIN, 5_000);
  assert.ok(shown().length - from > 200);
  assert.deepEqual([...new Set(shown().slice(from).map((x) => x.remaining))], [0]);
  assert.ok(s.count('get_quote', mark) >= 4 && s.count('get_quote', mark) <= 6, `探了 ${s.count('get_quote', mark)} 次`);
  await s.advance(20 * MIN, 5_000);
  assert.ok(shown().at(-1).remaining > 1400);
});

test('最高最低把报价之后的每根分钟线都算进去，和同屏的图表一致', async (t) => {
  const quoted = beijing(9);
  const bars = [bar(quoted / 1000 + 60, 101), { ...bar(quoted / 1000 + 120, 102), high: '109', low: '95' }, bar(quoted / 1000 + 180, 103)];
  const s = await sim(t, {
    start: quoted + 4 * MIN,
    reply: (tool, { code }) => {
      if (tool === 'get_quote') return { code, name: code, time: new Date(quoted).toISOString(), open: '100', close: '100', high: '104', low: '99', volume: 1, ups_price: '0', ups_percent: '0' };
      if (tool === 'get_kline') return { code, name: code, klines: bars };
      return undefined;
    },
  });
  await s.advance(MIN);
  await s.scheduler.kline('XAUUSD');
  const { quote } = s.scheduler.quotes.get('XAUUSD');
  assert.deepEqual([quote.close, quote.high, quote.low], ['103', '109', '95']);
});

/** 一个收盘再开盘的市场：昨天开 100 收 103，停盘一小时后今天平开在 103。 */
const newDay = (closeAt, openAt, tools = {}) => (tool, { code } = {}) => {
  if (tools[tool]) throw tools[tool]();
  const now = Date.now();
  const today = now >= openAt;
  const last = today ? now : Math.min(now, closeAt);
  if (tool === 'get_quote') {
    return { code, name: code, time: new Date(last).toISOString(), open: today ? '103.00' : '100.00', close: '103.00', high: '103.00', low: '100.00', volume: 1, ups_price: today ? '0.00' : '3.00', ups_percent: today ? '0.00' : '3.00' };
  }
  if (tool !== 'get_kline') return undefined;
  const minutes = Array.from({ length: 100 }, (_, i) => Math.floor(last / MIN) * MIN - i * MIN);
  return { code, name: code, klines: minutes.filter((m) => m < closeAt || m >= openAt).map((m) => ({ ...bar(m / 1000, '103.00'), open: '103.00', high: '103.00', low: '103.00' })) };
};

test('新交易日开盘：几分钟内就换成今天的今开，中间宁可留空也不报昨天的涨跌', async (t) => {
  const s = await sim(t, { start: beijing(4), reply: newDay(beijing(5), beijing(6)) });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(2 * HOUR, 5_000);
  const opened = Date.now();
  await s.advance(5 * MIN);
  const seen = page.of('quote').filter((e) => e.at >= opened + 2 * MIN).map((e) => e.quote.ups_percent);
  assert.ok(seen.length > 0);
  assert.deepEqual([...new Set(seen)], ['0.00']);
  assert.ok(s.calls.filter((c) => c.tool === 'get_quote' && c.code === 'XAUUSD' && c.at >= opened).length <= 2, '一次开盘只补一次');
});

test('新交易日开盘时报价通道正好取不到：涨跌留空，不拿昨天的今开硬算', async (t) => {
  const broken = {};
  const s = await sim(t, { start: beijing(4), reply: newDay(beijing(5), beijing(6), broken) });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(HOUR + 30 * MIN, 5_000);
  broken.get_quote = offline;
  await s.advance(HOUR, 5_000);
  const { quote } = s.scheduler.quotes.get('XAUUSD');
  assert.deepEqual([quote.close, quote.ups_price, quote.ups_percent], ['103.00', '', '']);
});

test('开盘头几分钟上游的完整报价还停在昨天：涨跌留空，隔几分钟再要一次，不反复去催', async (t) => {
  const openAt = beijing(6);
  const caughtUp = newDay(beijing(5), openAt);
  const s = await sim(t, {
    start: beijing(4),
    reply: (tool, args) => (tool === 'get_quote' && Date.now() < openAt + 6 * MIN
      ? { ...caughtUp(tool, args), time: new Date(Math.min(Date.now(), beijing(5))).toISOString(), open: '100.00', high: '103.00', low: '100.00', ups_price: '3.00', ups_percent: '3.00' }
      : caughtUp(tool, args)),
  });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(2 * HOUR + 20 * MIN, 5_000);
  const shown = page.of('quote').filter((e) => e.at >= openAt + 2 * MIN).map((e) => e.quote.ups_percent);
  assert.deepEqual([...new Set(shown)], ['', '0.00']);
  const asked = s.calls.filter((c) => c.tool === 'get_quote' && c.code === 'XAUUSD' && c.at >= openAt && c.at < openAt + 12 * MIN);
  assert.ok(asked.length >= 2 && asked.length <= 5, `实际 ${asked.length} 次`);
});

const FX = UNIVERSE.filter((i) => i.asset === 'fx').map((i) => i.code);
/** 外汇：今开由 open(code) 决定，现价一直是 101，分钟线全天不断。 */
const fxQuotes = (open) => (tool, { code } = {}) => {
  if (tool !== 'get_quote' || !FX.includes(code)) return undefined;
  const diff = 101 - open(code);
  return { code, name: code, time: new Date().toISOString(), open: open(code).toFixed(2), close: '101.00', high: '102.00', low: '99.00', volume: 1, ups_price: diff.toFixed(2), ups_percent: ((diff / open(code)) * 100).toFixed(2) };
};

test('外汇换日不停盘：一个品种的今开变了，别的外汇几分钟内也都换成新的', async (t) => {
  const s = await sim(t, { start: beijing(3), reply: fxQuotes(() => (Date.now() >= beijing(5) ? 100.5 : 100)) });
  await s.advance(2 * HOUR, 5_000);
  const before = s.count('get_quote');
  const took = await minutesUntil(s, () => FX.every((c) => s.scheduler.quotes.get(c).quote.open === '100.50'), 60);
  assert.ok(took <= 6, `换日后 ${took.toFixed(1)} 分钟才全部换新`);
  assert.ok(s.count('get_quote') - before <= FX.length + 6);
});

test('外汇换日时，有几个上游慢十八分钟、慢四十分钟才给新的今开：隔几分钟再要，越要越疏，不等到下一轮；今开真没变的，一小时后不再追', async (t) => {
  const slow = FX.slice(0, 4);
  const same = FX.at(-1);
  // 起点错开，换日那一刻正好轮到谁就不一样：早发现和晚发现都要能追上
  for (const [late, shift] of [[18, 0], [18, 10], [40, 0], [40, 15]]) {
    const rolled = (code) => code !== same && Date.now() >= beijing(5) + (slow.includes(code) ? late * MIN : 0);
    const s = await sim(t, { start: beijing(3) - shift * MIN, reply: fxQuotes((code) => (rolled(code) ? 100.5 : 100)) });
    await s.advance(beijing(5) - Date.now(), 5_000);
    const took = await minutesUntil(s, () => FX.every((c) => c === same || s.scheduler.quotes.get(c).quote.open === '100.50'), 60);
    assert.ok(took <= late * (4 / 3) + 2, `上游慢 ${late} 分钟，换日后 ${took.toFixed(1)} 分钟才全部换新`);

    await s.advance(beijing(6, 30) - Date.now(), 5_000);
    const asked = (from, to) => s.calls.filter((c) => c.tool === 'get_quote' && c.code === same && c.at >= from && c.at < to).length;
    assert.ok(asked(beijing(5), beijing(6, 30)) <= 12, `换日后一个半小时问了 ${asked(beijing(5), beijing(6, 30))} 次`);
    await s.advance(2 * HOUR, 5_000);
    assert.ok(asked(beijing(6, 30), Infinity) <= 3, `之后两小时又问了 ${asked(beijing(6, 30), Infinity)} 次`);
    s.stop();
  }
});

test('有个外汇品种的今开每次都不一样：整组重取一小时最多一次，不会把额度烧光', async (t) => {
  let n = 0;
  const s = await sim(t, { start: beijing(3), reply: fxQuotes((code) => (code === 'EURUSD' ? 100 + (++n % 2) / 10 : 100)) });
  await s.advance(3 * HOUR, 5_000);
  assert.ok(s.count('get_quote') <= UNIVERSE.length + 3 * 57 + 3 * (FX.length - 1), `用了 ${s.count('get_quote')} 次`);
});

test('完整报价比分钟线慢几分钟时，推给页面的时间不往回跳', async (t) => {
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, { code }) => (tool === 'get_quote'
      ? { code, name: code, time: new Date(Date.now() - 3 * MIN).toISOString(), open: '100', close: '100.5', high: '102', low: '99', volume: 1, ups_price: '0.5', ups_percent: '0.50' }
      : undefined),
  });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(3 * HOUR, 5_000);
  const times = page.of('quote').map((e) => Date.parse(e.quote.time));
  assert.ok(times.length > 20);
  assert.equal(times.filter((v, i) => i && v < times[i - 1]).length, 0);
});

test('总返回空分钟线的品种不会一直霸着 K 线通道，也不冒充刚核对过价格', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: (tool, { code }) => (tool === 'get_kline' && code === 'BVSP' ? { code, klines: [] } : undefined) });
  await s.advance(5 * MIN);
  for (let i = 0; i < 36; i++) {
    await s.advance(10 * MIN, 5_000);
    const snap = s.scheduler.quotes.get('BVSP');
    assert.equal(snap.at, snap.seededAt, '没核对到价格，更新时间还是上一次完整报价的');
  }
  const calls = s.calls.filter((c) => c.tool === 'get_kline');
  assert.ok(calls.filter((c) => c.code === 'BVSP').length <= calls.length * 0.04);
});

for (const [name, fault] of [
  ['协议错误', () => new McpProtocolError({ code: -32603, message: 'internal' })],
  ['500', () => new McpTransportError('http', 'HTTP 500', { status: 500 })],
  ['超时', () => new McpTransportError('timeout', '请求超时')],
  ['读不懂的答复', () => new McpTransportError('malformed', '不是 JSON')],
  ['403', () => new McpAuthError(403)],
  ['429', () => new McpTransportError('http', 'HTTP 429', { status: 429 })],
]) {
  test(`一个品种总让上游报“${name}”，还有人开着它的图表：只有它自己停歇，别的照常`, async (t) => {
    const s = await sim(t, { start: beijing(9), reply: (_tool, { code }) => { if (code === 'USOIL') throw fault(); } });
    s.connect(['USOIL'], 'USOIL');
    s.connect(['XAUUSD'], 'XAUUSD');
    await s.advance(HOUR, 2_000);
    assert.equal(s.scheduler.quotes.size, UNIVERSE.length - 1);
    const gold = s.calls.filter((c) => c.tool === 'get_kline' && c.code === 'XAUUSD').length;
    assert.ok(gold >= 35, `黄金的图表一小时只更新了 ${gold} 次`);
    const bad = s.calls.filter((c) => c.code === 'USOIL').length;
    assert.ok(bad <= 24, `在坏品种上花了 ${bad} 次`);
    assert.equal(s.scheduler.status.upstream.mcp, 'up');
  });
}

test('好几个品种同时总让上游报 500 或超时：一起停歇，别的品种照常有报价', async (t) => {
  const faults = {
    XAGUSD: () => new McpTransportError('http', 'HTTP 500', { status: 500 }),
    XPTUSD: () => new McpTransportError('timeout', '请求超时'),
    USOIL: () => new McpTransportError('http', 'HTTP 502', { status: 502 }),
    AXJO: () => new McpTransportError('malformed', '不是 JSON'),
  };
  const s = await sim(t, { start: beijing(9), reply: (_tool, { code }) => { if (faults[code]) throw faults[code](); } });
  s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(40 * MIN, 2_000);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length - 4);
  const settled = Date.now();
  await s.advance(3 * HOUR, 5_000);
  const later = s.calls.filter((c) => c.at > settled);
  assert.ok(later.filter((c) => faults[c.code]).length <= later.length * 0.15);
  assert.ok(longestGap(s, 'get_quote', settled) <= 3 * MIN && longestGap(s, 'get_kline', settled) <= 3 * MIN);
});

test('上游断断续续超时，好品种不会因此被罚停歇：恢复后一轮就全部更新', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down) throw new McpTransportError('timeout', '请求超时'); } });
  await s.advance(30 * MIN, 5_000);
  down = true;
  await s.advance(HOUR, 5_000);
  down = false;
  const back = Date.now();
  await s.advance(50 * MIN, 5_000);
  const late = [...s.scheduler.quotes].filter(([, q]) => q.at < back).map(([code]) => code);
  assert.deepEqual(late, []);
});

test('列表里相邻的三个品种从开机起就一直被拒：只在开头多试几次，不会反复冲刺把额度烧光', async (t) => {
  const bad = UNIVERSE.slice(10, 13).map((i) => i.code);
  const s = await sim(t, { start: beijing(0), reply: (tool, { code }) => { if (bad.includes(code)) throw new McpToolError(tool, '暂无报价'); } });
  await s.advance(3 * HOUR, 5_000);
  const used = s.count('get_quote');
  assert.ok(used <= 33 + 3 * 56 + 20, `三个小时用了 ${used} 次`);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length - 3);
});

test('一个品种被拒了四十分钟才恢复：停歇时间一过就重新取，不用等别的品种也出问题', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: (tool, { code }) => { if (code === 'NGAS' && Date.now() < beijing(9, 40)) throw new McpToolError(tool, '暂无数据'); } });
  await s.advance(40 * MIN, 5_000);
  assert.equal(s.scheduler.quotes.has('NGAS'), false);
  const took = await minutesUntil(s, () => s.scheduler.quotes.has('NGAS'), 90);
  assert.ok(took <= 40, `恢复后 ${took.toFixed(0)} 分钟才有报价`);
});

test('品种列表晚到：已经打开的页面收得到，正在看的新品种马上有图；没到之前不去轮询不认识的代码', async (t) => {
  let ready = false;
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool) => {
      if (tool !== 'codes') return undefined;
      if (!ready) throw offline();
      return [{ code: 'NEWONE', name: '新品种' }, { code: 'XAUUSD', name: '黄金' }];
    },
  });
  const page = s.connect(['XAUUSD', 'NEWONE', 'MADEUP'], 'NEWONE');
  await s.advance(10 * MIN);
  assert.equal(page.of('codes').length, 0);
  assert.equal(s.calls.filter((c) => ['NEWONE', 'MADEUP'].includes(c.code)).length, 0);
  ready = true;
  await s.advance(6 * MIN);
  assert.deepEqual(page.of('codes').map((e) => e.codes.map((c) => c.code)), [['NEWONE', 'XAUUSD']]);
  assert.ok(page.of('kline').some((e) => e.code === 'NEWONE'));
  assert.ok(page.of('quote').some((e) => e.quote.code === 'NEWONE'));
  assert.equal(s.calls.filter((c) => c.code === 'MADEUP').length, 0);
});

test('只有一类数据长期取不到：说清楚是哪一类，其他照常；恢复后提示撤掉', async (t) => {
  let down = true;
  const s = await sim(t, { start: beijing(9), reply: (tool) => { if (down && tool === 'get_kline') throw offline(); } });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(20 * MIN);
  const last = () => page.of('status').at(-1);
  assert.equal(last().mcp, 'up');
  assert.match(last().detail, /^K 线暂时取不到/);
  down = false;
  await s.advance(6 * MIN);
  assert.deepEqual([last().mcp, last().detail], ['up', undefined]);
});

test('两类数据同时长期取不到：一两分钟内说清楚是哪两类，不会来回跳成“一切正常”', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: (tool) => { if (tool === 'get_quote' || tool === 'get_kline') throw new McpTransportError('http', 'HTTP 500', { status: 500 }); } });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(3 * MIN);
  const settled = page.of('status').length;
  await s.advance(3 * HOUR, 5_000);
  assert.deepEqual(page.of('status').slice(settled), [], '之后不再变');
  assert.deepEqual([page.of('status').at(-1).mcp, page.of('status').at(-1).detail], ['up', '完整报价、K 线暂时取不到，其余数据照常更新']);
});

test('每一类都被上游拒绝：直接说断了，不说“其余照常”', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: (tool) => { if (down && tool !== 'codes') throw new McpToolError(tool, '系统维护中'); } });
  const page = s.connect(['XAUUSD']);
  await s.advance(2 * MIN);
  down = true;
  await s.advance(20 * MIN);
  assert.deepEqual([page.of('status').at(-1).mcp, page.of('status').at(-1).detail], ['down', '系统维护中']);
});

test('断了一小时才恢复：有一条通道先通了，其余的马上跟着重试，不再各等各的几分钟', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down) throw offline(); } });
  await s.advance(10 * MIN);
  down = true;
  await s.advance(HOUR, 5_000);
  down = false;
  const back = Date.now();
  await minutesUntil(s, () => s.scheduler.status.upstream.mcp === 'up', 6);
  await s.advance(5_000);
  for (const tool of ['get_quote', 'get_kline', 'list_flash', 'list_news', 'list_calendar']) assert.ok(s.count(tool, back) >= 1, `${tool} 还没重试`);
});

test('上游让某一条通道多等一会儿：别的通道恢复时，它也不提前去试', async (t) => {
  let down = false;
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool) => {
      if (down) throw tool === 'list_news' ? new McpTransportError('http', 'HTTP 503', { status: 503, retryAfterMs: 40 * MIN }) : offline();
    },
  });
  await s.advance(10 * MIN);
  down = true;
  const from = Date.now();
  await s.advance(5 * MIN);
  down = false;
  await s.advance(30 * MIN);
  assert.equal(s.count('list_news', from + 1), 1);
  await s.advance(10 * MIN);
  assert.ok(s.count('list_news', from + 1) >= 2);
});

/** 官方列表里除了内置的，还有几百个别的品种。 */
const EXTRA = Array.from({ length: 300 }, (_, i) => `X${i}`);
const wideList = (tool) => (tool === 'codes' ? [...UNIVERSE.map(({ code }) => code), ...EXTRA].map((code) => ({ code, name: code })) : undefined);
/** 按规定每个访客能连着现取二十次，之后就被拦下。 */
const limited = (left = 20) => () => { if (left-- <= 0) throw new Error('操作太快了'); };
/** 内置品种里，从 since 起最久多少分钟没更新。 */
const stalest = (s, since, tool = 'get_quote') => Math.max(...UNIVERSE.map(({ code }) => {
  const at = [since, ...s.calls.filter((c) => c.code === code && c.at >= since && (!tool || c.tool === tool)).map((c) => c.at), Date.now()];
  return Math.max(...at.slice(1).map((v, i) => v - at[i])) / MIN;
}));

test('一个访客每分钟往自选里换一个没人看过的品种：大家都在看的照常轮流刷新', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  await s.advance(HOUR, 5_000);
  const mark = Date.now();
  const greedy = s.connect(['XAUUSD'], null, '捣乱的', limited());
  for (let i = 0; i < 180; i++) {
    greedy.watch(['XAUUSD', EXTRA[i]]);
    await s.advance(MIN, 5_000);
  }
  const quotes = s.calls.filter((c) => c.tool === 'get_quote' && c.at >= mark);
  const spare = quotes.filter((c) => EXTRA.includes(c.code)).length;
  assert.ok(spare <= quotes.length * 0.45, `${quotes.length} 次报价里有 ${spare} 次花在他换来的品种上`);
  assert.ok(stalest(s, mark, null) <= 60, `内置品种最久 ${stalest(s, mark, null).toFixed(0)} 分钟没更新`);
  assert.ok(stalest(s, mark) <= 110, `今开最久 ${stalest(s, mark).toFixed(0)} 分钟没更新`);
});

test('访客们一共加了一百个内置之外的品种：大家都在看的最多慢一半，页面上写的周期也跟着变', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  await s.advance(5 * MIN);
  const alone = s.scheduler.coverage();
  for (let v = 0; v < 20; v++) s.connect(EXTRA.slice(v * 5, v * 5 + 5), null, `访客${v}`, limited());
  await s.advance(MIN);
  const crowded = s.scheduler.coverage();
  assert.equal(crowded.codes, UNIVERSE.length + 100);
  // 除掉调用间隔本身的变化（一百次现取花掉了额度），一圈的长度正好变成一倍半
  const turns = (c) => c.cycleMs * (1 / c.quoteIntervalMs + 1 / c.klineIntervalMs);
  assert.ok(Math.abs(turns(crowded) / turns(alone) - 1.5) < 0.01, `一圈是原来的 ${(turns(crowded) / turns(alone)).toFixed(2)} 倍`);

  const mark = Date.now();
  await s.advance(6 * HOUR, 5_000);
  const own = s.calls.filter((c) => c.at >= mark && c.code && !EXTRA.includes(c.code)).length;
  const all = s.calls.filter((c) => c.at >= mark && c.code).length;
  assert.ok(Math.abs(own / all - 2 / 3) < 0.03, `内置品种占了 ${((own / all) * 100).toFixed(0)}% 的调用`);
  assert.ok(EXTRA.slice(0, 100).every((c) => s.scheduler.quotes.get(c).at >= mark), '访客加的也都更新过');
});

test('访客新加一个内置之外的品种：马上现取，算在他头上；被限速拦下的，几分钟内也会轮到', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  await s.advance(5 * MIN);
  let charged = 0;
  const page = s.connect(['XAUUSD', 'X1'], null, '甲', () => { charged++; });
  await s.flush();
  assert.equal(page.of('quote').filter((e) => e.quote.code === 'X1').length, 1);
  assert.equal(charged, 1, '内置的黄金不算');
  s.connect(['X1'], null, '乙', () => assert.fail('刚取过的不用再取'));

  const blocked = s.connect(['X2'], null, '丙', limited(0));
  await s.flush();
  assert.equal(blocked.of('quote').length, 0);
  await s.advance(5 * MIN);
  assert.ok(blocked.of('quote').length >= 1);
});

/** 和线上一样的限速：每个地址一天一百三十五次，连着二十次之后每三秒放一次。taken 是真扣掉的次数。 */
const realLimits = () => {
  const limiter = new VisitorLimiter({ perDay: 135 });
  const guard = guardWith(limiter);
  const taken = [];
  return { taken, admit: (ip) => () => { const refund = guard({ ip }); taken.push(Date.now()); return refund; } };
};

test('自选里加了四十个内置之外的品种：限速拦下的等几秒接着取，两三分钟内都有报价；几个人共用一个地址也一样', async (t) => {
  for (const people of [1, 4]) {
    const s = await sim(t, { start: beijing(9), reply: wideList, latency: 300 });
    const { admit, taken } = realLimits();
    await s.advance(5 * MIN);
    const each = 40 / people;
    for (let i = 0; i < people; i++) s.connect(EXTRA.slice(i * each, (i + 1) * each), null, '一个地址', admit('10.0.0.1'));
    await s.advance(2.5 * MIN);
    const waiting = EXTRA.slice(0, 40).filter((c) => !s.scheduler.quotes.has(c));
    assert.deepEqual(waiting, [], `${people} 个人时还有 ${waiting.length} 个没有报价`);
    assert.ok(taken.length <= 40, `扣了 ${taken.length} 次`);
    s.stop();
  }
});

test('同一个人开着五个页面，自选都一样：只排一条队，不会五路一起去撞限速', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  const { admit, taken } = realLimits();
  const once = admit('10.0.0.1');
  let tries = 0;
  await s.advance(5 * MIN);
  for (let i = 0; i < 5; i++) s.connect(EXTRA.slice(0, 40), null, '甲', () => { tries++; return once(); });
  await s.advance(2 * MIN);
  assert.equal(EXTRA.slice(0, 40).filter((c) => !s.scheduler.quotes.has(c)).length, 0);
  assert.ok(tries <= 2 * taken.length, `取了 ${taken.length} 个，试了 ${tries} 次`);
});

test('还在排队等现取时页面关了：不再替他取', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  const { admit, taken } = realLimits();
  await s.advance(5 * MIN);
  const page = s.connect(EXTRA.slice(0, 60), null, '甲', admit('10.0.0.1'));
  await s.advance(5_000);
  page.close();
  await s.advance(4_000);
  const spent = taken.length;
  assert.ok(spent >= 20 && spent < 30, `关掉之前取了 ${spent} 次`);
  await s.advance(5 * MIN);
  assert.equal(taken.length, spent);
});

test('排队时移走一个品种，过了它的位置又加回来：排到队尾接着取', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  const { admit } = realLimits();
  await s.advance(5 * MIN);
  const all = EXTRA.slice(0, 40);
  const page = s.connect(all, null, '甲', admit('10.0.0.1'));
  await s.advance(5_000);
  page.watch(all.filter((c) => c !== 'X25'));
  await s.advance(25_000);
  assert.ok(s.scheduler.quotes.has('X27') && !s.scheduler.quotes.has('X39'), '过了它的位置，队还没排完');
  page.watch(all);
  await s.advance(MIN);
  assert.ok(s.scheduler.quotes.has('X25'));
});

test('访客自己加的品种现取，只动用临时调用的那一份；用完就等轮到，不占大家轮询的次数', async (t) => {
  const s = await sim(t, { reply: wideList, limit: 500, demandRatio: 0.1 });
  await s.advance(5 * MIN);
  const mark = Date.now();
  s.connect(EXTRA.slice(0, 40), null, '甲');
  await s.advance(5_000);
  const asked = s.count('get_quote', mark);
  assert.ok(asked > 0 && asked < 40, `四十个里现取了 ${asked} 个`);
  await assert.rejects(s.service.getQuote('X39', { onDemand: true }), /手动查询/);
});

test('服务端刚重启，品种列表还没读到页面就连上来了：访客自己加的品种一样马上有报价', async (t) => {
  const s = await sim(t, {
    start: beijing(9),
    latency: 300,
    reply: async (tool) => {
      if (tool === 'codes') await new Promise((resolve) => setTimeout(resolve, 1_500));
      return wideList(tool);
    },
  });
  const page = s.connect(['XAUUSD', ...EXTRA.slice(0, 5), 'MADEUP'], null, '甲', realLimits().admit('10.0.0.1'));
  await s.advance(10_000, 100);
  assert.deepEqual(EXTRA.slice(0, 5).filter((c) => !page.of('quote').some((e) => e.quote.code === c)), []);
  assert.equal(s.calls.filter((c) => c.code === 'MADEUP').length, 0, '列表里没有的不该去问');
});

test('自选里有十个自己加的品种，每五分钟换一张图：不扣他当天的次数；关掉一小时再回来，马上换成新的', async (t) => {
  const s = await sim(t, { start: beijing(9), reply: wideList });
  const { admit, taken } = realLimits();
  const mine = EXTRA.slice(0, 10);
  const open = () => s.connect(['XAUUSD', ...mine], null, '甲', admit('10.0.0.1'));
  await s.advance(30 * MIN, 5_000);
  let page = open();
  for (let i = 0; i < 60; i++) {
    await s.advance(5 * MIN, 5_000);
    page.close(); // 页面换图时先断开，再带着同样的自选连上来
    page = open();
  }
  await s.flush();
  assert.equal(taken.length, 10, '只有刚加的时候各取一次');
  const oldest = () => Math.max(...mine.map((c) => Date.now() - s.scheduler.quotes.get(c).seededAt)) / MIN;
  assert.ok(oldest() < 130, `最旧的一个 ${oldest().toFixed(0)} 分钟没换过今开`);

  page.close();
  await s.advance(HOUR, 5_000);
  page = open();
  await s.advance(10_000);
  assert.ok(oldest() < 30, `回来以后最旧的还有 ${oldest().toFixed(0)} 分钟`);
});

test('一个人同时开着三十张不同的图：别人的图表照样两三分钟内刷新', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  await s.advance(5 * MIN);
  for (const { code } of UNIVERSE.filter((i) => i.code !== 'XAUUSD').slice(0, 30)) s.connect([code], code, '开了一堆的');
  s.connect(['XAUUSD'], 'XAUUSD', '只看黄金的');
  await s.advance(5 * MIN);
  const mark = Date.now();
  await s.advance(2 * HOUR, 2_000);
  const gold = [mark, ...s.calls.filter((c) => c.tool === 'get_kline' && c.code === 'XAUUSD' && c.at >= mark).map((c) => c.at)];
  assert.ok(Math.max(...gold.slice(1).map((v, i) => v - gold[i])) <= 3 * MIN);
  const others = new Set(s.calls.filter((c) => c.tool === 'get_kline' && c.at >= mark && c.code !== 'XAUUSD').map((c) => c.code));
  assert.equal(others.size, 30, '他自己的三十张也轮着来');
});

test('断网三小时后恢复：落下的一口气补齐，不用再等半小时一轮', async (t) => {
  let down = false;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down) throw offline(); } });
  await s.advance(HOUR, 5_000);
  down = true;
  await s.advance(3 * HOUR, 5_000);
  down = false;
  const back = Date.now();
  const took = await minutesUntil(s, () => [...s.scheduler.quotes.values()].every((q) => q.seededAt > back), 60, 1_000);
  assert.ok(took <= 6, `恢复后 ${took.toFixed(1)} 分钟才全部换新`); // 退避最长 5 分钟，补齐再要一分钟左右
});

test('核心档位开了六小时再切回全量：落下的品种一分钟内补齐', async (t) => {
  const s = await sim(t, { start: beijing(9) });
  await s.advance(5 * MIN);
  s.scheduler.scope = 'core';
  await s.advance(6 * HOUR, 5_000);
  s.scheduler.scope = 'full';
  const mark = Date.now();
  const tail = UNIVERSE.map((i) => i.code).filter((c) => !CORE_CODES.includes(c));
  const took = await minutesUntil(s, () => tail.every((c) => s.scheduler.quotes.get(c).seededAt > mark), 60, 1_000);
  assert.ok(took <= 1, `切回后 ${took.toFixed(1)} 分钟才补齐`);
});

test('没人看就停的模式，每十分钟有人来看一分钟：他看到的不会是几个小时前的价格', async (t) => {
  config.quota.pollWhenIdle = false;
  t.after(() => { config.quota.pollWhenIdle = true; });
  const s = await sim(t, { start: beijing(9) });
  let oldest = 0;
  for (let i = 0; i < 50; i++) {
    const visit = s.connect(['XAUUSD'], null, '常客');
    await s.advance(MIN, 5_000);
    oldest = Math.max(oldest, ...[...s.scheduler.quotes.values()].map((q) => (Date.now() - q.at) / MIN));
    visit.close();
    await s.advance(9 * MIN, 5_000);
  }
  assert.ok(oldest <= 150, `离开时最旧的价格有 ${oldest.toFixed(0)} 分钟`);
});

test('下午连着重启三十次：补齐只动用富余的额度，当天的行情不会断', async (t) => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-')), 'quota.json');
  t.after(() => fs.rmSync(path.dirname(stateFile), { recursive: true }));
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, day: '2026-12-25', counts: { get_quote: 787, get_kline: 787 }, blocked: [] }));
  let start = beijing(14);
  for (let i = 0; i < 30; i++, start += 2 * MIN) {
    const crashed = await simulate({ start, stateFile });
    await crashed.advance(2 * MIN);
    crashed.stop();
  }
  const s = await sim(t, { start, stateFile });
  await s.advance(beijing(24) - start - MIN, 5_000);
  const longest = longestGap(s, 'get_quote', start) / MIN;
  assert.ok(longest <= 4, `完整报价最长停了 ${longest.toFixed(0)} 分钟`);
});

test('核心档位下反复要圈外品种的分钟线：不会连带多花完整报价', async (t) => {
  const s = await sim(t, { start: beijing(8), reply: newDay(beijing(8, 30), beijing(9, 30)) });
  await s.advance(5 * MIN);
  s.scheduler.scope = 'core';
  await s.advance(2 * HOUR, 5_000);
  const mark = Date.now();
  for (let i = 0; i < 60; i++) {
    await s.scheduler.kline('BVSP').catch(() => undefined);
    await s.advance(31_000, 1_000);
  }
  assert.ok(s.count('get_quote', mark) <= 32, `31 分钟里取了 ${s.count('get_quote', mark)} 次完整报价`);
});

test('上游随机有一成失败：页面上不会来回闪“断线”；真断了一分钟左右就说出来', async (t) => {
  let down = false;
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const s = await sim(t, { start: beijing(9), reply: () => { if (down || random() < 0.1) throw offline(); } });
  const page = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(6 * HOUR, 5_000);
  const reports = () => page.of('status').filter((e) => e.mcp === 'down').length;
  assert.ok(reports() <= 5, `六小时里说了 ${reports()} 次断线`); // 两千多次调用里，连着失败三次平均碰上两三回
  await minutesUntil(s, () => s.scheduler.status.upstream.mcp === 'up', 10);
  const before = reports();
  down = true;
  const took = await minutesUntil(s, () => reports() > before, 10, 1_000);
  assert.ok(took <= 1.2, `断了 ${took.toFixed(1)} 分钟才说`);
});

for (const [reason, fail] of [
  ['上游说在维护', () => { throw new McpToolError('get_quote', '服务维护中'); }],
  ['上游回 500', () => { throw new McpTransportError('http', 'HTTP 500', 500); }],
  ['上游说次数用完了', () => { throw new McpRateLimitError('get_quote', '今日该工具调用次数已达上限'); }],
]) {
  test(`刚启动完整报价就取不到（${reason}）：两分钟内先用分钟线把价格补齐，恢复后再补今开和涨跌`, async (t) => {
    let down = true;
    const s = await sim(t, { start: beijing(9), reply: (tool) => (down && tool === 'get_quote' ? fail() : undefined) });
    const page = s.connect(UNIVERSE.map((i) => i.code));
    await s.advance(2 * MIN);
    const quotes = [...s.scheduler.quotes.values()].map((q) => q.quote);
    assert.equal(quotes.length, UNIVERSE.length);
    assert.ok(quotes.every((q) => Number(q.close) > 0 && q.name && q.open === '' && q.high === '' && q.ups_percent === ''), '没有的不编');
    assert.equal(new Set(page.of('quote').map((e) => e.quote.code)).size, UNIVERSE.length, '都推到了页面上');
    assert.ok(s.count('get_kline') <= UNIVERSE.length + 5);

    down = false;
    const took = await minutesUntil(s, () => [...s.scheduler.quotes.values()].every((q) => q.quote.open && q.quote.ups_percent), 70);
    assert.ok(took <= 65, `恢复后 ${took.toFixed(0)} 分钟才补齐`); // 说用完了的要等一小时才再问
  });
}

test('傍晚重启，完整报价的次数当天已经用完：总览照样有价格，不用空到零点', async (t) => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-')), 'quota.json');
  t.after(() => fs.rmSync(path.dirname(stateFile), { recursive: true }));
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, day: '2026-12-25', counts: { get_quote: 1350, get_kline: 1000 }, blocked: [] }));
  const s = await sim(t, { start: beijing(18), stateFile });
  await s.advance(2 * MIN);
  assert.deepEqual([s.count('get_quote'), s.scheduler.quotes.size], [0, UNIVERSE.length]);
});

test('上游单单不给一个品种的完整报价：几分钟后先用分钟线给出价格，别的不受影响', async (t) => {
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, args) => { if (tool === 'get_quote' && args.code === 'N225') throw new McpToolError(tool, '该品种暂无报价'); },
  });
  const took = await minutesUntil(s, () => s.scheduler.quotes.has('N225'), 60);
  assert.ok(took <= 10, `${took.toFixed(0)} 分钟后才有价格`);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length);
});

test('分钟线也是空的品种：不会占着通道一直重取', async (t) => {
  const s = await sim(t, {
    start: beijing(9),
    reply: (tool, args) => {
      if (tool === 'get_quote') throw new McpToolError(tool, '服务维护中');
      return args.code === 'N225' ? { code: 'N225', name: '日经', klines: [] } : undefined;
    },
  });
  await s.advance(10 * MIN);
  assert.equal(s.scheduler.quotes.size, UNIVERSE.length - 1);
  assert.ok(s.calls.filter((c) => c.tool === 'get_kline' && c.code === 'N225').length <= 2);
});

test('上游随机有两成业务错误：偶尔被拒一次的品种不会被打入冷宫', async (t) => {
  // 最久的那一个看运气，单个种子从四十几到八十几分钟都有，所以取几个种子的平均
  const worst = [];
  for (const first of [11, 12, 13, 14, 15, 16]) {
    let seed = first;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const s = await sim(t, { start: beijing(9), reply: (tool, args) => { if (args.code && random() < 0.2) throw new McpToolError(tool, '处理失败'); } });
    await s.advance(5 * MIN);
    let oldest = 0;
    for (let i = 0; i < 72; i++) {
      await s.advance(5 * MIN, 5_000);
      oldest = Math.max(oldest, ...[...s.scheduler.quotes.values()].map((q) => (Date.now() - q.at) / MIN));
    }
    worst.push(oldest);
    s.stop();
  }
  const mean = worst.reduce((sum, x) => sum + x, 0) / worst.length;
  assert.ok(mean <= 65, `六轮里最久没更新的平均 ${mean.toFixed(0)} 分钟`);
});

test('每天只有一百次额度、市场一直开着：几小时才更新一次也照样算涨跌，不误当成停过盘去抢着重取', async (t) => {
  const s = await sim(t, {
    start: beijing(0, 1),
    limit: 100,
    reply: (tool, { code }) => {
      const minute = Math.floor(Date.now() / MIN) * 60;
      if (tool === 'get_quote') return { code, name: code, time: new Date().toISOString(), open: '100', close: '101', high: '102', low: '99', volume: 1, ups_price: '1', ups_percent: '1.00' };
      if (tool === 'get_kline') return { code, name: code, klines: Array.from({ length: 100 }, (_, i) => bar(minute - i * 60)) };
      return undefined;
    },
  });
  let blank = 0;
  for (let i = 0; i < 47; i++) {
    await s.advance(30 * MIN, 30_000);
    blank = Math.max(blank, [...s.scheduler.quotes.values()].filter((q) => q.seededAt && q.quote.ups_percent === '').length);
  }
  assert.equal(blank, 0, `有 ${blank} 个品种的涨跌被清空`);
  assert.ok(longestGap(s, 'get_quote', beijing(1)) <= HOUR, '一天里一直有得用');
});
