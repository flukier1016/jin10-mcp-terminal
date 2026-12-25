import { McpRateLimitError, McpToolError, McpTransportError, type ToolCallOptions, type ToolCallResult } from './client.js';
import type { QuotaLedger } from '../core/quota.js';

/**
 * 智堡 Wisburg MCP 门面。
 *
 * 与金十的关键差异：**智堡不返回 structuredContent**，只给 content[0].text
 * （人读的 markdown）。所以这一路必须做文本解析，而不是直接取 data 字段。
 * 分页约定也不同：请求用 first/after，响应把游标写在 "Next cursor: N" 那一行。
 */

export const WISBURG_TOOLS = [
  'list-institutional-reports',
  'list-company-reports',
  'list-am-reports',
  'list-archive-reports',
  'list-earning-calls',
  'get-report-detail',
  'list-feed',
  'list-market-daily',
  'list-images',
  'list-articles',
  'get-article-detail',
] as const;

export type WisburgTool = (typeof WISBURG_TOOLS)[number];

/** 研报分类 —— get-report-detail 的 category 必须与列表来源一致。 */
export type ReportCategory = 'ib' | 'company' | 'am' | 'archive' | 'ec';

export const CATEGORY_TOOL: Record<ReportCategory, WisburgTool> = {
  ib: 'list-institutional-reports',
  company: 'list-company-reports',
  am: 'list-am-reports',
  archive: 'list-archive-reports',
  ec: 'list-earning-calls',
};

export const CATEGORY_LABEL: Record<ReportCategory, string> = {
  ib: '投行研报',
  company: '企业研究',
  am: '资管报告',
  archive: '公开文献',
  ec: '电话会纪要',
};

export interface WisburgItem {
  id: string;
  title: string;
  time: string;
  summary?: string;
  image?: string;
  category?: ReportCategory | 'feed' | 'daily' | 'article' | 'image';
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
  /** 正文（markdown）。 */
  content: string;
  url?: string;
  fields: Record<string, string>;
}

export interface ListArgs {
  first?: number;
  after?: string;
  query?: string;
  startTime?: string;
  endTime?: string;
}

/** 智堡 MCP 客户端里本服务用到的部分。 */
export interface WisburgClient {
  callToolRaw(name: string, args?: Record<string, unknown>, options?: ToolCallOptions): Promise<ToolCallResult>;
}

/** 本地账本先拦下来的调用，没有碰到上游，不能当成智堡限流。 */
export class LocalBudgetError extends McpRateLimitError {}

/** 翻到了智堡允许的最深一页。文案里带“限制”二字，但和调用次数无关。 */
const CURSOR_LIMIT = /分页游标超出限制|cursor.{0,20}(?:limit|range)|API error \[1004]/i;
/** 光有 429 这个数字不算，它也可能是研报编号；得写明是状态码。 */
const RATE_LIMIT =
  /\b(?:status|code|error|http(?:\/[\d.]+)?)\W{0,4}429\b|^\W*429\W*$|too many requests|\brate.?limit|(?:次数|额度|频率|频繁).{0,12}(?:上限|超限|限制|用完|耗尽|稍后)|已达.{0,8}上限/i;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const isCursorLimit = (err: unknown): boolean => CURSOR_LIMIT.test(messageOf(err));

/** 智堡的硬限流是账户级的：任何一个入口命中，其余入口同样会被拒。 */
export function isAccountLimit(err: unknown): boolean {
  if (err instanceof LocalBudgetError || isCursorLimit(err)) return false;
  if (err instanceof McpRateLimitError) return true;
  if (err instanceof McpTransportError) return err.status === 429;
  return RATE_LIMIT.test(messageOf(err));
}

export class WisburgService {
  constructor(
    private readonly mcp: WisburgClient,
    private readonly ledger: QuotaLedger,
  ) {}

