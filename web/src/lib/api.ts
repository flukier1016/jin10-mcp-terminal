import type { CalendarEvent, FlashItem, KlineSeries, NewsDetail, NewsItem, Paged, Quote, QuoteCode } from '../types';
import { apiUrl } from './runtime';

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: { kind?: string; tool?: string; message: string };
}

export class ApiError extends Error {
  readonly kind: string;
  constructor(message: string, kind = 'unknown') {
    super(message);
    this.kind = kind;
  }
}

/** 服务端等上游最多二十来秒，再久多半是线路断了，却没人告诉页面。 */
const TIMEOUT_MS = 25_000;
/** 主题、公司和导出背后要连着问好几处，放宽些。 */
const SLOW_MS = 60_000;

/** 发请求并读完正文，两步一起算时间。 */
async function send<T>(
  path: string,
  init: RequestInit,
  read: (res: Response) => Promise<T>,
  limit = TIMEOUT_MS,
): Promise<T> {
  const ac = new AbortController();
  const cancel = () => ac.abort();
  if (init.signal?.aborted) cancel();
  init.signal?.addEventListener('abort', cancel);
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    cancel();
  }, limit);
  try {
    return await read(await fetch(apiUrl(path), { ...init, signal: ac.signal }));
  } catch (error) {
    throw late ? new ApiError('等了太久没有回应，请稍后重试', 'timeout') : error;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', cancel);
  }
}

async function unwrap<T>(res: Response): Promise<T> {
  let body: Envelope<T>;
  try {
    body = (await res.json()) as Envelope<T>;
  } catch {
    throw new ApiError(`响应解析失败 (HTTP ${res.status})`, 'parse');
  }
  if (!res.ok || !body.ok) {
    throw new ApiError(body.error?.message ?? `请求失败 (HTTP ${res.status})`, body.error?.kind ?? 'http');
  }
  return body.data as T;
}

const get = <T>(path: string, signal?: AbortSignal, limit?: number): Promise<T> =>
  send<T>(path, { signal, headers: { Accept: 'application/json' } }, unwrap, limit);

const q = (params: Record<string, string | number | undefined>): string => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
};

export const api = {
  codes: (signal?: AbortSignal) => get<QuoteCode[]>('/codes', signal),
  quotes: (codes: string[], signal?: AbortSignal) => get<Quote[]>(`/quotes${q({ codes: codes.join(',') })}`, signal),
  kline: (code: string, count = 100, signal?: AbortSignal) =>
    get<KlineSeries>(`/kline/${encodeURIComponent(code)}${q({ count })}`, signal),

  flash: (cursor?: string, signal?: AbortSignal) => get<Paged<FlashItem>>(`/flash${q({ cursor })}`, signal),
  searchFlash: (keyword: string, signal?: AbortSignal) => get<Paged<FlashItem>>(`/flash/search${q({ keyword })}`, signal),

  news: (cursor?: string, signal?: AbortSignal) => get<Paged<NewsItem>>(`/news${q({ cursor })}`, signal),
  searchNews: (keyword: string, cursor?: string, signal?: AbortSignal) =>
    get<Paged<NewsItem>>(`/news/search${q({ keyword, cursor })}`, signal),
  newsDetail: (id: string, signal?: AbortSignal) => get<NewsDetail>(`/news/${encodeURIComponent(id)}`, signal),

  calendar: (signal?: AbortSignal) => get<CalendarEvent[]>('/calendar', signal),

  universe: (signal?: AbortSignal) => get<UniverseMeta>('/universe', signal),
};

// ── 导出 ───────────────────────────────────────────────────────

/** 服务端起的文件名，中文写在 filename* 里。前后端分开部署时浏览器可能不给看这个头，返回 undefined。 */
function fileName(disposition: string | null): string | undefined {
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition ?? '')?.[1];
  try {
    if (encoded) return decodeURIComponent(encoded);
  } catch {
    /* 编码写坏了就用下面那个 */
  }
  return /filename="([^"]+)"/i.exec(disposition ?? '')?.[1];
}

/** 取回一份报告，由页面自己存成文件。没取到时服务端回的是说明原因的 JSON，和别的接口一样读。 */
export const report = (query: URLSearchParams): Promise<{ blob: Blob; name?: string }> =>
  send(
    `/report?${query}`,
    {},
    async (res) =>
      res.ok ? { blob: await res.blob(), name: fileName(res.headers.get('Content-Disposition')) } : unwrap(res),
    SLOW_MS,
  );

// ── 智堡 Wisburg 研究 ───────────────────────────────────────────

export interface WisburgItem {
  id: string;
  title: string;
  time: string;
  summary?: string;
  image?: string;
  category?: string;
}

export interface WisburgPage {
  items: WisburgItem[];
  next_cursor: string | null;
  has_more: boolean;
  total?: number;
}

export interface WisburgDetail {
  id: string;
  title: string;
  time: string;
  content: string;
  url?: string;
  fields: Record<string, string>;
}

export interface Coverage {
  scope: 'core' | 'full';
  codes: number;
  coreCodes: number;
  /** 核心锚品种的刷新周期 */
  coreCycleMs: number;
  /** 长尾品种的刷新周期 */
  cycleMs: number;
  quoteIntervalMs: number;
  klineIntervalMs: number;
  dailyCalls: number;
  /** 正在被人看图表的品种数。K 线要占额度，看的人多，总览就刷新得慢一些；旧版服务端没有。 */
  charts?: number;
}

export interface UniverseMeta {
  instruments: Array<{ code: string; label: string; region: string; asset: string; weight?: number }>;
  core: string[];
  regions: Record<string, string>;
  assets: Record<string, string>;
  coverage: Coverage;
  sources: { jin10: boolean; wisburg: boolean; demo?: boolean };
}

