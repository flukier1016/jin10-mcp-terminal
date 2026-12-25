import { Router } from 'express';
import type { StreamBus } from '../core/bus.js';
import type { Scheduler } from '../core/scheduler.js';
import { parseCodes } from '../core/universe.js';
import { config } from '../config.js';
import { badRequest, visitorOf, type Guard } from './http.js';

/**
 * SSE 实时通道：`GET /api/stream?codes=A,B,C&focus=A`
 *
 * focus 表示正在看哪个品种的图表；不传就是没人在看，K 线通道会转去刷新总览。
 * 连接建立后立刻回填当前快照（行情 / 快讯 / 日历），
 * 前端因此不需要为首屏再发一轮 REST 请求。
 */
export function createStreamRouter(bus: StreamBus, scheduler: Scheduler, guard: Guard): Router {
  const router = Router();

  /** 手上已有的报价和 K 线先给一份，不用等下一轮轮询：长尾品种一轮要半小时。 */
  const backfill = (id: string, codes: string[], focus: string | null): void => {
    for (const code of codes) {
      const snap = scheduler.quotes.get(code);
      if (snap) bus.sendTo(id, { type: 'quote', quote: snap.quote, at: snap.at });
    }
    const chart = focus ? scheduler.klines.get(focus) : undefined;
    if (chart) bus.sendTo(id, { type: 'kline', code: focus!, ...chart });
  };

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
    if (focus) scheduler.openChart(focus, () => guard(req));
    void scheduler.openQuotes(visitor, watch, () => guard(req));

    bus.sendTo(id, {
      type: 'hello',
      serverTime: Date.now(),
      streamId: id,
      quota: scheduler.quotaSnapshot(),
      coverage: scheduler.coverage(),
      codes: scheduler.codes,
    });
    bus.sendTo(id, { type: 'status', ...scheduler.status.upstream });

    backfill(id, watch, focus);
    if (scheduler.flashes.length) {
      bus.sendTo(id, { type: 'flash', items: scheduler.latestFlash(40), at: Date.now() });
    }
    if (scheduler.news.length) {
      bus.sendTo(id, { type: 'news', items: scheduler.latestNews(20), at: Date.now() });
    }
    if (scheduler.calendar.length) {
      bus.sendTo(id, { type: 'calendar', events: scheduler.calendar, at: Date.now() });
    }
  });

  /** 不断线更新订阅（改自选/切聚焦时用，避免重建 SSE）。id 取自 hello 事件里的 streamId。 */
  router.post('/stream/:id/subscribe', (req, res) => {
    const body = req.body as { codes?: unknown; focus?: unknown } | undefined;
    // 漏传和清空是两回事：请求体丢了的话，照着空的改会让页面从此收不到报价
    if (body?.codes === undefined) throw badRequest('缺少 codes；要清空订阅请传空数组');
    const codes = parseCodes(body.codes);
    const focus = parseCodes(body.focus, 1)[0] ?? null;
    if (!bus.update(req.params.id, codes, focus)) {
      return res.status(404).json({ ok: false, error: { kind: 'not_found', message: '连接已断开，请重新建立' } });
    }
    if (focus) scheduler.openChart(focus, () => guard(req));
    void scheduler.openQuotes(visitorOf(req), codes, () => guard(req));
    backfill(req.params.id, codes, focus);
    res.json({ ok: true });
  });

  return router;
}
