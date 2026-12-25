import { Router } from 'express';
import type { StreamBus } from '../core/bus.js';
import type { Scheduler } from '../core/scheduler.js';
import { parseCodes } from '../core/universe.js';
import { config } from '../config.js';
import { visitorOf } from './http.js';

/**
 * SSE 实时通道：`GET /api/stream?codes=A,B,C&focus=A`
 *
 * focus 表示正在看哪个品种的图表；不传就是没人在看，K 线通道会转去刷新总览。
 * 连接建立后立刻回填当前快照（行情 / 快讯 / 日历），
 * 前端因此不需要为首屏再发一轮 REST 请求。
 */
export function createStreamRouter(bus: StreamBus, scheduler: Scheduler): Router {
  const router = Router();

  router.get('/stream', (req, res) => {
    const visitor = visitorOf(req);
    if (!bus.accepts(visitor)) {
      return res
        .status(503)
        .set('Retry-After', '30')
        .json({ ok: false, error: { kind: 'busy', message: '当前在线连接已满，请稍后再试' } });
    }
    const codes = parseCodes(req.query.codes);
    const watch = codes.length ? codes : [...config.watchlist];
    const focus = parseCodes(req.query.focus, 1)[0] ?? null;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // 关掉反代缓冲，否则事件会被攒住
    });
    // 监控和预检常用 HEAD，它只要响应头；不结束的话会一直挂着，还占一个名额
    if (req.method === 'HEAD') return void res.end();
    res.write(': connected\n\n');

    const id = bus.add(res, watch, focus, visitor);
    res.on('close', () => bus.remove(id));
    res.on('error', () => bus.remove(id));

    bus.sendTo(id, {
      type: 'hello',
      serverTime: Date.now(),
      streamId: id,
      quota: scheduler.quotaSnapshot(),
      coverage: scheduler.coverage(),
      codes: scheduler.codes,
    });
    bus.sendTo(id, { type: 'status', ...scheduler.status.upstream });

    // 首屏回填
    for (const code of watch) {
      const snap = scheduler.quotes.get(code);
      if (snap) bus.sendTo(id, { type: 'quote', quote: snap.quote, at: snap.at });
    }
    const kl = focus ? scheduler.klines.get(focus) : undefined;
    if (kl) {
      bus.sendTo(id, { type: 'kline', code: focus!, name: kl.name, bars: kl.bars, at: kl.at });
    }
    if (scheduler.flashes.length) {
      bus.sendTo(id, { type: 'flash', items: scheduler.flashes.slice(0, 40), at: Date.now() });
    }
    if (scheduler.news.length) {
      bus.sendTo(id, { type: 'news', items: scheduler.news.slice(0, 20), at: Date.now() });
    }
    if (scheduler.calendar.length) {
      bus.sendTo(id, { type: 'calendar', events: scheduler.calendar, at: Date.now() });
    }
  });

  /** 不断线更新订阅（改自选/切聚焦时用，避免重建 SSE）。id 取自 hello 事件里的 streamId。 */
  router.post('/stream/:id/subscribe', (req, res) => {
    const body = req.body as { codes?: unknown; focus?: unknown } | undefined;
    if (!bus.update(req.params.id, parseCodes(body?.codes), parseCodes(body?.focus, 1)[0] ?? null)) {
      return res.status(404).json({ ok: false, error: { kind: 'not_found', message: '连接已断开，请重新建立' } });
    }
    res.json({ ok: true });
  });

  return router;
}