/** 切换服务端覆盖范围（core = 9 品种 5 分钟；full = 33 品种）。 */
export const setScope = (scope: 'core' | 'full'): Promise<Coverage> =>
  send(
    '/scope',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope }) },
    unwrap<Coverage>,
  );

export interface ResearchMeta {
  categories: Array<{ key: string; label: string }>;
  quota: { day: string; resetInMs: number; tools: Array<{ tool: string; used: number; limit: number; remaining: number }> };
}

// ── 主题工作台 ─────────────────────────────────────────────────

export interface TopicDef {
  key: string;
  label: string;
  group: string;
  keyword: string;
  code?: string;
}

export interface TimelineItem {
  id: string;
  source: 'wisburg' | 'jin10';
  kind: 'report' | 'company' | 'feed' | 'article' | 'flash' | 'news';
  kindLabel: string;
  title: string;
  summary?: string;
  time: string;
  ts: number;
  url?: string;
  category?: string;
  companies?: string[];
}

export interface TopicFeed {
  key: string;
  keyword: string;
  label: string;
  code?: string;
  items: TimelineItem[];
  counts: Record<string, number>;
  /** 这次没取到的来源，已经是中文名。 */
  missing?: string[];
  quote: (Quote & { _at: number }) | null;
}

export interface CompanyFacet {
  name: string;
  count: number;
  refs: Array<{ id: string; title: string; time: string; category: string }>;
}

export const topics = {
  list: (signal?: AbortSignal) =>
    get<{ groups: Record<string, string>; topics: TopicDef[]; wisburg: boolean }>('/topics', signal),
  feed: (key: string, customQuery?: string, signal?: AbortSignal) =>
    get<TopicFeed>(`/topic/${encodeURIComponent(key)}${q({ q: customQuery })}`, signal, SLOW_MS),
  companies: (signal?: AbortSignal) =>
    get<{ scanned: number; facets: CompanyFacet[]; missing?: string[] }>('/companies', signal, SLOW_MS),
};

const listQ = (o: { first?: number; after?: string; query?: string }) =>
  q({ first: o.first, after: o.after, query: o.query });

export const research = {
  meta: (signal?: AbortSignal) => get<ResearchMeta>('/research/meta', signal),
  feed: (o: { first?: number; after?: string; query?: string } = {}, signal?: AbortSignal) =>
    get<WisburgPage>(`/research/feed${listQ(o)}`, signal),
  daily: (o: { first?: number; after?: string; query?: string } = {}, signal?: AbortSignal) =>
    get<WisburgPage>(`/research/daily${listQ(o)}`, signal),
  articles: (o: { first?: number; after?: string; query?: string } = {}, signal?: AbortSignal) =>
    get<WisburgPage>(`/research/articles${listQ(o)}`, signal),
  images: (o: { first?: number; after?: string; query?: string } = {}, signal?: AbortSignal) =>
    get<WisburgPage>(`/research/images${listQ(o)}`, signal),
  reports: (category: string, o: { first?: number; after?: string; query?: string } = {}, signal?: AbortSignal) =>
    get<WisburgPage>(`/research/reports/${category}${listQ(o)}`, signal),
  report: (category: string, id: string, signal?: AbortSignal) =>
    get<WisburgDetail>(`/research/report/${category}/${encodeURIComponent(id)}`, signal),
  article: (id: string, signal?: AbortSignal) => get<WisburgDetail>(`/research/article/${encodeURIComponent(id)}`, signal),
};

// ── 智堡本地研究 Matrix ────────────────────────────────────────

export interface MatrixTag {
  dimension: string;
  value: string;
  score: number;
}

export interface MatrixDocument {
  docKey: string;
  kind: string;
  category: string;
  externalId: string;
  title: string;
  publishedAt: string;
  summary: string;
  conclusion: string;
  image: string;
  url: string;
  detailStatus: string;
  charCount: number;
  fetchedAt: number;
  updatedAt: number;
  fields?: Record<string, string>;
  tags: MatrixTag[];
}

export interface MatrixStats {
  documents: number;
  complete: number;
  characters: number;
  oldest: string | null;
  newest: string | null;
  databaseBytes: number;
  byKind: Array<{ key: string; count: number }>;
  byCategory: Array<{ key: string; count: number }>;
  sync: Array<{
    source: string;
    cursor: string | null;
    completed: number;
    pages: number;
    items: number;
    calls: number;
    lastSyncedAt: number;
    /** 最近一次同步这一类时出了错。 */
    failed?: boolean;
  }>;
  lastRun: {
    id: number;
    startedAt: number;
    finishedAt: number | null;
    status: string;
  } | null;
}

export interface MatrixFacet {
  dimension: string;
  value: string;
  count: number;
}

export interface MatrixGrid {
  row: string;
  column: string;
  cells: Array<{ row: string; column: string; count: number }>;
}

export const matrix = {
  stats: (signal?: AbortSignal) => get<MatrixStats>('/matrix/stats', signal),
  facets: (dimension?: string, signal?: AbortSignal) =>
    get<MatrixFacet[]>(`/matrix/facets${q({ dimension })}`, signal),
  grid: (row = 'topic', column = 'stance', signal?: AbortSignal) =>
    get<MatrixGrid>(`/matrix/grid${q({ row, column })}`, signal),
  search: (
    options: {
      q?: string;
      kind?: string;
      category?: string;
      topic?: string;
      company?: string;
      stance?: string;
      horizon?: string;
      region?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal,
  ) => get<{ items: MatrixDocument[]; total: number }>(`/matrix/search${q(options)}`, signal),
  document: (docKey: string, signal?: AbortSignal) =>
    get<MatrixDocument>(`/matrix/document/${encodeURIComponent(docKey)}`, signal),
};
