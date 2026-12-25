import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createApp } from '../dist/app.js';
import { StreamBus } from '../dist/core/bus.js';
import { QuotaLedger } from '../dist/core/quota.js';
import { Scheduler } from '../dist/core/scheduler.js';
import { ResearchMatrix } from '../dist/matrix/store.js';
import { DemoJin10Client } from '../dist/mcp/demo.js';
import { Jin10Service } from '../dist/mcp/jin10.js';
import { WisburgService } from '../dist/mcp/wisburg.js';
import { pageClient, pageTypes } from '../test-support/contract.mjs';
import { listen, openStream } from '../test-support/http.mjs';
import { offline, simulate } from '../test-support/sim.mjs';

// 前后端的类型是两边各写一份，改了一边的字段名，两边各自的测试都照样通过。这里拿真实接口的返回去对前端声明的类型。
const page = pageTypes();

const LIST = `Found 2 reports:

[7] 英伟达：黄金与算力需求改善
  date: 2026-12-23T12:00:00+08:00
  维持增持评级。

[8] 没有写日期和摘要

--- Page Info ---
Next cursor: 2`;
const IMAGES = 'title: 美债收益率曲线\n  date: 2026-12-23T10:00:00+08:00\n  image: https://img.example/a.png\n  10年期减2年期\n\ntitle: 无图\n  date: 2026-12-22';
const DETAIL = '# 联储观察\n\n- ID: 7\n- Date: 2026-12-23T12:34:56+08:00\n- URL: https://example.com/7\n\n## 结论\n维持增持评级，短期偏强。';
const wisburgText = (tool) => (tool.startsWith('get-') ? DETAIL : tool === 'list-images' ? IMAGES : LIST);

function library(t) {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  matrix.upsertWisburgItem('report:ib', { id: '7', title: '黄金观察', summary: '短期偏强，美国通胀回落', time: '2026-12-23T12:00:00+08:00' });
  matrix.upsertWisburgItem('feed', { id: '8', title: '没有写日期', time: '' });
  matrix.upsertDetail('report:ib:7', { id: '7', title: '黄金观察', time: '', content: '## 结论\n维持增持评级。', fields: { institution: '某行' } });
  matrix.saveSyncState({ ...matrix.getSyncState('feed'), lastSyncedAt: 1 });
  matrix.finishRun(matrix.startRun({}), 'complete', {});
  return matrix;
}

test('页面用到的每个接口，返回的字段和前端声明的类型对得上', async (t) => {
  const ledger = new QuotaLedger(1_500, 0.1, 24, undefined, 0.3);
  const jin10 = new Jin10Service(new DemoJin10Client(), ledger);
  const bus = new StreamBus();
  const scheduler = new Scheduler(jin10, ledger, bus);
  scheduler.start();
  t.after(() => scheduler.stop());
  const wisburgLedger = new QuotaLedger(1_000, 0, 24);
  const wisburg = { ledger: wisburgLedger, service: new WisburgService({ callToolRaw: async (tool) => ({ content: [{ type: 'text', text: wisburgText(tool) }] }) }, wisburgLedger) };
  const base = await listen(t, createApp({ jin10, ledger, scheduler, bus, matrix: library(t), wisburg, webDist: '/nonexistent', log: () => undefined }));

  const stream = await openStream(`${base}/api/stream?codes=XAUUSD&focus=XAUUSD`);
  t.after(() => stream.close());
  await stream.until(() => ['hello', 'status', 'quote', 'kline', 'flash', 'news', 'calendar'].every((type) => stream.of(type).length));
  for (const event of stream.events) assert.deepEqual(page.diff(page.events.get(event.type), event, event.type), []);

  const web = await pageClient(base);
  const args = {
    'api.quotes': [['XAUUSD', 'USDJPY']],
    'api.kline': ['XAUUSD', 50],
    'api.searchFlash': ['黄金'],
    'api.searchNews': ['黄金'],
    'api.newsDetail': [(await web.api.news()).items[0].id],
    'topics.feed': ['gold'],
    'research.reports': ['ib'],
    'research.report': ['ib', '7'],
    'research.article': ['7'],
    'matrix.document': ['report:ib:7'],
    setScope: ['core'],
  };
  const empty = [];
  for (const [name, type] of page.calls) {
    const [group, method] = name.split('.');
    const value = await (method ? web[group][method] : web[group])(...(args[name] ?? []));
    assert.deepEqual(page.diff(type, value, name), []);
    if (!JSON.stringify(value).includes('":')) empty.push(name);
  }
  assert.deepEqual(empty, [], '返回是空的，等于没对');
});

test('服务端推送的每种事件，页面都在听，字段也对得上', async (t) => {
  let codesReady = false;
  const demo = new DemoJin10Client();
  const s = await simulate({ reply: (tool, args) => {
    if (tool !== 'codes') return demo.callTool(tool, args);
    if (!codesReady) throw offline();
    return demo.readResource('quote://codes');
  } });
  t.after(() => s.stop());
  const screen = s.connect(['XAUUSD'], 'XAUUSD');
  await s.advance(60_000);
  codesReady = true;
  await s.advance(15 * 60_000);

  const seen = new Set(screen.events.map((event) => event.type));
  assert.deepEqual([...page.events.keys()].filter((type) => !seen.has(type)), ['hello'], 'hello 是连上那一刻发的，上一条测试已经对过');
  for (const event of screen.events) {
    assert.ok(page.events.has(event.type), `页面没在听 ${event.type}`);
    assert.deepEqual(page.diff(page.events.get(event.type), event, event.type), []);
  }
});