  /** 智堡工具返回纯文本，这里解析原始文本而不是 structuredContent；parse 看不懂时抛错，和上游报错同等对待。 */
  private async call<T>(tool: WisburgTool, args: Record<string, unknown>, parse: (text: string) => T): Promise<T> {
    if (!this.ledger.canSpend(tool)) {
      throw new LocalBudgetError(tool, '今天的智堡次数用完了，最迟北京时间零点恢复');
    }
    const count = () => this.ledger.record(tool);
    count();
    try {
      const res = await this.mcp.callToolRaw(tool, args, { onResend: count, onUnsent: () => this.ledger.refund(tool) });
      const text = (res.content ?? [])
        .filter((c) => c.type === 'text' && c.text)
        .map((c) => c.text)
        .join('\n')
        .trim();

      if (res.isError) {
        const detail = text || '工具返回错误';
        throw RATE_LIMIT.test(detail) && !CURSOR_LIMIT.test(detail)
          ? new McpRateLimitError(tool, detail)
          : new McpToolError(tool, detail);
      }
      if (!text) throw new McpToolError(tool, '响应为空');
      const data = parse(text);
      for (const name of WISBURG_TOOLS) this.ledger.markAvailable(name);
      return data;
    } catch (err) {
      if (isAccountLimit(err)) for (const name of WISBURG_TOOLS) this.ledger.markExhausted(name);
      throw err;
    }
  }

  private clean(args: ListArgs): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (args.first !== undefined) out.first = Math.min(100, Math.max(1, Math.trunc(args.first)));
    if (args.after) out.after = args.after;
    if (args.query) out.query = args.query;
    if (args.startTime) out.startTime = args.startTime;
    if (args.endTime) out.endTime = args.endTime;
    return out;
  }

  private async list(tool: WisburgTool, args: ListArgs, category: NonNullable<WisburgItem['category']>): Promise<WisburgPage> {
    const page = await this.call(tool, this.clean(args), (text) => readable(tool, text, parseList(text)));
    return { ...page, items: page.items.map((item) => ({ ...item, category })) };
  }

  listReports(category: ReportCategory, args: ListArgs = {}): Promise<WisburgPage> {
    return this.list(CATEGORY_TOOL[category], args, category);
  }

  listFeed(args: ListArgs = {}): Promise<WisburgPage> {
    return this.list('list-feed', args, 'feed');
  }

  listMarketDaily(args: ListArgs = {}): Promise<WisburgPage> {
    return this.list('list-market-daily', args, 'daily');
  }

  listArticles(args: ListArgs = {}): Promise<WisburgPage> {
    return this.list('list-articles', args, 'article');
  }

  listImages(args: ListArgs = {}): Promise<WisburgPage> {
    return this.call('list-images', this.clean(args), (text) => readable('list-images', text, parseImages(text)));
  }

  getReport(id: string, category: ReportCategory): Promise<WisburgDetail> {
    return this.call('get-report-detail', { id: Number(id), category }, (text) => detailOf('get-report-detail', text, id));
  }

  getArticle(id: string): Promise<WisburgDetail> {
    return this.call('get-article-detail', { id: Number(id) }, (text) => detailOf('get-article-detail', text, id));
  }
}

// ── 看得懂才收 ──────────────────────────────────────────────────

const EMPTY_PHRASES = [
  'Found 0\\b[^\\n]*',
  'No (?:more |matching |relevant )*(?:reports?|articles?|images?|items?|results?|records?|data|content)(?: (?:were |was )?(?:found|available))?',
  '(?:暂无|没有|未|无)(?:找到|查到|查询到|搜到)?(?:更多|任何|相关|匹配|符合条件|的)*(?:数据|内容|结果|报告|研报|文章|图表|资讯|条目|记录|了)',
];
/** 第一行整句就是在说没有内容。只看有没有“没有”两个字的话，“您没有权限”也会被当成翻到底。 */
const EMPTY_PAGE = new RegExp(`^(?:${EMPTY_PHRASES.join('|')})[。.!！]?\\s*(?:\\n|$)`, 'i');

/**
 * 一条都没解析出来时，只有明说没有内容、或者除了分页信息什么都没写的才算空页。
 *
 * 临时提示（“服务繁忙”）和格式改动也会解析出零条；当成翻到底的话，后面的历史就再也不会去取。
 */
