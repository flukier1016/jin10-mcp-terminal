import assert from 'node:assert/strict';
import test from 'node:test';

import { VisitorLimiter } from '../dist/core/limiter.js';
import { visitorOf } from '../dist/routes/http.js';
import { beijing } from '../test-support/sim.mjs';

test('可以连着点几下，太快就要等；慢慢点不受影响', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(9) });
  const limiter = new VisitorLimiter({ perDay: 1_000, burst: 3, refillMs: 2_000 });
  assert.deepEqual([1, 2, 3].map(() => limiter.take('a')), [0, 0, 0]);
  assert.equal(limiter.take('a'), 2_000);
  assert.equal(limiter.take('b'), 0, '别人不受影响');
  t.mock.timers.tick(1_500);
  assert.equal(limiter.take('a'), 500);
  t.mock.timers.tick(500);
  assert.equal(limiter.take('a'), 0);
});

test('每天的总次数到顶就等第二天；被拒的那几次不算数', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(23, 50) });
  const limiter = new VisitorLimiter({ perDay: 5, burst: 100 });
  for (let i = 0; i < 5; i++) assert.equal(limiter.take('a'), 0);
  assert.equal(limiter.take('a'), Infinity);
  t.mock.timers.tick(10 * 60_000);
  assert.equal(limiter.take('a'), 0, '北京时间零点恢复');
});

test('记录的访客数有上限，先忘掉最久没来的', () => {
  const limiter = new VisitorLimiter({ perDay: 1, maxVisitors: 3 });
  for (const id of ['a', 'b', 'c']) limiter.take(id);
  limiter.take('a'); // a 又来了一次
  limiter.take('d');
  assert.equal(limiter.size, 3);
  assert.equal(limiter.take('a'), Infinity, 'a 刚来过，仍记得它用完了');
  for (let i = 0; i < 1_000; i++) limiter.take(`ip-${i}`);
  assert.equal(limiter.size, 3);
});

test('退还一次：当天的次数补回来，点得太快照样要等', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: beijing(9) });
  const limiter = new VisitorLimiter({ perDay: 2, burst: 4, refillMs: 1_000 });
  for (let i = 0; i < 4; i++) {
    assert.equal(limiter.take('a'), 0, `第 ${i + 1} 次`);
    limiter.giveBack('a');
  }
  assert.equal(limiter.take('a'), 1_000);
  t.mock.timers.tick(5_000);
  assert.deepEqual([1, 2, 3].map(() => limiter.take('a')), [0, 0, Infinity]);
  limiter.giveBack('没来过');
  assert.equal(limiter.size, 1);
});

test('同一户 IPv6 换地址后缀、换子网段仍算同一个访客', () => {
  const same = (...ips) => assert.equal(new Set(ips.map((ip) => visitorOf({ ip }))).size, 1, ips.join(' '));
  same('2001:db8:1:200:aaaa::1', '2001:db8:1:200:bbbb:cccc:dddd:eeee', '2001:db8:1:2ff::1', '2001:0DB8:0001:0200::1');
  same('2001:db8::1', '2001:db8:0:0:1:2:3:4', '2001:db8:0:ff::');
  assert.notEqual(visitorOf({ ip: '2001:db8:1:200::1' }), visitorOf({ ip: '2001:db8:1:300::1' }));
  assert.notEqual(visitorOf({ ip: '::1' }), visitorOf({ ip: '2001:db8::1' }));
});

test('有的代理在地址后面带端口：每次连接端口都不同，不能算成新的访客', () => {
  for (const ip of ['203.0.113.9', '203.0.113.9:51234', '::ffff:203.0.113.9', '[::ffff:203.0.113.9]:443']) assert.equal(visitorOf({ ip }), '203.0.113.9', ip);
  assert.equal(visitorOf({ ip: '[2001:db8:1:200::1]:51234' }), visitorOf({ ip: '2001:db8:1:200::1' }));
  assert.equal(visitorOf({ ip: undefined }), 'unknown');
});
