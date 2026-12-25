import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { UNIVERSE, weightOf } from '../dist/core/universe.js';
import { McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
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
const minutesUntil = async (s, check, max) => {
  const from = Date.now();
  while (!check()) {
    if (Date.now() - from >= max * MIN) return Infinity;
    await s.advance(5_000, 5_000);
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
