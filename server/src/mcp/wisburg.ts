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
const RATE_LIMIT =
  /\b429\b|too many requests|rate.?limit|(?:次数|额度|频率|频繁).{0,12}(?:上限|超限|限制|用完|耗尽|稍后)|已达.{0,8}上限/i;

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

  /** 智堡工具返回纯文本，这里拿原始文本而不是 structuredContent。 */
  private async callText(tool: WisburgTool, args: Record<string, unknown>): Promise<string> {
    if (!this.ledger.canSpend(tool)) {
      throw new LocalBudgetError(tool, `本地额度保护：今日 ${tool} 剩余调用次数不足`);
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
      return text;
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

  async listReports(category: ReportCategory, args: ListArgs = {}): Promise<WisburgPage> {
    const text = await this.callText(CATEGORY_TOOL[category], this.clean(args));
    const page = parseList(text);
    return { ...page, items: page.items.map((i) => ({ ...i, category })) };
  }

  async listFeed(args: ListArgs = {}): Promise<WisburgPage> {
    const text = await this.callText('list-feed', this.clean(args));
    const page = parseList(text);
    return { ...page, items: page.items.map((i) => ({ ...i, category: 'feed' as const })) };
  }

  async listMarketDaily(args: ListArgs = {}): Promise<WisburgPage> {
    const text = await this.callText('list-market-daily', this.clean(args));
    const page = parseList(text);
    return { ...page, items: page.items.map((i) => ({ ...i, category: 'daily' as const })) };
  }

  async listArticles(args: ListArgs = {}): Promise<WisburgPage> {
    const text = await this.callText('list-articles', this.clean(args));
    const page = parseList(text);
    return { ...page, items: page.items.map((i) => ({ ...i, category: 'article' as const })) };
  }

  async listImages(args: ListArgs = {}): Promise<WisburgPage> {
    const text = await this.callText('list-images', this.clean(args));
    return parseImages(text);
  }

  async getReport(id: string, category: ReportCategory): Promise<WisburgDetail> {
    const text = await this.callText('get-report-detail', { id: Number(id), category });
    return parseDetail(text, id);
  }

  async getArticle(id: string): Promise<WisburgDetail> {
    const text = await this.callText('get-article-detail', { id: Number(id) });
    return parseDetail(text, id);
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
/** 有的接口没有下一页时不省略这一行，而是写成 null 或 none。 */
const NO_CURSOR = /^(?:null|none|nil|undefined|n\/a|-+|end)$/i;

/** 拆出正文和翻页游标。游标只在分页信息那一段里找，免得把摘要里的文字当成游标。 */
function splitPage(text: string): { lines: string[]; cursor: string | null } {
  const [body = '', info] = text.split(/---\s*Page Info\s*---/i);
  const cursor = /Next cursor:\s*(\S+)/i.exec(info ?? text)?.[1] ?? null;
  return { lines: body.split(/\r?\n/), cursor: cursor && !NO_CURSOR.test(cursor) ? cursor : null };
}

/** 条目标题之后先是几行 key: value，其余都是摘要。 */
function readEntry(lines: string[]): { fields: Record<string, string>; summary: string } {
  const fields: Record<string, string> = {};
  let i = 0;
  for (; i < lines.length; i++) {
    const m = KEY_RE.exec(lines[i]!);
    if (m) fields[m[1]!.toLowerCase()] ??= m[2]!.trim();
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

  // 摘要里的脚注也会写成 “[1] 某某报告”，只有后面紧跟 date 行的才是新条目，否则会凭空多出一篇编号为 1 的研报
  const heads = lines.flatMap((line, i) => (HEAD_RE.test(line) ? [i] : []));
  const dated = heads.filter((i) => /^\s*date:/i.test(lines[i + 1] ?? ''));
  const starts = dated.length ? dated : heads;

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
    return {
      // 图表没有 id，用 URL 或序号兜底，前端只拿它当 React key
      id: fields.image || `img-${i}`,
      title: lines[starts[i]!]!.replace(/^title:\s*/, '').trim(),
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
    else if (field) fields[field[1]!.trim().toLowerCase()] ??= field[2]!.trim();
    else break;
  }
  // 正文自带的第一个二级标题（## Summary / ## Content）只是分隔用的
  if (/^##\s/.test(lines[i]?.trim() ?? '')) i++;

  return {
    id: fields.id ?? fallbackId,
    title,
    time: fields.date ?? '',
    content: lines.slice(i).join('\n').trim(),
    ...(fields.url ? { url: fields.url } : {}),
    fields,
  };
}