function readable(tool: WisburgTool, text: string, page: WisburgPage): WisburgPage {
  if (page.items.length || EMPTY_PAGE.test(text) || PAGE_INFO_ONLY.test(text)) return page;
  throw unreadable(tool, text);
}

/** 没有权限时上游可能照样给标题，正文只有一句提示。存成正文的话，开通之后也不会再去取。 */
const NO_ACCESS =
  /(?:没有|暂无|无|未开通).{0,8}权限|会员等级|(?:升级|开通|订阅|购买|登录).{0,12}(?:查看|阅读|解锁|全文)|no permission|(?:upgrade|subscribe|log ?in|sign ?in).{0,30}(?:view|read|access)/i;
const NOTICE_LENGTH = 80;

/** 没有标题也没有编号的不是文档，编号对不上的是别的文档，都不能存成这一篇的正文。 */
function detailOf(tool: WisburgTool, text: string, id: string): WisburgDetail {
  const detail = parseDetail(text, id);
  if (!detail.title && !detail.fields.id) throw unreadable(tool, text);
  const got = /\d+/.exec(detail.id)?.[0];
  if (got && Number(got) !== Number(id)) throw new McpToolError(tool, `要的是 ${id}，返回的却是 ${got}`);
  // 正文可能还没上架，当成取到了就再也不会回来补；只给一个原文地址的算完整
  if (!detail.content && !detail.url) throw new McpToolError(tool, '这一篇还没有正文');
  if (detail.content.length <= NOTICE_LENGTH && NO_ACCESS.test(detail.content)) throw new McpToolError(tool, detail.content);
  return detail;
}

/** 限流提示有时不带错误标记，就是一句普通文本。 */
function unreadable(tool: WisburgTool, text: string): Error {
  const head = text.replace(/\s+/g, ' ').slice(0, 80);
  return RATE_LIMIT.test(head) ? new McpRateLimitError(tool, head) : new UnreadableError(tool, head);
}

/** 看不懂的原文可能是上游内部的提示，只进日志和同步记录，不给访客看。 */
class UnreadableError extends McpToolError {
  constructor(tool: string, head: string) {
    super(tool, '数据源返回的内容看不懂，请稍后再试');
    this.message = `[${tool}] 返回的内容看不懂：${head}`;
  }
}

// ── 文本解析 ────────────────────────────────────────────────────
//
// 列表格式：
//   Found N xxx:
//
//   [97090] 标题
//     date: 2026-07-23T12:34:56+08:00
//     摘要（可跨多行，markdown）
//
//   --- Page Info ---
//   Next cursor: 2

const TOTAL_RE = /Found\s+(\d+)/i;
const HEAD_RE = /^\[(\d+)\]\s+(.*)$/;
const KEY_RE = /^\s*(date|image|url|id):\s*(.*)$/i;
const PAGE_INFO = /---\s*Page Info\s*---/i;
const PAGE_INFO_ONLY = /^\s*---\s*Page Info\s*---/i;
/** 没有值的时候不一定省略这一行，也可能写成 null 或 none。 */
const NO_VALUE = /^(?:null|none|nil|undefined|n\/a|-+|end)$/i;

/** 拆出正文和翻页游标。游标只在分页信息那一段里找，免得把摘要里的文字当成游标。 */
function splitPage(text: string): { lines: string[]; cursor: string | null } {
  const [body = '', info] = text.split(PAGE_INFO);
  const cursor = /Next cursor:\s*(\S+)/i.exec(info ?? text)?.[1] ?? null;
  return { lines: body.split(/\r?\n/), cursor: cursor && !NO_VALUE.test(cursor) ? cursor : null };
}

/** 条目标题之后先是几行 key: value，其余都是摘要。 */
function readEntry(lines: string[]): { fields: Record<string, string>; summary: string } {
  const fields: Record<string, string> = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const m = KEY_RE.exec(lines[i]!);
    if (m) fields[m[1]!.toLowerCase()] ??= NO_VALUE.test(m[2]!.trim()) ? '' : m[2]!.trim();
    else if (lines[i]!.trim()) break;
  }
  const summary = lines
    .slice(i)
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
  return { fields, summary };
}

