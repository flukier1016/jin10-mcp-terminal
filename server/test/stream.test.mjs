import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import express from 'express';

import { MAX_CLIENTS, MAX_PER_VISITOR, StreamBus } from '../dist/core/bus.js';
import { errorHandler } from '../dist/routes/http.js';
import { createStreamRouter } from '../dist/routes/stream.js';
import { listen, openStream, until } from '../test-support/http.mjs';

const quote = (code, close = '1') => ({ code, name: code, time: '', open: '1', close, high: '1', low: '1', volume: 0, ups_price: '0', ups_percent: '0' });

/** 推送层只读调度器的快照，这里给一份固定的。 */
async function setup(t) {
  const bus = new StreamBus();
  const scheduler = {
    status: { upstream: { mcp: 'down', detail: '暂时连不上数据源' } },
    codes: [{ code: 'XAUUSD', name: '现货黄金' }],
    quotes: new Map([['XAUUSD', { quote: quote('XAUUSD'), at: 11 }], ['USOIL', { quote: quote('USOIL'), at: 12 }]]),
    klines: new Map([['XAUUSD', { name: '现货黄金', bars: [], at: 13 }]]),
    flashes: Array.from({ length: 60 }, (_, i) => ({ content: `快讯 ${i}`, time: '', url: '' })),
    news: [{ id: 'n1', title: '资讯', time: '' }],
    calendar: [{ title: '美国GDP' }],
    latestFlash: (n) => scheduler.flashes.slice(0, n),
    latestNews: (n) => scheduler.news.slice(0, n),
    opened: [],
    asked: [],
    openChart(code, admit) { admit(); scheduler.opened.push(code); },
    openQuotes(visitor, codes, admit) { scheduler.asked.push(codes.join()); scheduler.charge = admit; },
    quotaSnapshot: () => ({ day: '2026-12-25', resetInMs: 1, tools: [] }),
    coverage: () => ({ codes: 33 }),
  };
  const app = express();
  app.use(express.json());
  const guarded = [];
  app.use('/api', createStreamRouter(bus, scheduler, (req) => { guarded.push(req.ip); return () => undefined; }));
  app.use(errorHandler(() => undefined));
  const base = await listen(t, app);
  const open = async (query) => {
    const page = await openStream(`${base}/api/stream${query}`);
    t.after(() => page.close());
    return page;
  };
  return { bus, base, open, scheduler, guarded };
}

test('首屏一次补齐：握手信息、上游状态、订阅品种的报价、图表、快讯、资讯和日历', async (t) => {
  const { open } = await setup(t);
  const page = await open('?codes=xauusd,EURUSD&focus=xauusd');
  assert.equal(page.res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  await page.until((e) => e.some((x) => x.type === 'calendar'));
  const [hello, status] = page.events;
  assert.equal(hello.type, 'hello');
  assert.match(hello.streamId, /^[0-9a-f-]{36}$/);
  assert.equal(hello.coverage.codes, 33);
  assert.deepEqual(status, { type: 'status', mcp: 'down', detail: '暂时连不上数据源' }, '上游断着就要如实说');
  assert.deepEqual(page.of('quote').map((e) => [e.quote.code, e.at]), [['XAUUSD', 11]]);
  assert.equal(page.of('kline')[0].code, 'XAUUSD');
  assert.equal(page.of('flash')[0].items.length, 40);
  assert.equal(page.of('news')[0].items[0].id, 'n1');
  assert.equal(page.of('calendar')[0].events[0].title, '美国GDP');
});

test('没说在看哪张图，就不占用图表通道', async (t) => {
  const { bus, open, scheduler } = await setup(t);
  const page = await open('?codes=XAUUSD');
  await page.until((e) => e.length > 2);
  assert.deepEqual([...bus.charts()], []);
  assert.deepEqual([page.of('kline').length, scheduler.opened], [0, []]);
});

test('行情只发给订阅了的人，K 线只发给正在看的人，其余事件人人都有', async (t) => {
  const { bus, open } = await setup(t);
  const gold = await open('?codes=XAUUSD&focus=XAUUSD');
  const oil = await open('?codes=USOIL&focus=USOIL');
  await until(() => bus.size === 2);
  bus.broadcast({ type: 'quote', quote: quote('USOIL', '99'), at: 100 });
  bus.broadcast({ type: 'kline', code: 'XAUUSD', name: '', bars: [], at: 101 });
  bus.broadcast({ type: 'ping', at: 102 });
  await Promise.all([gold, oil].map((p) => p.until((e) => e.some((x) => x.type === 'ping'))));
  assert.equal(gold.of('quote').some((e) => e.quote.code === 'USOIL'), false);
  assert.equal(oil.of('quote').at(-1).quote.close, '99');
  assert.deepEqual([gold.of('kline').at(-1).at, oil.of('kline').length], [101, 0]);
});

test('关掉页面后立刻退订', async (t) => {
  const { bus, open } = await setup(t);
  const page = await open('?codes=XAUUSD&focus=XAUUSD');
  await until(() => bus.size === 1);
  await page.close();
  await until(() => bus.size === 0);
  assert.equal(bus.charts().size, 0);
});

test('凭 streamId 可以不断线改订阅；猜编号改不了别人的', async (t) => {
  const { bus, base, open, scheduler, guarded } = await setup(t);
  scheduler.klines.set('USOIL', { name: 'WTI原油', bars: [], at: 14 });
  const page = await open('?codes=XAUUSD');
  await page.until((e) => e.length > 0);
  const subscribe = (id, body) => fetch(`${base}/api/stream/${id}/subscribe`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await subscribe(page.events[0].streamId, { codes: ['usoil', '<bad>'], focus: 'usoil' })).status, 200);
  assert.deepEqual(bus.subscribedCodes(), ['USOIL']);
  assert.deepEqual([...bus.charts().keys()], ['USOIL']);
  assert.deepEqual([scheduler.opened, guarded.length], [['USOIL'], 1], '换图表也算在这个访客头上');
  assert.deepEqual(scheduler.asked, ['XAUUSD', 'USOIL'], '连上和改自选时，都看看有没有要现取的品种');
  scheduler.charge();
  assert.equal(guarded.length, 2, '现取的也算在他头上');
  await page.until(() => page.of('kline').some((e) => e.code === 'USOIL' && e.at === 14));
  assert.equal(page.of('quote').at(-1).at, 12, '新订阅的品种手上有报价就马上给，不用等下一轮');

  for (const guess of ['1', '0', 'nope']) {
    const res = await subscribe(guess, { codes: ['XAGUSD'] });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.kind, 'not_found');
  }
  // 请求体丢了不等于要清空；真要清空得明说
  for (const body of [{}, { focus: 'USOIL' }]) assert.equal((await subscribe(page.events[0].streamId, body)).status, 400);
  assert.deepEqual(bus.subscribedCodes(), ['USOIL']);
  assert.equal((await subscribe(page.events[0].streamId, { codes: [] })).status, 200);
  assert.deepEqual(bus.subscribedCodes(), []);
});

