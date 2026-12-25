import assert from 'node:assert/strict';
import test from 'node:test';

import { changeBase, quoteFromBars, reopenedSince, withBars } from '../dist/core/price.js';
import { bar } from '../test-support/sim.mjs';

const T0 = Date.parse('2026-07-23T09:00:00+08:00');
const MIN = 60_000;
const at = (minute) => T0 / 1000 + minute * 60;
const quote = (extra = {}) => ({
  code: 'XAUUSD', name: '黄金', time: new Date(T0).toISOString(), volume: 1,
  open: '100.00', close: '101.00', high: '102.00', low: '99.00', ups_price: '1.00', ups_percent: '1.00', ...extra,
});
/** 每一根分钟线都已经走完。 */
const settled = (snap, bars) => withBars(snap, bars, Infinity);
/** 第几分钟取到的一份完整报价。 */
const taken = (minute, extra) => ({ quote: quote(extra), at: T0 + minute * MIN, seededAt: T0 + minute * MIN });

test('涨跌的基准：上游按今开还是按昨收算都跟着它，对不上才退回今开，都没有就留空', () => {
  assert.equal(changeBase(quote()), 100);
  // 昨收 98，今开 100：上游说涨 3.00、3.06%，本地重算也得按 98
  const byClose = { ups_price: '3.00', ups_percent: '3.06' };
  assert.equal(changeBase(quote(byClose)), 98);
  assert.equal(settled(taken(0, byClose), [bar(at(5), '102.90')]).ups_percent, '5.00');
  assert.equal(changeBase(quote({ ups_price: '3.00', ups_percent: '-9' })), 100);
  assert.equal(changeBase(quote({ ups_price: '', ups_percent: '' })), 100);
  assert.equal(changeBase(quote({ open: '', ups_price: '' })), null);
  assert.equal(changeBase(quote({ open: '0', ups_price: '', ups_percent: '' })), null);
});

test('今开缺失时价格照常更新，只有涨跌留空', () => {
  const next = settled(taken(0, { open: '', ups_price: '', ups_percent: '' }), [bar(at(5), '103.50')]);
  assert.deepEqual([next.close, next.ups_price, next.ups_percent], ['103.50', '', '']);
});

test('分钟线没有报价新就原样返回，价格不倒退', () => {
  const snap = taken(0);
  assert.equal(settled(snap, []), snap.quote);
  assert.equal(settled(snap, [bar(at(-5), '90')]), snap.quote);
});

test('报价自带的时间读不懂，或者跑到了未来，都按取到它的时刻比新旧', () => {
  for (const time of ['刚刚', '', new Date(T0 + 8 * 60 * MIN).toISOString()]) {
    const snap = taken(0, { time });
    assert.equal(settled(snap, [bar(at(-5), '90')]), snap.quote, time);
    assert.equal(settled(snap, [bar(at(-5), '90'), bar(at(5), '95')]).close, '95', time);
  }
});

test('报价那一分钟之前的分钟线不参与最高最低', () => {
  const bars = [bar(at(-30), '1', { high: '500', low: '1' }), bar(at(3), '101', { high: '104.5', low: '98.5' }), bar(at(4), '101')];
  const next = settled(taken(0), bars);
  assert.deepEqual([next.high, next.low], ['104.5', '98.5']);
});

test('停盘后重新开盘：认得出隔夜、一小时的日内停盘；连续交易和偶尔缺几分钟不算', () => {
  assert.equal(reopenedSince(taken(0), [bar(at(1)), bar(at(2)), bar(at(9))]), null);
  assert.equal(reopenedSince(taken(0), [bar(at(-90)), bar(at(1))]), null, '报价之前的停盘不算');
  assert.equal(reopenedSince(taken(0), [bar(at(1)), bar(at(61)), bar(at(62))]), at(61));
  assert.equal(reopenedSince(taken(0), [bar(at(900)), bar(at(901))]), at(900));
});

