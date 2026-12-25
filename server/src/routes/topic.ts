import { Router, type Request } from 'express';
import type { Jin10Service } from '../mcp/jin10.js';
import type { WisburgService } from '../mcp/wisburg.js';
import type { Scheduler } from '../core/scheduler.js';
import { TtlCache } from '../core/cache.js';
import { flashKey } from '../core/feed.js';
import { parseTime } from '../core/time.js';
import {
  TOPICS,
  TOPIC_BY_KEY,
  TOPIC_GROUP_LABEL,
  buildCompanyFacets,
  extractCompanies,
  type CompanyFacet,
} from '../core/topics.js';
import { charged, keywordOf, notFound, ok, type Guard } from './http.js';

/** 合并时间线里的一条，来源用 source 区分。 */
interface TimelineItem {
  id: string;
  source: 'wisburg' | 'jin10';
  kind: 'report' | 'company' | 'feed' | 'article' | 'flash' | 'news';
  kindLabel: string;
  title: string;
  summary?: string;
  time: string;
  ts: number;
  url?: string;
  /** 智堡详情需要 category 才能取 */
  category?: string;
  companies?: string[];
}

const KIND_LABEL: Record<TimelineItem['kind'], string> = {
  report: '投行研报',
  company: '企业研究',
  feed: '投研资讯',
  article: '深度文章',
  flash: '金十快讯',
  news: '金十资讯',
};

const TTL = {
  topic: 5 * 60_000,
  companies: 10 * 60_000,
  /** 有来源没取到时只短暂复用，好让它尽快补上。 */
  partial: 30_000,
} as const;

interface Timeline {
  items: TimelineItem[];
  counts: Record<string, number>;
  /** 这次没取到的来源，如实告诉页面，免得把“没取到”看成“没有消息”。 */
  missing: string[];
}

/**
 * 主题工作台。
 *
 * 一次请求把智堡（研报/企业研究/资讯流）与金十（快讯/资讯）按同一关键词
 * 并发搜索，合并成一条按时间倒序的时间线 —— 研究观点和盘面消息放在一起看，
 * 而不是在两个页面之间来回切。
 *
 * 缓存模式只调用金十；实时研究开启时才追加智堡 3 路搜索。结果缓存 5 分钟。
 */
export function createTopicRouter(
  jin10: Jin10Service,
  wisburg: WisburgService | null,
  scheduler: Scheduler,
  guard: Guard,
): Router {
  const router = Router();
  const cache = new TtlCache();

  /** 同一个词只搜一次；残缺的结果缩短有效期。 */
  const cached = async <T extends { missing: string[] }>(req: Request, key: string, ttl: number, load: () => Promise<T>) => {
    const data = await cache.wrap(key, ttl, async () => {
      const fresh = await charged(guard, req, load);
      return { ...fresh, at: Date.now() };
    });
    if (data.missing.length && Date.now() - data.at < TTL.partial) cache.set(key, data, TTL.partial - (Date.now() - data.at));
    return data;
  };

  router.get('/topics', (_req, res) => {
    res.json(
      ok({
        groups: TOPIC_GROUP_LABEL,
        topics: TOPICS.map((t) => ({
          key: t.key,
          label: t.label,
          group: t.group,
          keyword: t.keywords[0],
          ...(t.code ? { code: t.code } : {}),
        })),
        wisburg: wisburg !== null,
      }),
    );
  });

  /** 单个主题的合并时间线。也支持 ?q= 直接搜任意关键词（公司维度复用这条）。 */
  router.get('/topic/:key', async (req, res) => {
    // 自己给了关键词，就和路径上的主题无关了，别把那个主题的名字和报价配上去
    const custom = keywordOf(req.query.q);
    const topic = custom ? undefined : TOPIC_BY_KEY.get(req.params.key);
    if (!topic && !custom) throw notFound('没有这个主题');
    const keyword = custom || topic!.keywords[0]!;

    const { items, counts, missing } = await cached(req, `topic:${keyword.toLowerCase()}`, TTL.topic, () =>
      gather(jin10, wisburg, keyword),
    );

    // 报价不进缓存，始终取调度器里的最新快照
    const code = topic?.code;
    const quote = code ? scheduler.quotes.get(code) : undefined;
    res.json(
      ok({
        key: req.params.key,
        keyword,
        label: topic?.label ?? custom,
        ...(code ? { code } : {}),
        items,
        counts,
        missing,
        quote: quote ? { ...quote.quote, _at: quote.at } : null,
      }),
    );
  });

  /** 公司分面：从最近的企业研究 + 电话会纪要标题里抽取并按频次排序。 */
  router.get('/companies', async (req, res) => {
    if (!wisburg) return res.json(ok({ scanned: 0, facets: [], missing: [] }));
    const { scanned, facets, missing } = await cached(req, 'companies', TTL.companies, () => scanCompanies(wisburg));
    return res.json(ok({ scanned, facets, missing }));
  });

  return router;
}

