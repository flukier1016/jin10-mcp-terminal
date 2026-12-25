import { McpRateLimitError, McpToolError, type ToolCallOptions } from './client.js';
import type { QuotaLedger } from '../core/quota.js';
import type {
  CalendarEvent,
  FlashItem,
  KlineBar,
  KlineSeries,
  NewsDetail,
  NewsItem,
  Paged,
  Quote,
  QuoteCode,
} from '../types.js';

/** 生产 MCP 客户端和本地演示客户端共同遵循的最小数据接口。 */
export interface Jin10Client {
  callTool<T>(name: string, args?: Record<string, unknown>, options?: ToolCallOptions): Promise<T>;
  readResource<T>(uri: string): Promise<T>;
}

/** 金十已验证可用的 8 个工具。 */
export const TOOLS = [
  'get_quote',
  'get_kline',
  'list_flash',
  'search_flash',
  'list_news',
  'search_news',
  'get_news',
  'list_calendar',
] as const;

export type Jin10Tool = (typeof TOOLS)[number];

/** 报错会显示在页面上，用人看得懂的名字。 */
const LABEL: Record<Jin10Tool, string> = {
  get_quote: '行情',
  get_kline: 'K 线',
  list_flash: '快讯',
  search_flash: '快讯搜索',
  list_news: '资讯',
  search_news: '资讯搜索',
  get_news: '资讯正文',
  list_calendar: '日历',
};

/** 调度器自己会定时轮询的工具；访客临时触发的调用在这些工具上只能用一部分额度。 */
const POLLED: ReadonlySet<Jin10Tool> = new Set(['get_quote', 'get_kline', 'list_flash', 'list_news', 'list_calendar']);

/** 一次取数的来由：onDemand 表示由某个访客的操作直接触发，而不是常驻轮询。 */
export interface FetchOptions {
  onDemand?: boolean;
}

/**
 * 金十数据的类型化门面。
 *
 * 每次 tools/call 都先过额度账本：本地额度耗尽直接拒绝（不浪费一次真实调用），
 * 服务端回限流则把该工具停一段时间。
 *
 * 上游数据在这里统一清洗一遍：缺字段、空值、乱序、重复都在进入缓存和推送之前处理掉，
 * 一条坏数据不应该让图表报错，更不应该让整个页面打不开。
 */
export class Jin10Service {
  constructor(
    private readonly mcp: Jin10Client,
    private readonly ledger: QuotaLedger,
  ) {}

  private async call(tool: Jin10Tool, args: Record<string, unknown>, options: FetchOptions = {}): Promise<unknown> {
    const onDemand = Boolean(options.onDemand) && POLLED.has(tool);
    if (!this.ledger.canSpend(tool, onDemand)) {
      throw new McpRateLimitError(
        tool,
        this.ledger.canSpend(tool)
          ? `留给手动查询的${LABEL[tool]}次数暂时用完了，过一阵再试；页面照常刷新`
          : `今天的${LABEL[tool]}次数用完了，最迟北京时间零点恢复`,
      );
    }
    const count = () => this.ledger.record(tool);
    count();
    try {
      const data = await this.mcp.callTool<unknown>(tool, args, { onResend: count, onUnsent: () => this.ledger.refund(tool) });
      this.ledger.markAvailable(tool);
      return data;
    } catch (err) {
      if (err instanceof McpRateLimitError) this.ledger.markExhausted(tool);
      throw err;
    }
  }

  /** 资源读取不计入工具限流。 */
  async quoteCodes(): Promise<QuoteCode[]> {
    const raw = await this.mcp.readResource<unknown>('quote://codes');
    return rowsOf('quote://codes', raw, 'items', ['code'])
      .map((c) => ({ code: str(c.code).toUpperCase(), name: str(c.name) || str(c.code) }))
      .filter((c) => c.code);
  }

  async getQuote(code: string, options?: FetchOptions): Promise<Quote> {
    const raw = record(await this.call('get_quote', { code }, options));
    if (!raw || !isPrice(raw.close)) throw new McpToolError('get_quote', `上游没有返回 ${code} 的有效报价`);
    return {
      // 以请求的代码为准：推送按代码过滤，上游大小写或别名不一致时会一条都发不出去
      code,
      name: str(raw.name) || code,
      time: str(raw.time),
      open: price(raw.open),
      close: price(raw.close),
      high: price(raw.high),
      low: price(raw.low),
      volume: Number(price(raw.volume)) || 0,
      ups_price: price(raw.ups_price),
      ups_percent: str(raw.ups_percent),
    };
  }

  /** K 线原始返回是时间倒序，这里统一成升序、每分钟一根，方便直接喂图表。 */
  async getKline(
    code: string,
    opts: { time?: number; count?: number } = {},
    options?: FetchOptions,
  ): Promise<KlineSeries> {
    const args: Record<string, unknown> = { code };
    if (opts.time !== undefined) args.time = opts.time;
    if (opts.count !== undefined) args.count = Math.min(100, Math.max(1, Math.trunc(opts.count)));
    const raw = record(await this.call('get_kline', args, options));
    if (!raw) throw new McpToolError('get_kline', `上游没有返回 ${code} 的 K 线`);

    // 图表库遇到重复时间或非数字价格会直接抛错，所以同一分钟只留一根；上游从新到旧排，先遇到的更新
    const byTime = new Map<number, KlineBar>();
    for (const b of rowsOf('get_kline', raw, 'klines', ['time'])) {
      const time = Number(b.time);
      if (!Number.isInteger(time) || time <= 0 || byTime.has(time)) continue;
      if (![b.open, b.high, b.low, b.close].every(isPrice)) continue;
      byTime.set(time, {
        time,
        open: price(b.open),
        high: price(b.high),
        low: price(b.low),
        close: price(b.close),
        volume: Number(price(b.volume)) || 0,
      });
    }
    return { code, name: str(raw.name) || code, klines: [...byTime.values()].sort((a, b) => a.time - b.time) };
  }

