import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { QuotaLedger } from '../dist/core/quota.js';
import { parseTime } from '../dist/core/time.js';
import { TOPICS } from '../dist/core/topics.js';
import { UNIVERSE } from '../dist/core/universe.js';
import { DemoJin10Client } from '../dist/mcp/demo.js';
import { Jin10Service } from '../dist/mcp/jin10.js';
import { beijing, simulate } from '../test-support/sim.mjs';

const demo = () => new Jin10Service(new DemoJin10Client(), new QuotaLedger(1_000, 0, 24));

test('演示搜索是真的在搜：每个主题都有内容，搜不到就返回空', async () => {
  const jin10 = demo();
  for (const { label, keywords: [keyword] } of TOPICS) {
    const { items } = await jin10.searchFlash(keyword);
    assert.ok(items.length > 0, `${label} 没有内容`);
    assert.ok(items.every((i) => i.content.includes(keyword)), label);
  }
  assert.deepEqual((await jin10.searchFlash('特斯拉')).items, []);
  assert.deepEqual((await jin10.searchNews('特斯拉')).items, []);
  await assert.rejects(jin10.getNews('nope'), /不存在/);
});

/** 一页一页翻到底。 */
async function everything(list) {
  const all = [];
  for (let cursor; ;) {
    const page = await list(cursor);
    all.push(...page.items);
    if (!page.has_more) return all;
    cursor = page.next_cursor;
  }
}

test('演示快讯和资讯放多久都有新的；同一条什么时候取都一样，翻历史、搜索、打开详情都对得上', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(9) });
  const jin10 = demo();
  for (const [name, list, search, minutes, words] of [
    ['快讯', (cursor) => jin10.listFlash(cursor), (word) => jin10.searchFlash(word), 3, ['黄金', '日本央行', 'ai']],
    ['资讯', (cursor) => jin10.listNews(cursor), (word) => jin10.searchNews(word), 45, ['商品板块']],
  ]) {
    const seen = new Map();
    for (let hour = 9; hour <= 39; hour += 0.25) {
      t.mock.timers.setTime(beijing(0) + hour * 3_600_000);
      const { items } = await list();
      assert.ok(Date.now() - parseTime(items[0].time) < minutes * 60_000, `${name}到 ${hour} 点就没有新的了`);
      for (const item of items) assert.deepEqual(item, seen.get(item.id) ?? item, '同一个编号，内容和时间都不能变');
      for (const item of items) seen.set(item.id, item);
    }
    assert.ok(seen.size >= (30 * 60) / minutes, `${name} 30 小时只有 ${seen.size} 条`);

    const history = await everything(list);
    assert.equal(history.length, (3 * 24 * 60) / minutes);
    assert.equal(new Set(history.map((item) => item.id)).size, history.length, '翻页不重复');
    assert.ok(history.every((item, i) => i === 0 || parseTime(history[i - 1].time) - parseTime(item.time) === minutes * 60_000), '翻页不漏');
    for (const item of history) assert.deepEqual(item, seen.get(item.id) ?? item);

    for (const word of words) {
      const found = history.filter((item) => `${item.content ?? item.title + item.introduction}`.toLowerCase().includes(word));
      assert.ok(found.length > 20 && found.length < history.length, word);
      const { items } = await search(word);
      assert.deepEqual(items, found.slice(0, items.length), word);
      assert.ok(items.length === found.length || items.length >= 20, word);
    }
  }

  const { items: [latest] } = await jin10.listNews();
  t.mock.timers.setTime(beijing(9) + 10 * 86_400_000);
  const detail = await jin10.getNews(latest.id);
  assert.equal(detail.title, latest.title, '页面上留着的旧资讯照样能打开');
  await assert.rejects(jin10.getNews(latest.id.replace(/\d+/, (n) => Number(n) + 10_000)), /不存在/, '还没到时间的不存在');
});

