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

test('同一户 IPv6 换地址后缀仍算同一个访客', () => {
  assert.equal(visitorOf({ ip: '2001:db8:1:2:aaaa::1' }), visitorOf({ ip: '2001:db8:1:2:bbbb:cccc:dddd:eeee' }));
  assert.notEqual(visitorOf({ ip: '2001:db8:1:2::1' }), visitorOf({ ip: '2001:db8:1:3::1' }));
  assert.equal(visitorOf({ ip: '::ffff:203.0.113.9' }), '203.0.113.9');
  assert.equal(visitorOf({ ip: undefined }), 'unknown');
});
