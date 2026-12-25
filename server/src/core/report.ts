import type { Scheduler } from './scheduler.js';
import { ASSET_LABEL, INSTRUMENT_BY_CODE, REGION_LABEL, UNIVERSE, type AssetClass, type Region } from './universe.js';
import type { CalendarEvent, FlashItem, NewsItem } from '../types.js';
import type { WisburgItem } from '../mcp/wisburg.js';
import { HTML_TAG } from './html.js';
import { clip } from './text.js';
import { parseTime } from './time.js';

/**
 * 市场日报生成器。
 *
 * 数据全部取自调度器的内存快照 —— 生成报告本身**不产生任何金十调用**，
 * 因此可以随便点。只有勾选"含智堡研究"时才会多打 2 次智堡的工具调用。
 */

export interface QuoteRow {
  code: string;
  name: string;
  close: string;
  open: string;
  high: string;
  low: string;
  pct: number | null;
  delta: string;
  region: Region;
  asset: AssetClass;
  ageMs: number;
}

export interface GroupSummary {
  key: string;
  label: string;
  /** 组内没有一个品种有涨跌幅时为 null，不能写成 0.00%。 */
  avg: number | null;
  up: number;
  down: number;
  rows: QuoteRow[];
}

export interface ReportData {
  generatedAt: string;
  bjStamp: string;
  coverage: ReturnType<Scheduler['coverage']>;
  breadth: { up: number; down: number; flat: number; total: number; bullPct: number };
  regions: GroupSummary[];
  assets: GroupSummary[];
  movers: { top: QuoteRow[]; bottom: QuoteRow[] };
  calendar: { released: CalendarEvent[]; upcoming: CalendarEvent[] };
  flashes: FlashItem[];
  news: NewsItem[];
  /** missing 是勾选了但这次没取到的部分，报告里要写明，不能悄悄少一节。 */
  research?: { feed: WisburgItem[]; daily: WisburgItem[]; missing: string[] };
}

export interface ReportOptions {
  /** 快讯条数上限 */
  flashLimit?: number;
  /** 资讯条数上限 */
  newsLimit?: number;
  /** 日历只保留几星以上 */
  minStar?: number;
}

const BJ_OFFSET = 8 * 3600 * 1000;

export function bjStamp(ts = Date.now()): string {
  return new Date(ts + BJ_OFFSET).toISOString().replace('T', ' ').slice(0, 19);
}

export function bjFileStamp(ts = Date.now()): string {
  return new Date(ts + BJ_OFFSET).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
}