test('不收数据的僵尸连接积压到上限就断开，别人照常收', async (t) => {
  const { bus, base, open } = await setup(t);
  const { port } = new URL(base);
  const stuck = net.connect(Number(port), '127.0.0.1');
  t.after(() => stuck.destroy());
  stuck.on('error', () => undefined);
  stuck.write('GET /api/stream?codes=XAUUSD HTTP/1.1\r\nHost: x\r\n\r\n');
  stuck.pause();
  await until(() => bus.size === 1);
  const [{ res: stuckRes }] = bus.subs.values();
  const alive = await open('?codes=XAUUSD');
  await until(() => bus.size === 2);

  const items = [{ content: '长'.repeat(20_000), time: '', url: '' }];
  let sent = 0;
  while (bus.size === 2 && sent < 2_000) {
    bus.broadcast({ type: 'flash', items, at: ++sent });
    // 等正常的连接收完再推下一条，否则机器一忙它也会积压，分不清断的是谁
    await alive.until((e) => e.at(-1)?.at === sent);
  }
  assert.equal(bus.size, 1, `推了 ${sent} 次仍未断开`);
  assert.ok(stuckRes.destroyed, '连接本身也要关掉，不能只是不再推');
  bus.broadcast({ type: 'ping', at: 1 });
  await alive.until((e) => e.some((x) => x.type === 'ping'));
});

test('在线人数到上限后礼貌拒绝，并告诉对方多久再试', async (t) => {
  const { bus, base } = await setup(t);
  for (let i = 0; i < MAX_CLIENTS; i++) bus.add({ write() {}, writableLength: 0 }, [], null, `visitor-${i}`);
  const res = await fetch(`${base}/api/stream`);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('retry-after'), '30');
  assert.equal((await res.json()).error.kind, 'busy');
});

test('一个访客占不满全部名额：他自己到上限就拒绝，别人照常连得上', async (t) => {
  const { bus, base, open } = await setup(t);
  for (let i = 0; i < MAX_PER_VISITOR - 1; i++) bus.add({ write() {}, writableLength: 0 }, [], null, '127.0.0.1');
  const last = await open('');
  assert.equal(last.res.status, 200);
  assert.equal((await fetch(`${base}/api/stream`)).status, 503);
  assert.equal(bus.accepts('10.0.0.1'), true);
  await last.close();
  await until(() => bus.accepts('127.0.0.1'));
});

test('HEAD 只回响应头就结束，不会挂着占一个名额', async (t) => {
  const { bus, base } = await setup(t);
  const res = await fetch(`${base}/api/stream`, { method: 'HEAD', signal: AbortSignal.timeout(2_000) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(bus.size, 0);
});