test('演示模式一直开着，推给页面的快讯一直有新的，同一条只推一次，价格和分钟线对得上', async (t) => {
  const client = new DemoJin10Client();
  const s = await simulate({ start: beijing(9), reply: (tool, args) => (tool === 'codes' ? client.readResource('quote://codes') : client.callTool(tool, args)) });
  t.after(() => s.stop());
  const screen = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(3 * 3_600_000, 10_000);
  const pushed = screen.of('flash');
  const items = pushed.flatMap((e) => e.items);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length);
  assert.ok(pushed.length > 30, `3 小时只推了 ${pushed.length} 次`);
  assert.ok(pushed.slice(1).every((e) => !e.gap), '中间没有断档');
  assert.ok(Date.now() - parseTime(items.at(-1).time) < 15 * 60_000);

  const gold = items.findLast((i) => i.content.includes('现货黄金报'));
  const at = parseTime(gold.time) / 1000;
  const bar = (await client.callTool('get_kline', { code: 'XAUUSD', time: at + 60, count: 1 })).klines[0];
  assert.equal(bar.time, at);
  assert.equal(/现货黄金报 ([\d.]+)/.exec(gold.content)[1], bar.open);
});

test('演示行情过得了和真实数据一样的清洗：每个品种都有报价和 100 根分钟线', async () => {
  const jin10 = demo();
  for (const { code } of UNIVERSE) {
    const quote = await jin10.getQuote(code);
    const [open, close, high, low] = [quote.open, quote.close, quote.high, quote.low].map(Number);
    assert.ok(low <= Math.min(open, close) && Math.max(open, close) <= high, code);
    // 涨跌幅要和价格对得上，页面会把两者摆在一起
    assert.ok(Math.abs(((close - open) / open) * 100 - Number(quote.ups_percent)) < 0.06, `${code} ${quote.ups_percent}`);
    const { klines } = await jin10.getKline(code);
    assert.equal(klines.length, 100, code);
    assert.ok(klines.every((b, i) => i === 0 || b.time - klines[i - 1].time === 60), code);
    assert.ok(klines.every((b) => Number(b.low) <= Number(b.close) && Number(b.close) <= Number(b.high)), code);
  }
  assert.ok((await jin10.listCalendar()).every((e) => Number.isFinite(parseTime(e.pub_time))));
});

test('报价和分钟线出自同一条曲线：现价是最新一根的收盘，今开、最高、最低和成交量都来自当天的线', async (t) => {
  const client = new DemoJin10Client();
  const midnight = beijing(0) / 1000;
  for (const now of [beijing(0, 3), beijing(14, 30) + 20_000, beijing(23, 59)]) {
    t.mock.timers.enable({ apis: ['Date'], now });
    for (const { code } of UNIVERSE) {
      const quote = await client.callTool('get_quote', { code });
      const today = [];
      while (!today.length || today[0].time > midnight) {
        const { klines } = await client.callTool('get_kline', { code, time: today[0]?.time });
        assert.ok(!today.length || klines.at(-1).time < today[0].time, `${code} 翻不到更早的`);
        today.unshift(...klines);
      }
      while (today[0].time < midnight) today.shift();

      assert.equal(today.at(-1).time, Math.floor(now / 60_000) * 60, code);
      assert.equal(quote.close, today.at(-1).close, code);
      assert.equal(quote.open, today[0].open, code);
      assert.equal(Number(quote.high), Math.max(...today.map((b) => Number(b.high))), code);
      assert.equal(Number(quote.low), Math.min(...today.map((b) => Number(b.low))), code);
      assert.equal(quote.volume, today.reduce((sum, b) => sum + b.volume, 0), code);
      const change = Number(quote.close) - Number(quote.open);
      assert.ok(Math.abs(Number(quote.ups_price) - change) < 1e-9, `${code} ${quote.ups_price}`);
      assert.ok(Math.abs(Number(quote.ups_percent) - (change / Number(quote.open)) * 100) <= 0.0051, `${code} ${quote.ups_percent}`);
    }
    t.mock.timers.reset();
  }
});