export function buildReport(scheduler: Scheduler, opts: ReportOptions = {}): ReportData {
  const now = Date.now();
  const flashLimit = opts.flashLimit ?? 40;
  const newsLimit = opts.newsLimit ?? 10;
  const minStar = opts.minStar ?? 0;

  const rows: QuoteRow[] = [];
  for (const inst of UNIVERSE) {
    const snap = scheduler.quotes.get(inst.code);
    if (!snap) continue;
    const q = snap.quote;
    // 上游没给涨跌幅时是空串，Number('') 会变成 0，看上去就成了“平盘”
    const pct = q.ups_percent ? Number(q.ups_percent) : NaN;
    rows.push({
      code: inst.code,
      name: q.name || inst.label,
      close: q.close,
      open: q.open,
      high: q.high,
      low: q.low,
      pct: Number.isFinite(pct) ? pct : null,
      delta: q.ups_price,
      region: inst.region,
      asset: inst.asset,
      ageMs: now - snap.at,
    });
  }

  const known = rows.filter((r) => r.pct !== null);
  const up = known.filter((r) => (r.pct ?? 0) > 0).length;
  const down = known.filter((r) => (r.pct ?? 0) < 0).length;
  const flat = known.length - up - down;

  const group = <K extends string>(pick: (r: QuoteRow) => K, labels: Record<string, string>): GroupSummary[] => {
    const map = new Map<string, QuoteRow[]>();
    for (const r of rows) {
      const k = pick(r);
      const arr = map.get(k);
      if (arr) arr.push(r);
      else map.set(k, [r]);
    }
    return [...map.entries()]
      .map(([key, list]) => {
        const k = list.filter((r) => r.pct !== null);
        return {
          key,
          label: labels[key] ?? key,
          avg: k.length ? k.reduce((s, r) => s + (r.pct ?? 0), 0) / k.length : null,
          up: k.filter((r) => (r.pct ?? 0) > 0).length,
          down: k.filter((r) => (r.pct ?? 0) < 0).length,
          rows: [...list].sort((a, b) => (b.pct ?? -Infinity) - (a.pct ?? -Infinity) || 0),
        };
      })
      .sort((a, b) => (b.avg ?? -Infinity) - (a.avg ?? -Infinity) || 0);
  };

  const sorted = [...known].sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));

  // 日历：只取今天，按已公布 / 待公布分开
  const todayBj = bjStamp(now).slice(0, 10);
  const today = scheduler.calendar
    .map((event) => ({ event, at: parseTime(event.pub_time) }))
    .filter(({ event, at }) => Number.isFinite(at) && bjStamp(at).slice(0, 10) === todayBj && event.star >= minStar)
    .sort((a, b) => a.at - b.at)
    .map(({ event }) => event);

  return {
    generatedAt: new Date(now).toISOString(),
    bjStamp: bjStamp(now),
    coverage: scheduler.coverage(),
    breadth: {
      up,
      down,
      flat,
      total: known.length,
      bullPct: known.length ? (up / known.length) * 100 : 0,
    },
    regions: group((r) => r.region, REGION_LABEL),
    assets: group((r) => r.asset, ASSET_LABEL),
    // 领涨/领跌只收真正同向的品种：覆盖品种少时，末尾 5 个可能全是上涨的
    movers: {
      top: sorted.filter((r) => (r.pct ?? 0) > 0).slice(0, 5),
      bottom: sorted
        .filter((r) => (r.pct ?? 0) < 0)
        .slice(-5)
        .reverse(),
    },
    calendar: {
      released: today.filter((e) => e.actual !== null && e.actual !== ''),
      upcoming: today.filter((e) => e.actual === null || e.actual === ''),
    },
    flashes: scheduler.flashes.slice(0, flashLimit),
    news: scheduler.news.slice(0, newsLimit),
  };
}

// ── 渲染 ────────────────────────────────────────────────────────

/** 四舍五入后是零就是持平：不写“+0.00%”“-0.00%”，箭头和颜色也跟着走。 */
const shown = (v: number | null): number | null => (v === null ? null : Number(v.toFixed(2)) || 0);
const pct = (v: number | null): string => {
  const n = shown(v);
  return n === null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
};
const trend = <T>(v: number | null, up: T, down: T, flat: T, unknown: T): T => {
  const n = shown(v);
  return n === null ? unknown : n > 0 ? up : n < 0 ? down : flat;
};
const arrow = (v: number | null): string => trend(v, '▲', '▼', '—', '·');
const dash = (v: string | null | undefined): string => (v === null || v === undefined || v === '' ? '—' : v);
/**
 * 报告当天的只写钟点，别的日子带上日期：零点刚过出的报告里，昨晚的快讯只写 23:50 会被看成今天的。
 * 上游偶尔给出认不出的时间；宁可显示占位，也不能让整份报告生成失败。
 */
const when = (raw: string, d: ReportData): string => {
  const at = parseTime(raw);
  if (!Number.isFinite(at)) return '--:--';
  const stamp = bjStamp(at);
  return stamp.slice(stamp.slice(0, 10) === d.bjStamp.slice(0, 10) ? 11 : 5, 16);
};
const stars = (n: number): string => '★'.repeat(Math.max(0, Math.min(5, n)));

const ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–', hellip: '…', middot: '·',
};
/** 快讯正文里偶尔夹着 <b>、<br/>、&nbsp; 和 Markdown 图片，报告里只要文字。结果还没有转义，不能直接写进报告。 */
const plain = (text: string): string =>
  text
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|td|th|h[1-6])\s*>/gi, ' ')
    .replace(HTML_TAG, '')
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,6}));/gi, (raw, dec?: string, hex?: string, name?: string) => {
      const code = dec ? Number(dec) : parseInt(hex ?? '', 16);
      return name ? (ENTITIES[name.toLowerCase()] ?? raw) : code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    })
    .replace(/!\[[^[\]]*]\([^()\s]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const webUrl = (url: string | undefined): string => (url && /^https?:\/\/[^\s<>"\\]+$/i.test(url) ? url : '');

/** “利多”才算涨，“利空”才算跌，其余（如“影响较小”）不带方向。 */
const affectClass = (text: string): string => (/利多|利好/.test(text) ? 'up' : /利空/.test(text) ? 'down' : 'flat');

const bull = (d: ReportData): string => (d.breadth.total ? `${d.breadth.bullPct.toFixed(0)}%` : '—');

/** 资讯流的摘要在报告里最多写这么多字，Markdown 和 HTML 一样长。 */
const SUMMARY_LENGTH = 240;
const summaryOf = (item: WisburgItem): string => clip(plain(item.summary ?? ''), SUMMARY_LENGTH);

/** 智堡那边一条都没有，就当这份报告里没有它。 */
const researchOf = ({ research: r }: ReportData): ReportData['research'] =>
  r && r.daily.length + r.feed.length + r.missing.length > 0 ? r : undefined;

/** 没有内容的章节整节省略，编号跟着往前补。 */
function numbering(): () => string {
  let n = 0;
  return () => '一二三四五六七八九'[n++] ?? String(n);
}

function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  return `${Math.floor(s / 3600)}小时前`;
}

/** 把纯文字写进 Markdown：会被当成语法的字符都转义（“3%~5%”里的波浪号会变成删除线），“收益率<3.5%”这种不会误认的保持原样。 */
const escapeMd = (s: string): string =>
  s
    .replace(/[\\`*_~[\]]/g, '\\$&')
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/<(?=[a-z/!?])/gi, '&lt;')
    .replace(/^(\d{1,9}(?=[.)]\s)|(?=#{1,6}\s|[-+]\s|>))/, '$1\\');

/** 正文自带的 [文字](网址)。只认 http 和 https；javascript: 之类的不当链接，原样写成文字。 */
const LINK = /\[([^[\]]+)]\((https?:\/\/[^\s()<>"|\\]+)\)/gi;

function withLinks(text: string, escape: (s: string) => string, link: (label: string, url: string) => string): string {
  let out = '';
  let end = 0;
  for (const found of text.matchAll(LINK)) {
    out += escape(text.slice(end, found.index)) + link(escape(found[1]!), found[2]!);
    end = found.index + found[0].length;
  }
  return out + escape(text.slice(end));
}

const md = (text: string): string => withLinks(text, escapeMd, (label, url) => `[${label}](${url})`);

/** Markdown —— 可直接粘进微信/邮件/笔记。 */
export function renderMarkdown(d: ReportData): string {
  const L: string[] = [];
  const next = numbering();
  const research = researchOf(d);
  const text = (s: string) => md(plain(s));
  // 表格里的竖线会把一格拆成两格
  const cell = (s: string | null | undefined) => md(dash(plain(s ?? ''))).replace(/\|/g, '\\|');

  L.push(`# 市场日报 · ${d.bjStamp.slice(0, 10)}`);
  L.push('');
  L.push(`> 生成时间：${d.bjStamp}（北京时间）`);
  L.push(`> 数据来源：金十数据 MCP${research ? ' · 智堡 Wisburg MCP' : ''}`);
  L.push(
    `> 覆盖 ${d.coverage.codes} 个品种，核心刷新 ${Math.round(d.coverage.coreCycleMs / 60000)} 分钟 / 长尾 ${Math.round(d.coverage.cycleMs / 60000)} 分钟`,
  );
  L.push('');

  L.push(`## ${next()}、市场概况`);
  L.push('');
  L.push(
    `**涨跌分布**：${d.breadth.up} 涨 / ${d.breadth.flat} 平 / ${d.breadth.down} 跌（共 ${d.breadth.total} 个品种），多头占比 **${bull(d)}**`,
  );
  L.push('');

  L.push('### 按地区');
  L.push('');
  L.push('| 地区 | 平均涨跌 | 涨 | 跌 |');
  L.push('| --- | ---: | ---: | ---: |');
  for (const g of d.regions) L.push(`| ${g.label} | ${arrow(g.avg)} ${pct(g.avg)} | ${g.up} | ${g.down} |`);
  L.push('');

  L.push('### 按品种');
  L.push('');
  L.push('| 资产类别 | 平均涨跌 | 涨 | 跌 |');
  L.push('| --- | ---: | ---: | ---: |');
  for (const g of d.assets) L.push(`| ${g.label} | ${arrow(g.avg)} ${pct(g.avg)} | ${g.up} | ${g.down} |`);
  L.push('');

  L.push('### 领涨 / 领跌');
  L.push('');
  L.push('| | 品种 | 最新价 | 涨跌幅 |');
  L.push('| --- | --- | ---: | ---: |');
  for (const r of d.movers.top) L.push(`| 涨 | ${cell(r.name)} | ${cell(r.close)} | **${pct(r.pct)}** |`);
  for (const r of d.movers.bottom) L.push(`| 跌 | ${cell(r.name)} | ${cell(r.close)} | **${pct(r.pct)}** |`);
  L.push('');

  L.push(`## ${next()}、行情明细`);
  L.push('');
  for (const g of d.regions) {
    if (!g.rows.length) continue;
    L.push(`### ${g.label}　${arrow(g.avg)} ${pct(g.avg)}`);
    L.push('');
    L.push('| 品种 | 代码 | 最新 | 今开 | 最高 | 最低 | 涨跌 | 幅度 | 更新 |');
    L.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const r of g.rows) {
      L.push(
        `| ${cell(r.name)} | \`${r.code}\` | ${[r.close, r.open, r.high, r.low, r.delta].map(cell).join(' | ')} | ${pct(r.pct)} | ${ageText(r.ageMs)} |`,
      );
    }
    L.push('');
  }

  L.push(`## ${next()}、今日财经日历`);
  L.push('');
  if (!d.calendar.released.length && !d.calendar.upcoming.length) {
    L.push('_今日无数据_');
    L.push('');
  } else {
    if (d.calendar.released.length) {
      L.push('### 已公布');
      L.push('');
      L.push('| 时间 | 重要性 | 指标 | 前值 | 预期 | 公布 | 影响 |');
      L.push('| --- | --- | --- | ---: | ---: | ---: | --- |');
      for (const e of d.calendar.released) {
        L.push(
          `| ${when(e.pub_time, d)} | ${stars(e.star)} | ${cell(e.title)} | ${cell(e.revised ?? e.previous)} | ${cell(e.consensus)} | **${cell(e.actual)}** | ${cell(e.affect_txt)} |`,
        );
      }
      L.push('');
    }
    if (d.calendar.upcoming.length) {
      L.push('### 待公布');
      L.push('');
      L.push('| 时间 | 重要性 | 指标 | 前值 | 预期 |');
      L.push('| --- | --- | --- | ---: | ---: |');
      for (const e of d.calendar.upcoming) {
        L.push(
          `| ${when(e.pub_time, d)} | ${stars(e.star)} | ${cell(e.title)} | ${cell(e.revised ?? e.previous)} | ${cell(e.consensus)} |`,
        );
      }
      L.push('');
    }
  }

  L.push(`## ${next()}、重要快讯`);
  L.push('');
  for (const f of d.flashes) L.push(`- \`${when(f.time, d)}\` ${text(f.content)}`);
  if (!d.flashes.length) L.push('_暂无_');
  L.push('');

  if (d.news.length) {
    L.push(`## ${next()}、深度资讯`);
    L.push('');
    for (const n of d.news) {
      const title = escapeMd(plain(n.title));
      // 网址里的括号会提前结束 Markdown 链接
      const url = webUrl(n.url).replace(/\(/g, '%28').replace(/\)/g, '%29');
      L.push(`- **${url ? `[${title}](${url})` : title}**　\`${when(n.time, d)}\``);
      if (n.introduction) L.push(`  ${text(n.introduction)}`);
    }
    L.push('');
  }

  if (research) {
    L.push(`## ${next()}、智堡研究`);
    L.push('');
    if (research.daily.length) {
      L.push('### 市场日报');
      L.push('');
      for (const i of research.daily) L.push(`- **${escapeMd(plain(i.title))}**　\`${when(i.time, d)}\``);
      L.push('');
    }
    if (research.feed.length) {
      L.push('### 投研资讯流');
      L.push('');
      for (const i of research.feed) {
        L.push(`- **${escapeMd(plain(i.title))}**　\`${when(i.time, d)}\``);
        if (i.summary) L.push(`  ${md(summaryOf(i))}`);
      }
      L.push('');
    }
    if (research.missing.length) {
      L.push(`_${research.missing.join('、')}这次没有取到，可稍后重新导出_`);
      L.push('');
    }
  }

  L.push('---');
  L.push('');
  L.push(`_由 金十实时终端 生成 · ${d.bjStamp} · 数据仅供参考，不构成投资建议_`);
  L.push('');
  return L.join('\n');
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 自包含 HTML —— 浏览器直接打开即可打印成 PDF，样式按 A4 排版。scheme 和页面上的开关一致：cn 红涨绿跌，western 绿涨红跌。 */
export function renderHtml(d: ReportData, scheme: 'cn' | 'western' = 'cn'): string {
  const [rise, fall] = scheme === 'cn' ? ['#d81e3c', '#06865c'] : ['#06865c', '#d81e3c'];
  const cls = (v: number | null) => trend(v, 'up', 'down', 'flat', 'flat');
  const next = numbering();
  const research = researchOf(d);
  const text = (s: string) => esc(plain(s));
  const rich = (s: string) => withLinks(s, esc, (label, url) => `<a href="${esc(url)}">${label}</a>`);
  const linked = (title: string, url: string) =>
    webUrl(url) ? `<a href="${esc(webUrl(url))}">${text(title)}</a>` : text(title);
  const cell = (v: number | null) => `<td class="n ${cls(v)}"><b>${pct(v)}</b></td>`;

  const groupTable = (list: GroupSummary[], head: string) => `
    <table class="sum">
      <thead><tr><th>${head}</th><th class="n">平均涨跌</th><th class="n">涨</th><th class="n">跌</th><th>分布</th></tr></thead>
      <tbody>
      ${list
        .map((g) => {
          const total = Math.max(1, g.up + g.down);
          return `<tr>
            <td>${esc(g.label)}</td>
            ${cell(g.avg)}
            <td class="n up">${g.up}</td>
            <td class="n down">${g.down}</td>
            <td class="bar"><span class="bar-up" style="width:${(g.up / total) * 100}%"></span><span class="bar-down" style="width:${(g.down / total) * 100}%"></span></td>
          </tr>`;
        })
        .join('')}
      </tbody>
    </table>`;

  const quoteTables = d.regions
    .filter((g) => g.rows.length)
    .map(
      (g) => `
    <h3>${esc(g.label)} <span class="tag ${cls(g.avg)}">${pct(g.avg)}</span></h3>
    <table>
      <thead><tr><th>品种</th><th>代码</th><th class="n">最新</th><th class="n">今开</th><th class="n">最高</th><th class="n">最低</th><th class="n">涨跌</th><th class="n">幅度</th><th class="n">更新</th></tr></thead>
      <tbody>
      ${g.rows
        .map(
          (r) => `<tr>
          <td>${esc(r.name)}</td><td class="code">${esc(r.code)}</td>
          <td class="n b">${esc(r.close)}</td><td class="n">${esc(dash(r.open))}</td>
          <td class="n up">${esc(dash(r.high))}</td><td class="n down">${esc(dash(r.low))}</td>
          <td class="n ${cls(r.pct)}">${esc(dash(r.delta))}</td>${cell(r.pct)}
          <td class="n dim">${ageText(r.ageMs)}</td>
        </tr>`,
        )
        .join('')}
      </tbody>
    </table>`,
    )
    .join('');

  const calRows = (list: CalendarEvent[], withActual: boolean) =>
    list
      .map(
        (e) => `<tr>
      <td class="n">${when(e.pub_time, d)}</td>
      <td class="star">${stars(e.star)}</td>
      <td>${text(e.title)}</td>
      <td class="n">${esc(dash(e.revised ?? e.previous))}</td>
      <td class="n">${esc(dash(e.consensus))}</td>
      ${withActual ? `<td class="n b">${esc(dash(e.actual))}</td><td>${e.affect_txt ? `<span class="tag ${affectClass(e.affect_txt)}">${text(e.affect_txt)}</span>` : ''}</td>` : ''}
    </tr>`,
      )
      .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>市场日报 ${d.bjStamp.slice(0, 10)} · 金十实时终端</title>
<style>
  :root{--fg:#14181f;--dim:#5c6473;--mute:#8b93a2;--line:#dfe4ec;--bg:#fff;--panel:#f7f9fc;
        --up:${rise};--down:${fall};--flat:#8b93a2;--gold:#a86a06}
  *{box-sizing:border-box}
  body{margin:0;padding:32px 28px 60px;background:var(--bg);color:var(--fg);
       font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
       max-width:1080px;margin-inline:auto;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  h1{font-size:26px;margin:0 0 4px;letter-spacing:-.01em}
  h2{font-size:17px;margin:34px 0 12px;padding-bottom:7px;border-bottom:2px solid var(--fg)}
  h3{font-size:14px;margin:20px 0 8px;color:var(--dim);display:flex;align-items:center;gap:8px}
  .meta{color:var(--dim);font-size:12px;margin-bottom:6px}
  .meta code{background:var(--panel);padding:1px 5px;border-radius:4px;font-size:11px}
  .n{font-variant-numeric:tabular-nums;text-align:right;
     font-family:ui-monospace,"SF Mono",Menlo,monospace}
  .b{font-weight:650}
  .dim{color:var(--mute);font-size:11px}
  .code{font-family:ui-monospace,Menlo,monospace;font-size:11px;color:var(--mute)}
  .up{color:var(--up)}.down{color:var(--down)}.flat{color:var(--flat)}
  .star{color:var(--gold);font-size:10px;letter-spacing:-1px;white-space:nowrap}
  table{width:100%;border-collapse:collapse;margin-bottom:14px;font-size:12.5px}
  th{text-align:left;font-size:10.5px;letter-spacing:.06em;color:var(--mute);
     font-weight:600;padding:6px 8px;border-bottom:1px solid var(--line);text-transform:uppercase}
  th.n{text-align:right}
  td{padding:5px 8px;border-bottom:1px solid var(--line)}
  tbody tr:nth-child(even){background:var(--panel)}
  .sum td:first-child{font-weight:600}
  .bar{width:130px}
  .bar span{display:inline-block;height:9px;border-radius:2px;vertical-align:middle}
  .bar-up{background:var(--up)}.bar-down{background:var(--down)}
  .tag{display:inline-block;padding:1px 7px;border-radius:5px;font-size:11px;font-weight:600;
       background:var(--panel);border:1px solid var(--line)}
  .tag.up{color:var(--up);border-color:var(--up)}
  .tag.down{color:var(--down);border-color:var(--down)}
  .hero{display:flex;gap:26px;flex-wrap:wrap;padding:16px 18px;background:var(--panel);
        border:1px solid var(--line);border-radius:12px;margin:16px 0 8px}
  .hero div{min-width:88px}
  .hero label{display:block;font-size:10px;letter-spacing:.09em;color:var(--mute);margin-bottom:3px}
  .hero b{font-size:20px;font-variant-numeric:tabular-nums;
          font-family:ui-monospace,Menlo,monospace;letter-spacing:-.02em}
  ul{padding-left:0;list-style:none;margin:0}
  li{padding:6px 0 6px 84px;border-bottom:1px solid var(--line);position:relative;font-size:13px}
  li time{position:absolute;left:0;top:6px;font-family:ui-monospace,Menlo,monospace;
          font-size:11px;color:var(--mute)}
  li p{margin:3px 0 0;color:var(--dim);font-size:12px}
  a{color:inherit;text-decoration-color:var(--line);text-underline-offset:3px}
  .tag.flat{color:var(--dim)}
  footer{margin-top:38px;padding-top:14px;border-top:1px solid var(--line);
         color:var(--mute);font-size:11px;text-align:center}
  .print{position:fixed;top:16px;right:16px;padding:8px 16px;border-radius:8px;border:1px solid var(--line);
         background:#fff;font-size:13px;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.08)}
  .print:hover{background:var(--panel)}
  @media print{
    body{padding:0;font-size:11px}
    .print{display:none}
    h2{margin-top:18px;page-break-after:avoid}
    h3{page-break-after:avoid}
    table{page-break-inside:auto;font-size:10px}
    tr{page-break-inside:avoid}
    thead{display:table-header-group}
    @page{margin:14mm 12mm;size:A4}
  }
</style>
</head>
<body>
<button class="print" onclick="window.print()">🖨 打印 / 存为 PDF</button>

<h1>市场日报 · ${d.bjStamp.slice(0, 10)}</h1>
<div class="meta">生成于 <code>${d.bjStamp}</code> 北京时间　·　数据来源：金十数据 MCP${research ? ' · 智堡 Wisburg MCP' : ''}</div>
<div class="meta">覆盖 ${d.coverage.codes} 个品种　·　核心刷新 ${Math.round(d.coverage.coreCycleMs / 60000)} 分钟　·　长尾刷新 ${Math.round(d.coverage.cycleMs / 60000)} 分钟　·　日调用预算 ${d.coverage.dailyCalls}</div>

<div class="hero">
  <div><label>上涨</label><b class="up">${d.breadth.up}</b></div>
  <div><label>下跌</label><b class="down">${d.breadth.down}</b></div>
  <div><label>持平</label><b class="flat">${d.breadth.flat}</b></div>
  <div><label>多头占比</label><b class="${!d.breadth.total ? 'flat' : d.breadth.bullPct >= 50 ? 'up' : 'down'}">${bull(d)}</b></div>
  <div><label>统计品种</label><b>${d.breadth.total}</b></div>
</div>

<h2>${next()}、市场概况</h2>
<h3>按地区</h3>
${groupTable(d.regions, '地区')}
<h3>按品种</h3>
${groupTable(d.assets, '资产类别')}

<h3>领涨 / 领跌</h3>
<table>
  <thead><tr><th></th><th>品种</th><th>代码</th><th class="n">最新价</th><th class="n">涨跌幅</th></tr></thead>
  <tbody>
  ${d.movers.top.map((r) => `<tr><td class="up">▲</td><td>${esc(r.name)}</td><td class="code">${esc(r.code)}</td><td class="n b">${esc(r.close)}</td>${cell(r.pct)}</tr>`).join('')}
  ${d.movers.bottom.map((r) => `<tr><td class="down">▼</td><td>${esc(r.name)}</td><td class="code">${esc(r.code)}</td><td class="n b">${esc(r.close)}</td>${cell(r.pct)}</tr>`).join('')}
  </tbody>
</table>

<h2>${next()}、行情明细</h2>
${quoteTables}

<h2>${next()}、今日财经日历</h2>
${
  d.calendar.released.length
    ? `<h3>已公布</h3>
<table>
  <thead><tr><th class="n">时间</th><th>重要性</th><th>指标</th><th class="n">前值</th><th class="n">预期</th><th class="n">公布</th><th>影响</th></tr></thead>
  <tbody>${calRows(d.calendar.released, true)}</tbody>
</table>`
    : ''
}
${
  d.calendar.upcoming.length
    ? `<h3>待公布</h3>
<table>
  <thead><tr><th class="n">时间</th><th>重要性</th><th>指标</th><th class="n">前值</th><th class="n">预期</th></tr></thead>
  <tbody>${calRows(d.calendar.upcoming, false)}</tbody>
</table>`
    : ''
}
${!d.calendar.released.length && !d.calendar.upcoming.length ? '<p class="dim">今日无日历数据。</p>' : ''}

<h2>${next()}、重要快讯</h2>
<ul>
${d.flashes.map((f) => `<li><time>${when(f.time, d)}</time>${rich(plain(f.content))}</li>`).join('')}
${!d.flashes.length ? '<li class="dim">暂无</li>' : ''}
</ul>

${
  d.news.length
    ? `<h2>${next()}、深度资讯</h2>
<ul>
${d.news.map((n) => `<li><time>${when(n.time, d)}</time><b>${linked(n.title, n.url)}</b>${n.introduction ? `<p>${rich(plain(n.introduction))}</p>` : ''}</li>`).join('')}
</ul>`
    : ''
}

${
  research
    ? `<h2>${next()}、智堡研究</h2>
${
  research.daily.length
    ? `<h3>市场日报</h3><ul>${research.daily.map((i) => `<li><time>${when(i.time, d)}</time><b>${text(i.title)}</b></li>`).join('')}</ul>`
    : ''
}
${
  research.feed.length
    ? `<h3>投研资讯流</h3><ul>${research.feed.map((i) => `<li><time>${when(i.time, d)}</time><b>${text(i.title)}</b>${i.summary ? `<p>${rich(summaryOf(i))}</p>` : ''}</li>`).join('')}</ul>`
    : ''
}
${research.missing.length ? `<p class="dim">${esc(research.missing.join('、'))}这次没有取到，可稍后重新导出。</p>` : ''}`
    : ''
}

<footer>由 金十实时终端 · JIN10 MCP TERMINAL 生成　·　${d.bjStamp}<br>数据仅供参考，不构成投资建议</footer>
</body>
</html>`;
}
