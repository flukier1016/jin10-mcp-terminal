import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import { TtlCache } from '../core/cache.js';
import { VisitorLimiter } from '../core/limiter.js';
import { DIMENSIONS, type ResearchMatrix } from '../matrix/store.js';
import { HttpError, flagOf, guardWith, intOf, keywordOf, notFound, ok, oneOf } from './http.js';

/** 智堡 Matrix 只读 API；默认不向公网返回缓存的完整正文，也不返回同步过程中的内部报错。 */
export function createMatrixRouter(
  matrix: ResearchMatrix | null,
  options: { publicContent: boolean; adminToken: string },
): Router {
  const router = Router();
  if (!matrix) {
    router.use(() => {
      throw new HttpError(503, 'unavailable', '研究矩阵的数据库暂时打不开，行情功能不受影响');
    });
    return router;
  }
  const isAdmin = (req: Request) => authorized(req.headers.authorization, options.adminToken);
  /** 只给管理员看的结果不能留在公共缓存里。 */
  const cacheable = (req: Request, seconds: number) => (isAdmin(req) ? 'private, no-store' : `public, max-age=${seconds}`);
  // 查库时整个进程都在等。库大了一次要几十毫秒，不限速的话，一个人不停地搜就能拖慢所有人的行情
  const guard = guardWith(new VisitorLimiter({ perDay: Infinity, burst: 30, refillMs: 500 }));
  // 汇总要扫全库，谁来看都一样：浏览器能缓存多久，这边就多久才重算一次
  const totals = new TtlCache();
  const shared = <T>(key: string, seconds: number, load: () => T) => totals.wrap(key, seconds * 1_000, async () => load());

  router.get('/stats', async (req, res) => {
    const stats = isAdmin(req) ? matrix.stats() : await shared('stats', 15, () => matrix.stats());
    res.setHeader('Cache-Control', cacheable(req, 15));
    if (isAdmin(req)) return res.json(ok(stats));
    const { sync, lastRun, ...counts } = stats;
    return res.json(
      ok({
        ...counts,
        sync: sync.map(({ lastError, ...state }) => ({ ...state, failed: lastError !== null })),
        lastRun: lastRun && {
          id: lastRun.id,
          startedAt: lastRun.startedAt,
          finishedAt: lastRun.finishedAt,
          status: lastRun.status,
        },
      }),
    );
  });

  router.get('/facets', async (req, res) => {
    const dimension = oneOf(req.query.dimension, ['', ...DIMENSIONS], '', 'dimension') || undefined;
    const limit = intOf(req.query.limit, 40, 1, 200);
    const all = await shared(`facets:${dimension ?? ''}`, 30, () => matrix.facets(dimension, 200));
    const listed = new Map<string, number>();
    const facets = all.filter((facet) => {
      const rank = (listed.get(facet.dimension) ?? 0) + 1;
      listed.set(facet.dimension, rank);
      return rank <= limit;
    });
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json(ok(facets));
  });

  router.get('/grid', async (req, res) => {
    const row = oneOf(req.query.row, DIMENSIONS, 'topic', 'row');
    const column = oneOf(req.query.column, DIMENSIONS, 'stance', 'column');
    const cells = await shared(`grid:${row}:${column}`, 30, () => matrix.grid(row, column));
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json(ok({ row, column, cells }));
  });

  router.get('/search', (req, res) => {
    if (!isAdmin(req)) guard(req);
    const data = matrix.search({
      query: keywordOf(req.query.q),
      includeContent: options.publicContent || isAdmin(req),
      kind: keywordOf(req.query.kind),
      category: keywordOf(req.query.category),
      topic: keywordOf(req.query.topic),
      company: keywordOf(req.query.company),
      stance: keywordOf(req.query.stance),
      horizon: keywordOf(req.query.horizon),
      region: keywordOf(req.query.region),
      limit: intOf(req.query.limit, 30, 1, 100),
      // 上限只防离谱的数字。定得比库还小，翻到那里就会一直重复同一页
      offset: intOf(req.query.offset, 0, 0, 10_000_000),
    });
    res.setHeader('Cache-Control', cacheable(req, 15));
    res.json(ok(data));
  });

  router.get('/document/:docKey', (req, res) => {
    const wantsContent = flagOf(req.query.content);
    if (wantsContent && !isAdmin(req) && !options.publicContent) {
      throw new HttpError(403, 'forbidden', '完整正文未公开；请使用 MATRIX_ADMIN_TOKEN');
    }
    const document = matrix.getDocument(String(req.params.docKey), wantsContent);
    if (!document) throw notFound('文档不存在');
    res.setHeader('Cache-Control', wantsContent ? 'private, no-store' : cacheable(req, 30));
    res.json(ok(document));
  });

  return router;
}

function authorized(header: string | undefined, token: string): boolean {
  if (!token || !header?.startsWith('Bearer ')) return false;
  // 先各自取摘要再比，长度不同时也不会提前返回
  const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(digest(header.slice('Bearer '.length)), digest(token));
}