test('翻历史拿到的是更早的一段，和后一段接得上；同一分钟再取一遍，结果完全相同', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(14, 30) });
  const jin10 = demo();
  for (const { code } of UNIVERSE) {
    const latest = (await jin10.getKline(code)).klines;
    const older = (await jin10.getKline(code, { time: latest[0].time })).klines;
    assert.equal(older.length, 100, code);
    assert.equal(older.at(-1).time, latest[0].time - 60, code);
    const all = [...older, ...latest];
    // 一根的收盘就是下一根的开盘；一分钟最多动千分之一，不会来回跳
    assert.ok(all.every((b, i) => i === 0 || b.open === all[i - 1].close), code);
    assert.ok(all.every((b) => Math.abs(Number(b.close) / Number(b.open) - 1) < 0.001 && Number(b.high) / Number(b.low) - 1 < 0.002), code);
    assert.ok(new Set(all.map((b) => b.close)).size > 20, `${code} 的线几乎不动`);
    assert.ok(all.every((b, i) => i < 4 || !all.slice(i - 3, i + 1).every((x, k) => x.volume > all[i - 4 + k].volume)), `${code} 的成交量一路往上爬，成了锯齿`);

    assert.deepEqual((await jin10.getKline(code)).klines, latest, code);
    assert.deepEqual(await jin10.getQuote(code), await jin10.getQuote(code), code);
    // 要的时间在将来，也只给到眼下这一分钟
    assert.deepEqual((await jin10.getKline(code, { time: latest.at(-1).time + 86_400 })).klines, latest, code);
  }

  // 过一分钟再取，只多出一根，已经有的不会变
  const before = (await jin10.getKline('XAUUSD')).klines;
  t.mock.timers.setTime(beijing(14, 31));
  const after = (await jin10.getKline('XAUUSD')).klines;
  assert.deepEqual(after.slice(0, -1), before.slice(1));
});

test('演示行情有涨有跌，波动大小像那么回事：外汇最小，能源最大', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(15) });
  const jin10 = demo();
  const swings = { fx: [], equity: [], metal: [], energy: [] };
  let up = 0;
  for (const { code, asset } of UNIVERSE) {
    const { high, low, ups_percent: pct } = await jin10.getQuote(code);
    swings[asset].push((Number(high) / Number(low) - 1) * 100);
    if (Number(pct) > 0) up++;
  }
  assert.ok(up >= 8 && up <= UNIVERSE.length - 8, `${up} 个上涨`);
  const [fx, equity, metal, energy] = Object.values(swings).map((list) => list.reduce((a, b) => a + b, 0) / list.length);
  assert.ok(0.2 < fx && fx < equity && equity < metal && metal < energy && energy < 5, [fx, equity, metal, energy].join(' '));
});

test('演示日历：时间定死，到点就公布，不跟着时钟往后挪；一周里什么时候打开都有等着公布的', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(0) });
  const jin10 = demo();
  const key = (e) => `${e.pub_time} ${e.title}`;
  const known = new Map();
  let next;
  for (let hour = 0; hour < 8 * 24; hour += 3) {
    t.mock.timers.setTime(beijing(0) + hour * 3_600_000);
    const events = await jin10.listCalendar();
    if (next) assert.ok(events.some((e) => key(e) === key(next)), `${key(next)} 三小时后不见了`);
    const [out, waiting] = [events.filter((e) => e.actual), events.filter((e) => !e.actual)];
    assert.ok(out.length && waiting.length, `${hour} 小时后 ${out.length} / ${waiting.length}`);
    assert.ok(out.every((e) => parseTime(e.pub_time) <= Date.now()) && waiting.every((e) => parseTime(e.pub_time) > Date.now()));
    assert.equal(new Set(events.map(key)).size, events.length);
    next = waiting[0];
    for (const e of out) {
      assert.ok(e.affect_txt);
      assert.deepEqual(e, known.get(key(e)) ?? e, '公布过的不再变');
      known.set(key(e), e);
    }
  }
  assert.ok(known.size > 15);
});