  async listFlash(cursor?: string, options?: FetchOptions): Promise<Paged<FlashItem>> {
    return pageOf('list_flash', await this.call('list_flash', cursor ? { cursor } : {}, options), FLASH_FIELDS, toFlash);
  }

  /** search_flash 最多 150 条且不支持翻页，服务端不返回分页字段时补齐。 */
  async searchFlash(keyword: string): Promise<Paged<FlashItem>> {
    return pageOf('search_flash', await this.call('search_flash', { keyword }), FLASH_FIELDS, toFlash);
  }

  async listNews(cursor?: string, options?: FetchOptions): Promise<Paged<NewsItem>> {
    return pageOf('list_news', await this.call('list_news', cursor ? { cursor } : {}, options), NEWS_FIELDS, toNews);
  }

  async searchNews(keyword: string, cursor?: string): Promise<Paged<NewsItem>> {
    return pageOf('search_news', await this.call('search_news', cursor ? { keyword, cursor } : { keyword }), NEWS_FIELDS, toNews);
  }

  async getNews(id: string): Promise<NewsDetail> {
    const raw = record(await this.call('get_news', { id }));
    const content = str(raw?.content);
    // 已经花了一次额度，只要有正文就给人看，缺标题不算取不到
    const item = raw && toNews({ ...raw, id: str(raw.id) || id, title: str(raw.title) || (content && '（无标题）') });
    if (!item) throw new McpToolError('get_news', '上游没有返回这篇资讯');
    return { ...item, content };
  }

  async listCalendar(options?: FetchOptions): Promise<CalendarEvent[]> {
    const raw = await this.call('list_calendar', {}, options);
    return rowsOf('list_calendar', raw, 'items', ['title'])
      .filter((e) => str(e.title))
      .map((e) => ({
        pub_time: str(e.pub_time),
        star: Math.min(5, Math.max(0, Math.trunc(Number(e.star)) || 0)),
        title: str(e.title),
        previous: figure(e.previous),
        consensus: figure(e.consensus),
        actual: figure(e.actual),
        revised: figure(e.revised),
        affect_txt: str(e.affect_txt),
      }));
  }
}

// ── 上游数据清洗 ────────────────────────────────────────────────

type Raw = Record<string, unknown>;

const record = (v: unknown): Raw | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : null);
const listOf = (v: unknown): Raw[] => (Array.isArray(v) ? v.map(record).filter((x) => x !== null) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
/** 日历数值：没公布是 null，空字符串也算没公布。 */
const figure = (v: unknown): string | null => str(v) || null;
/** 去掉千分位，后面才好当数字用。 */
const price = (v: unknown): string => str(v).replace(/,(?=\d{3}(?!\d))/g, '');
/** 恰好为 0 是上游没有数据时的占位；负数是真的出现过的（2020 年的原油）。 */
const isPrice = (v: unknown): boolean => Number.isFinite(Number(price(v))) && Number(price(v)) !== 0;

const FLASH_FIELDS = ['content', 'title'];
const NEWS_FIELDS = ['title'];

function toFlash(raw: Raw): FlashItem | null {
  const content = str(raw.content) || str(raw.title);
  if (!content) return null;
  const id = str(raw.id);
  const title = str(raw.title);
  return { ...(id ? { id } : {}), ...(title ? { title } : {}), content, time: str(raw.time), url: str(raw.url) };
}

function toNews(raw: Raw): NewsItem | null {
  const id = str(raw.id);
  const title = str(raw.title);
  if (!id || !title) return null;
  return { id, title, introduction: str(raw.introduction), time: str(raw.time), url: str(raw.url) };
}

/**
 * 取出列表：有的工具直接返回数组，有的装在 field 里。
 *
 * 有内容却不在约定的位置，或者一条都没有该有的字段（fields 里的任意一个），是上游换了格式，当成取不到：日志里有，
 * 页面也会说是哪一类。悄悄当成“没有内容”的话，额度照花，谁都看不出哪里不对。字段都在、只是空着的不算。
 */
function rowsOf(source: string, raw: unknown, field: string, fields: string[]): Raw[] {
  const body = Array.isArray(raw) ? { [field]: raw } : (record(raw) ?? {});
  const rows = listOf(body[field]);
  const moved = !(field in body) && Object.values(body).some((v) => Array.isArray(v) && v.length > 0);
  const renamed = rows.length > 0 && !rows.some((row) => fields.some((name) => name in row));
  if (moved || renamed) throw new McpToolError(source, '数据源返回的内容认不出来，可能换了格式');
  return rows;
}

/** 分页信封。没有游标就不能再翻，不管上游怎么写 has_more。 */
function pageOf<T>(source: string, raw: unknown, fields: string[], convert: (item: Raw) => T | null): Paged<T> {
  const { next_cursor: cursor, has_more: more } = record(raw) ?? {};
  const next = typeof cursor === 'number' || (typeof cursor === 'string' && cursor) ? cursor : null;
  return {
    items: rowsOf(source, raw, 'items', fields).map(convert).filter((x) => x !== null),
    next_cursor: next,
    has_more: next !== null && more !== false,
  };
}
