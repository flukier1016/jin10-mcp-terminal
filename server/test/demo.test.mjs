import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { QuotaLedger } from '../dist/core/quota.js';
import { parseTime } from '../dist/core/time.js';
import { TOPICS } from '../dist/core/topics.js';
import { UNIVERSE } from '../dist/core/universe.js';
import { DemoJin10Client } from '../dist/mcp/demo.js';
import { Jin10Service } from '../dist/mcp/jin10.js';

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
