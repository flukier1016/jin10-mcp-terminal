import assert from 'node:assert/strict';
import test from 'node:test';

import { TtlCache } from '../dist/core/cache.js';

test('有效期内只取一次，过期后重取', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const cache = new TtlCache();
  let calls = 0;
  const load = () => cache.wrap('k', 1_000, async () => ++calls);
  assert.equal(await load(), 1);
  assert.equal(await load(), 1);
  t.mock.timers.tick(1_001);
  assert.equal(await load(), 2);
});

test('同时来的请求合并成一次；失败不缓存，下一次照常重试', async () => {
  const cache = new TtlCache();
  let calls = 0;
  const load = () => cache.wrap('k', 1_000, async () => {
    calls++;
    await new Promise((r) => setImmediate(r));
    if (calls === 1) throw new Error('上游抖动');
    return '好了';
  });
  const settled = await Promise.allSettled([load(), load(), load()]);
  assert.equal(calls, 1);
  assert.ok(settled.every((s) => s.status === 'rejected'));
  assert.equal(await load(), '好了');
});

test('键里带用户输入时条数也有上限：最早写入的先走，刚写的留着', () => {
  const cache = new TtlCache(3);
  for (const key of ['a', 'b', 'c']) cache.set(key, key, 60_000);
  cache.set('a', '新的 a', 60_000);
  cache.set('d', 'd', 60_000);
  assert.equal(cache.size, 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), '新的 a');
  for (let i = 0; i < 5_000; i++) cache.set(`搜索词 ${i}`, i, 60_000);
  assert.equal(cache.size, 3);
});

test('装满时先清过期的，还有效的不动', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const cache = new TtlCache(2);
  cache.set('长期', 1, 60_000);
  cache.set('短期', 2, 10);
  t.mock.timers.tick(100);
  cache.set('新来', 3, 60_000);
  assert.equal(cache.get('长期'), 1);
  assert.equal(cache.get('新来'), 3);
  assert.equal(cache.size, 2);
});
