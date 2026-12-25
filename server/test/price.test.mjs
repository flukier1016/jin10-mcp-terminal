import assert from 'node:assert/strict';
import test from 'node:test';

import { changeBase, reopenedSince, withBars } from '../dist/core/price.js';
import { bar } from '../test-support/sim.mjs';

const T0 = Date.parse('2026-07-23T09:00:00+08:00');
const at = (minute) => T0 / 1000 + minute * 60;
const quote = (extra = {}) => ({
  code: 'XAUUSD', name: '黄金', time: new Date(T0).toISOString(), volume: 1,
  open: '100.00', close: '101.00', high: '102.00', low: '99.00', ups_price: '1.00', ups_percent: '1.00', ...extra,
});

test('涨跌的基准：上游按今开还是按昨收算都跟着它，对不上才退回今开，都没有就留空', () => {
  assert.equal(changeBase(quote()), 100);
  // 昨收 98，今开 100：上游说涨 3.00、3.06%，本地重算也得按 98
  const byClose = quote({ ups_price: '3.00', ups_percent: '3.06' });
  assert.equal(changeBase(byClose), 98);
  assert.equal(withBars(byClose, [bar(at(5), '102.90')], T0).ups_percent, '5.00');
  assert.equal(changeBase(quote({ ups_price: '3.00', ups_percent: '-9' })), 100);
  assert.equal(changeBase(quote({ ups_price: '', ups_percent: '' })), 100);
  assert.equal(changeBase(quote({ open: '', ups_price: '' })), null);
  assert.equal(changeBase(quote({ open: '0', ups_price: '', ups_percent: '' })), null);
});

test('今开缺失时价格照常更新，只有涨跌留空', () => {
  const next = withBars(quote({ open: '', ups_price: '', ups_percent: '' }), [bar(at(5), '103.50')], T0);
  assert.deepEqual([next.close, next.ups_price, next.ups_percent], ['103.50', '', '']);
});

test('分钟线没有报价新就原样返回；报价时间读不懂时按取到它的时刻比新旧', () => {
  const q = quote();
  assert.equal(withBars(q, [], T0), q);
  assert.equal(withBars(q, [bar(at(-5), '90')], T0), q);
  const odd = quote({ time: '刚刚' });
  assert.equal(withBars(odd, [bar(at(-5), '90')], T0), odd);
  assert.equal(withBars(odd, [bar(at(5), '90')], T0).close, '90');
});

test('报价那一分钟之前的分钟线不参与最高最低', () => {
  const next = withBars(quote(), [bar(at(-30), '1', { high: '500', low: '1' }), bar(at(3), '101', { high: '104.5', low: '98.5' }), bar(at(4), '101')], T0);
  assert.deepEqual([next.high, next.low], ['104.5', '98.5']);
});

test('停盘后重新开盘：认得出隔夜、一小时的日内停盘；连续交易和偶尔缺几分钟不算', () => {
  assert.equal(reopenedSince(quote(), [bar(at(1)), bar(at(2)), bar(at(9))]), null);
  assert.equal(reopenedSince(quote(), [bar(at(-90)), bar(at(1))]), null, '报价之前的停盘不算');
  assert.equal(reopenedSince(quote(), [bar(at(1)), bar(at(61)), bar(at(62))]), at(61));
  assert.equal(reopenedSince(quote(), [bar(at(900)), bar(at(901))]), at(900));
});
