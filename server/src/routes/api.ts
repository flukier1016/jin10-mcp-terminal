import { Router, type Request } from 'express';
import type { Jin10Service } from '../mcp/jin10.js';
import type { Scheduler } from '../core/scheduler.js';
import { TtlCache } from '../core/cache.js';
import { ASSET_LABEL, CORE_CODES, REGION_LABEL, UNIVERSE, parseCodes } from '../core/universe.js';
import { config } from '../config.js';
import { HttpError, badRequest, charged, cursorOf, idOf, intOf, keywordOf, ok, oneOf, visitorOf, type Guard } from './http.js';

/** 按需接口的缓存时长 —— 直接决定同样的浏览行为要烧掉多少额度。 */
const TTL = {
  kline: 20_000,
  search: 60_000,
  newsDetail: 10 * 60_000,
  newsPage: 45_000,
  flashPage: 15_000,
  calendar: 5 * 60_000,
} as const;

const ON_DEMAND = { onDemand: true } as const;

export interface ApiDeps {
  jin10: Jin10Service;
  scheduler: Scheduler;
  guard: Guard;
  /** 智堡实时研究、本地研究矩阵是否可用。 */
  wisburg: boolean;
  matrix: boolean;
}

export function createApiRouter({ jin10, scheduler, guard, wisburg, matrix }: ApiDeps): Router {
  const router = Router();
  const cache = new TtlCache();

  /** 缓存里没有才真的调用，也只有这时才算访客的一次额度。 */
  const cached = <T>(req: Request, key: string, ttl: number, load: () => Promise<T>): Promise<T> =>
    cache.wrap(key, ttl, () => charged(guard, req, load));

  /** 上游断了服务本身仍是活的，页面照样能打开，所以始终返回 200，连接情况写在 upstream 里。 */
  router.get('/health', (_req, res) => {
    const { clients, lastError, quotaPersistence, upstream } = scheduler.status;
    res.json(
      ok({
        status: 'ok',
        upstream: upstream.mcp,
        matrix: matrix ? 'ok' : 'unavailable',
        clients,
        lastError,
        quotaPersistence,
        uptime: Math.round(process.uptime()),
      }),
    );
  });

  router.get('/config', (_req, res) => {
    res.json(
      ok({
        mode: config.demoMode ? 'demo' : 'live',
        watchlist: config.watchlist,
        sustainHours: config.quota.sustainHours,
        quotaPersistence: scheduler.status.quotaPersistence,
      }),
    );
  });

  /** 总览宇宙的分类元数据，前端据此做地区/品种汇总。 */
  router.get('/universe', (_req, res) => {
    res.json(
      ok({
        instruments: UNIVERSE,
        core: CORE_CODES,
        regions: REGION_LABEL,
        assets: ASSET_LABEL,
        coverage: scheduler.coverage(),
        watchlist: config.watchlist,
        sources: { jin10: !config.demoMode, wisburg, demo: config.demoMode },
      }),
    );
  });

  /**
   * 临时切换覆盖范围，只有一个人开着页面时才行，见 setScope。
   * core = 只盯核心 9 品种，每个约 5 分钟刷新（24/7 额度下的理论上限）
   * full = 覆盖全部 33 品种，核心更快、长尾更慢
   */
  router.post('/scope', (req, res) => {
    const scope = oneOf((req.body as { scope?: unknown } | undefined)?.scope, ['', 'core', 'full'], '', 'scope');
    if (!scope) throw badRequest('scope 只能是 core、full');
    const refused = scheduler.setScope(scope, visitorOf(req));
    if (refused) throw new HttpError(409, 'conflict', refused);
    res.json(ok(scheduler.coverage()));
  });

  router.get('/quota', (_req, res) => {
    res.json(ok(scheduler.quotaSnapshot()));
  });

  /** 品种列表。取列表不花额度，但只由调度器去取：上游读不出来时，谁来问一次就往上游打一次的话，等于替人放大请求。 */
  router.get('/codes', (_req, res) => {
    if (!scheduler.codes.length) throw new HttpError(503, 'upstream', '品种列表还没取到，稍后再试', 15);
    res.json(ok(scheduler.codes));
  });

  /** 行情快照：优先返回调度器的推送缓存，避免重复调用。个别品种取不到就少返回几个，全都取不到才报错。 */
  router.get('/quotes', async (req, res) => {
    const asked = parseCodes(req.query.codes);
    if (req.query.codes && !asked.length) throw badRequest('品种代码格式不正确');
    const codes = asked.length ? asked.filter((code) => scheduler.known(code)) : config.watchlist;
    if (!codes.length) throw unknownCode(asked);
    const settled = await Promise.allSettled(codes.map((code) => scheduler.quote(code, () => guard(req))));
    const snaps = settled.flatMap((r) => (r.status === 'fulfilled' ? [{ ...r.value.quote, _at: r.value.at }] : []));
    if (!snaps.length) throw (settled[0] as PromiseRejectedResult).reason;
    res.json(ok(snaps));
  });

  router.get('/kline/:code', async (req, res) => {
    const code = parseCodes(req.params.code, 1)[0];
    if (!code) throw badRequest('品种代码格式不正确');
    if (!scheduler.known(code)) throw unknownCode([code]);
    const count = intOf(req.query.count, 100, 1, 100);
    // 分钟线按整分钟对齐，同一分钟内的请求共用一份
    const before = Math.floor(intOf(req.query.time, 0, 0, 4_102_444_800) / 60) * 60;
    if (!before) {
      const { name, bars, at } = await scheduler.kline(code, () => guard(req));
      return res.json(ok({ code, name, klines: bars.slice(-count), _at: at }));
    }
    // 取 2 根还是 100 根都只算一次调用，所以一律取满再截
    const data = await cached(req, `kline:${code}:${before}`, TTL.kline, () =>
      jin10.getKline(code, { count: 100, time: before }, ON_DEMAND),
    );
    return res.json(ok({ ...data, klines: data.klines.slice(-count) }));
  });

  /** 快讯列表。首屏和最近几百条都直接吃调度器缓冲，翻到缓冲之外才花额度。 */
  router.get('/flash', async (req, res) => {
    const cursor = cursorOf(req.query.cursor);
    if (!cursor && scheduler.flashes.length) return res.json(ok(liveHead(scheduler.latestFlash(30))));
    const local = scheduler.olderFlash(timestampOf(cursor));
    if (local) return res.json(ok(livePage(local)));
    const load = () => jin10.listFlash(cursor, ON_DEMAND);
    return res.json(ok(await cached(req, `flash:${cursor ?? ''}`, TTL.flashPage, load)));
  });

  router.get('/flash/search', async (req, res) => {
    const keyword = requiredKeyword(req);
    res.json(ok(await cached(req, `sflash:${keyword}`, TTL.search, () => jin10.searchFlash(keyword))));
  });

  router.get('/news', async (req, res) => {
    const cursor = cursorOf(req.query.cursor);
    if (!cursor && scheduler.news.length) return res.json(ok(liveHead(scheduler.latestNews(20))));
    const local = scheduler.olderNews(timestampOf(cursor));
    if (local) return res.json(ok(livePage(local)));
    const load = () => jin10.listNews(cursor, ON_DEMAND);
    return res.json(ok(await cached(req, `news:${cursor ?? ''}`, TTL.newsPage, load)));
  });

  router.get('/news/search', async (req, res) => {
    const keyword = requiredKeyword(req);
    const cursor = cursorOf(req.query.cursor);
    const load = () => jin10.searchNews(keyword, cursor);
    res.json(ok(await cached(req, `snews:${cursor ?? ''}:${keyword}`, TTL.search, load)));
  });

  router.get('/news/:id', async (req, res) => {
    const id = idOf(req.params.id);
    res.json(ok(await cached(req, `newsdetail:${id}`, TTL.newsDetail, () => jin10.getNews(id))));
  });

  router.get('/calendar', async (req, res) => {
    const events = scheduler.calendar.length
      ? scheduler.calendar
      : await cached(req, 'calendar', TTL.calendar, () => jin10.listCalendar(ON_DEMAND));
    res.json(ok(events));
  });

  return router;
}

const unknownCode = (codes: string[]): HttpError =>
  new HttpError(404, 'unknown_code', codes.length ? `没有这个品种：${codes.slice(0, 5).join('、')}` : '没有可用的品种');

function requiredKeyword(req: Request): string {
  const keyword = keywordOf(req.query.keyword);
  if (!keyword) throw badRequest('缺少 keyword');
  return keyword;
}

/** 前端翻第一页时用最后一条的毫秒时间戳当游标；别的写法是上游自己发的，只能原样还给上游。 */
const timestampOf = (cursor: string | undefined): number => (cursor && /^\d{13}$/.test(cursor) ? Number(cursor) : NaN);

const liveHead = <T>(items: T[]) => ({
  items,
  next_cursor: null,
  has_more: true,
  _live: true,
});

const livePage = <T>({ items, next }: { items: T[]; next: number }) => ({
  items,
  next_cursor: String(next),
  has_more: true,
  _live: true,
});