const between = (lines: string[], starts: number[]): string[][] =>
  starts.map((start, i) => lines.slice(start + 1, starts[i + 1]));

export function parseList(text: string): WisburgPage {
  const { lines, cursor } = splitPage(text);
  const total = Number(TOTAL_RE.exec(lines[0] ?? '')?.[1] ?? NaN);

  // 摘要里的脚注也会写成 “[1] 某某报告”，不能当成新条目，否则会凭空多出一篇编号为 1 的研报。
  // 真条目后面紧跟 date 行，有日期的正好凑够总数，别的就都是脚注；个别没写日期的，靠总数对得上，或者编号和别的条目一样长来认。
  const heads = lines.flatMap((line, i) => {
    const id = HEAD_RE.exec(line)?.[1];
    return id ? [{ i, id, dated: /^\s*date:/i.test(lines[i + 1] ?? '') }] : [];
  });
  const dated = heads.filter((h) => h.dated);
  const idLength = Math.min(...dated.map((h) => h.id.length));
  const starts = (dated.length === total ? dated : heads)
    .filter((h) => h.dated || heads.length === total || idLength === Infinity || h.id.length >= idLength)
    .map((h) => h.i);

  const items = between(lines, starts).map((rest, i): WisburgItem => {
    const [, id = '', title = ''] = HEAD_RE.exec(lines[starts[i]!]!)!;
    const { fields, summary } = readEntry(rest);
    return { id, title: title.trim(), time: fields.date ?? '', ...(summary ? { summary } : {}) };
  });

  return {
    items,
    next_cursor: cursor,
    has_more: cursor !== null && items.length > 0,
    ...(Number.isFinite(total) ? { total } : {}),
  };
}

/**
 * 图表列表没有 [id] 前缀，格式是：
 *   title: XXX
 *     date: ISO
 *     image: URL
 *     描述
 */
export function parseImages(text: string): WisburgPage {
  const { lines, cursor } = splitPage(text);
  const starts = lines.flatMap((line, i) => (/^title:\s*\S/.test(line) ? [i] : []));

  const items = between(lines, starts).map((rest, i): WisburgItem => {
    const { fields, summary } = readEntry(rest);
    const title = lines[starts[i]!]!.replace(/^title:\s*/, '').trim();
    return {
      // 图表没有编号。用图片地址认；连地址都没有就用标题加日期，用序号的话每一页的第一张都会撞在一起
      id: fields.image || `${title}|${fields.date ?? ''}`,
      title,
      time: fields.date ?? '',
      category: 'image',
      ...(fields.image ? { image: fields.image } : {}),
      ...(summary ? { summary } : {}),
    };
  });

  return { items, next_cursor: cursor, has_more: cursor !== null && items.length > 0 };
}

/**
 * 详情格式：
 *   # 标题
 *
 *   - ID: 97090
 *   - Date: 2026-07-23T...
 *
 *   ## Summary   (或 ## Content)
 *   <正文>
 *
 * 只认开头那几行字段：正文里的 “- Date: 下周二” 是文章内容，不能拿去覆盖发布时间。
 */
export function parseDetail(text: string, fallbackId: string): WisburgDetail {
  const lines = text.split(/\r?\n/);
  const fields: Record<string, string> = {};
  let title = '';
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const heading = title ? null : /^#\s+(.+)$/.exec(line);
    const field = /^-\s*([A-Za-z][A-Za-z ]*):\s*(.+)$/.exec(line);
    if (heading) title = heading[1]!.trim();
    else if (field) fields[field[1]!.trim().toLowerCase()] ??= NO_VALUE.test(field[2]!.trim()) ? '' : field[2]!.trim();
    else break;
  }
  // 正文自带的第一个二级标题（## Summary / ## Content）只是分隔用的
  if (/^##\s/.test(lines[i]?.trim() ?? '')) i++;

  return {
    id: fields.id || fallbackId,
    title,
    time: fields.date ?? '',
    content: lines.slice(i).join('\n').trim(),
    ...(fields.url ? { url: fields.url } : {}),
    fields,
  };
}