/** 几个来源并发取，个别失败就用剩下的；全都失败才算失败，把原因抛给错误出口。 */
async function settle<T>(sources: Array<[name: string, work: Promise<T[]>]>): Promise<{ values: T[]; missing: string[] }> {
  const settled = await Promise.allSettled(sources.map(([, work]) => work));
  const values: T[] = [];
  const missing: string[] = [];
  let reason: unknown;
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') values.push(...result.value);
    else {
      missing.push(sources[i]![0]);
      reason ??= result.reason;
    }
  });
  if (missing.length === sources.length) throw reason;
  return { values, missing };
}

async function scanCompanies(
  wisburg: WisburgService,
): Promise<{ scanned: number; facets: CompanyFacet[]; missing: string[] }> {
  const titles = async (category: 'company' | 'ec', first: number) =>
    (await wisburg.listReports(category, { first })).items.map((i) => ({ ...i, category }));
  const { values, missing } = await settle([
    ['企业研究', titles('company', 60)],
    ['电话会纪要', titles('ec', 40)],
  ]);
  // 只出现一次且没进词典的候选噪声大，压到后面但不丢
  return { scanned: values.length, facets: buildCompanyFacets(values).slice(0, 60), missing };
}

/** 最多五路并发搜索，合并成一条时间线。 */
async function gather(jin10: Jin10Service, wisburg: WisburgService | null, keyword: string): Promise<Timeline> {
  const stamp = (time: string) => parseTime(time) || 0;

  const flash = async (): Promise<TimelineItem[]> =>
    (await jin10.searchFlash(keyword)).items.slice(0, 25).map((f) => ({
      id: flashKey(f),
      source: 'jin10',
      kind: 'flash',
      kindLabel: KIND_LABEL.flash,
      title: f.content,
      time: f.time,
      ts: stamp(f.time),
      url: f.url,
    }));

  const news = async (): Promise<TimelineItem[]> =>
    (await jin10.searchNews(keyword)).items.slice(0, 12).map((n) => ({
      id: n.id,
      source: 'jin10',
      kind: 'news',
      kindLabel: KIND_LABEL.news,
      title: n.title,
      ...(n.introduction ? { summary: n.introduction } : {}),
      time: n.time,
      ts: stamp(n.time),
      url: n.url,
    }));

  const research = async (
    kind: 'report' | 'company' | 'feed',
    category: 'ib' | 'company',
    work: Promise<{ items: Array<{ id: string; title: string; time: string; summary?: string }> }>,
  ): Promise<TimelineItem[]> =>
    (await work).items.slice(0, 15).map((i) => ({
      id: i.id,
      source: 'wisburg',
      kind,
      kindLabel: KIND_LABEL[kind],
      title: i.title,
      ...(i.summary ? { summary: i.summary } : {}),
      time: i.time,
      ts: stamp(i.time),
      category,
      companies: extractCompanies(i.title, kind === 'company'),
    }));

  const args = { first: 15, query: keyword };
  const { values, missing } = await settle([
    [KIND_LABEL.flash, flash()],
    [KIND_LABEL.news, news()],
    ...(wisburg
      ? ([
          [KIND_LABEL.report, research('report', 'ib', wisburg.listReports('ib', args))],
          [KIND_LABEL.company, research('company', 'company', wisburg.listReports('company', args))],
          [KIND_LABEL.feed, research('feed', 'ib', wisburg.listFeed(args))],
        ] as Array<[string, Promise<TimelineItem[]>]>)
      : []),
  ]);

  // 同一条内容可能同时出现在资讯流与投行研报里，编号和标题都一样；只看编号的话，两个分类里恰好同号的会丢掉一篇
  const unique = new Map<string, TimelineItem>();
  for (const item of values) {
    const key = `${item.source}:${item.id}:${item.title}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  const items = [...unique.values()].sort((a, b) => b.ts - a.ts);
  const counts: Record<string, number> = {};
  for (const { kind } of items) counts[kind] = (counts[kind] ?? 0) + 1;
  return { items, counts, missing };
}