test('隔得久才更新一次：取回来的分钟线够不到报价那一刻时，中间的空白不当成停盘，够隔一夜才算', () => {
  assert.equal(reopenedSince(taken(0), [bar(at(90)), bar(at(91))]), null);
  assert.equal(settled(taken(0), [bar(at(90), '104'), bar(at(91), '105')]).ups_percent, '5.00', '涨跌照算');
  assert.equal(reopenedSince(taken(0), [bar(at(-5)), bar(at(90)), bar(at(91))]), at(90), '够得到，就看得出中间确实停过');
  assert.equal(reopenedSince(taken(0), [bar(at(90)), bar(at(160))]), at(160), '后面的断档照样认');
});

test('价格是负数时，涨跌幅的正负跟着涨跌额走', () => {
  const fell = { open: '18.00', close: '-37.63', ups_price: '-55.90', ups_percent: '-305.97' };
  assert.equal(settled(taken(0, fell), [bar(at(5), '-30.00')]).ups_percent, '-264.20');
  const rose = { open: '-14.00', close: '10.01', ups_price: '47.64', ups_percent: '126.60' };
  assert.equal(changeBase(quote(rose)), -37.63);
  const next = settled(taken(0, rose), [bar(at(5), '-20.00')]);
  assert.deepEqual([next.ups_price, next.ups_percent], ['17.63', '46.85'], '从负 37.63 涨到负 20，是涨');
});

test('开盘十分钟之后取的报价一律可信，哪怕它自带的时间还停在上一场', () => {
  const bars = [bar(at(900)), bar(at(901))];
  assert.equal(reopenedSince(taken(909), bars), at(900));
  assert.equal(reopenedSince(taken(910), bars), null);
  assert.equal(reopenedSince(taken(920, { time: '' }), [bar(at(1)), bar(at(900)), bar(at(919))]), null);
});

test('新的一场不沿用上一场的今开、最高、最低和涨跌', () => {
  const bars = [bar(at(10), '101', { high: '150', low: '50' }), bar(at(900), '103', { high: '104', low: '102.5' }), bar(at(901), '103.2', { high: '103.8', low: '102.8' })];
  const next = settled(taken(0), bars);
  assert.deepEqual([next.close, next.open, next.high, next.low], ['103.2', '', '104', '102.5']);
  assert.deepEqual([next.ups_price, next.ups_percent], ['', '']);
  // 之后的分钟线接着往上推，完整报价没到就一直留空
  const later = settled({ quote: next, at: T0 + 902 * MIN, seededAt: T0 }, [bar(at(903), '105', { high: '106', low: '102' })]);
  assert.deepEqual([later.close, later.open, later.high, later.low, later.ups_percent], ['105', '', '106', '102', '']);
});

test('还没走完的那根分钟线，只新到取回来的那一刻：盖不掉在它之后取的报价', () => {
  const snap = { ...taken(5), quote: quote({ close: '105.00', time: new Date(T0 + 5 * MIN + 50_000).toISOString() }), at: T0 + 5 * MIN + 50_000 };
  const forming = [bar(at(5), '103')];
  assert.equal(withBars(snap, forming, T0 + 5 * MIN + 10_000), snap.quote, '分钟线是第 10 秒取的，报价是第 50 秒的');
  assert.equal(withBars(snap, forming, T0 + 5 * MIN + 55_000).close, '103', '第 55 秒再取的就该用它');
});

test('一份完整报价都没有时，分钟线只能给出现价：今开、最高最低和涨跌都留空，不拿最近一百分钟的充数', () => {
  const bars = [bar(at(1), '101.00', { high: '109.00', low: '90.00' }), bar(at(2), '102.50')];
  assert.deepEqual(quoteFromBars('XAUUSD', '黄金', bars), {
    code: 'XAUUSD', name: '黄金', time: new Date(T0 + 2 * MIN).toISOString(), close: '102.50',
    open: '', high: '', low: '', volume: 0, ups_price: '', ups_percent: '',
  });
});

test('分钟线写成整数时，涨跌额的小数位跟着完整报价，不会把四毛五写成零', () => {
  const next = settled(taken(0, { open: '100.55', close: '100.80', ups_price: '0.25', ups_percent: '0.25' }), [bar(at(5), '101')]);
  assert.deepEqual([next.close, next.ups_price, next.ups_percent], ['101', '0.45', '0.45']);
});
