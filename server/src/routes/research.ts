import { Router, type Request } from 'express';
import { CATEGORY_LABEL, WISBURG_TOOLS, type ListArgs, type ReportCategory, type WisburgService } from '../mcp/wisburg.js';
import { TtlCache } from '../core/cache.js';
import type { QuotaLedger } from '../core/quota.js';
import { badRequest, cursorOf, intOf, keywordOf, ok, type Guard } from './http.js';

const TTL = { list: 90_000, search: 5 * 60_000, detail: 30 * 60_000 } as const;
const CATEGORIES = Object.keys(CATEGORY_LABEL) as ReportCategory[];

/** 智堡研究路由。列表/详情都过缓存，同一页在窗口内只打一次真实调用。 */
export function createResearchRouter(wisburg: WisburgService, ledger: QuotaLedger, guard: Guard): Router {
  const router = Router();
  const cache = new TtlCache();

  /** 缓存里没有才真的调用，也只有这时才算访客的一次额度。 */
  const cached = <T>(req: Request, key: string, ttl: number, load: () => Promise<T>): Promise<T> =>
    cache.wrap(key, ttl, async () => {
      guard(req);
      return load();
    });

  const list = (name: string, load: (args: ListArgs) => Promise<unknown>) => async (req: Request) => {
    const args = listArgs(req);
    return cached(req, `${name}:${JSON.stringify(args)}`, args.query ? TTL.search : TTL.list, () => load(args));
  };

  router.get('/meta', (_req, res) => {
    res.json(
      ok({
        categories: CATEGORIES.map((c) => ({ key: c, label: CATEGORY_LABEL[c] })),
        quota: ledger.snapshot(WISBURG_TOOLS.map((tool) => ({ tool, intervalMs: 0 }))),
      }),
    );
  });

  const feeds = {
    feed: list('feed', (args) => wisburg.listFeed(args)),
    daily: list('daily', (args) => wisburg.listMarketDaily(args)),
    articles: list('articles', (args) => wisburg.listArticles(args)),
    images: list('images', (args) => wisburg.listImages(args)),
  };
  for (const [name, load] of Object.entries(feeds)) {
    router.get(`/${name}`, async (req, res) => {
      res.json(ok(await load(req)));
    });
  }

  router.get('/reports/:category', async (req, res) => {
    const category = categoryOf(req.params.category);
    const load = list(`reports:${category}`, (args) => wisburg.listReports(category, args));
    res.json(ok(await load(req)));
  });

  router.get('/report/:category/:id', async (req, res) => {
    const category = categoryOf(req.params.category);
    const id = numericId(req.params.id);
    res.json(ok(await cached(req, `detail:${category}:${id}`, TTL.detail, () => wisburg.getReport(id, category))));
  });

  router.get('/article/:id', async (req, res) => {
    const id = numericId(req.params.id);
    res.json(ok(await cached(req, `article:${id}`, TTL.detail, () => wisburg.getArticle(id))));
  });

  return router;
}

function listArgs(req: Request): ListArgs {
  const after = cursorOf(req.query.after);
  const query = keywordOf(req.query.query);
  const startTime = timeOf(req.query.startTime);
  const endTime = timeOf(req.query.endTime);
  return {
    first: intOf(req.query.first, 20, 1, 100),
    ...(after ? { after } : {}),
    ...(query ? { query } : {}),
    ...(startTime ? { startTime } : {}),
    ...(endTime ? { endTime } : {}),
  };
}

function categoryOf(raw: string): ReportCategory {
  if (!CATEGORIES.includes(raw as ReportCategory)) throw badRequest('没有这个研报分类');
  return raw as ReportCategory;
}

/** 智堡的编号都是数字；别的写法会被转成 NaN 发出去，白花一次额度。 */
function numericId(raw: string): string {
  if (!/^\d{1,15}$/.test(raw)) throw badRequest('编号格式不正确');
  return String(Number(raw));
}

function timeOf(raw: unknown): string {
  const text = keywordOf(raw, 40);
  if (text && !/^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text)) throw badRequest('时间格式不正确');
  return text;
}
