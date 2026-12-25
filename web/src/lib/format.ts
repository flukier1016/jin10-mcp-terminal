/** 报价小数位随价格量级自适应 —— 日元 157.2 和黄金 4122.39 不该用同一套精度。 */
export function priceDigits(v: number): number {
  const a = Math.abs(v);
  if (a >= 1000) return 2;
  if (a >= 100) return 3;
  if (a >= 10) return 4;
  if (a >= 1) return 4;
  return 5;
}

type Numeric = string | number | null | undefined;

/** 服务端缺数时给空字符串（比如新的一场还没拿到今开），而 Number('') 是 0：直接转会把“不知道”显示成“平盘”。 */
export function toNumber(v: Numeric): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** 正数带加号；按显示的位数取整后是零就不带符号，不写 -0.00。 */
function signed(n: number, digits: number): string {
  const text = n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (!/[1-9]/.test(text)) return text.replace('-', '');
  return n > 0 ? `+${text}` : text;
}

/** digits 留空就按价格量级定；和 K 线摆在一起时传同一个数，两边才对得上。 */
export function fmtPrice(v: Numeric, digits?: number): string {
  const n = toNumber(v);
  if (n === null) return '—';
  const d = digits ?? priceDigits(n);
  return n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtPct(v: Numeric): string {
  const n = toNumber(v);
  return n === null ? '—' : `${signed(n, 2)}%`;
}

/** 涨跌额和报价是对着看的，小数位要跟着价格走：4,026.47 旁边是 +8.05，不是 +8.0500。 */
export function fmtDelta(v: Numeric, price: string | number, digits = priceDigits(Number(price))): string {
  const n = toNumber(v);
  return n === null ? '—' : signed(n, digits);
}

/** 上游没给成交量时，服务端填的是 0；写成“0”会被当成真的没人交易。 */
export function fmtVolume(v: number | null | undefined): string {
  if (!v || !Number.isFinite(v)) return '—';
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(2)}万`;
  return String(v);
}

export const sign = (v: Numeric): 'up' | 'down' | 'flat' => {
  const n = toNumber(v);
  return !n ? 'flat' : n > 0 ? 'up' : 'down';
};

const STAMP =
  /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * 全站唯一的时间解析。没写时区的一律是北京时间（金十的快讯、资讯和日历都这么给）；
 * 直接交给 new Date 会按访客电脑的时区理解，在纽约打开就差十二个小时。认不出来返回 NaN。
 */
export function parseTime(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') return raw;
  const m = STAMP.exec(raw?.trim() ?? '');
  if (!m) return NaN;
  const [, year, month, day, hour = '0', minute = '00', second = '00', zone = '+08:00'] = m;
  const two = (v: string) => v.padStart(2, '0');
  const offset = zone.replace(/(\d{2})(\d{2})$/, '$1:$2'); // +0800 这种写法有的浏览器不认
  return Date.parse(`${year}-${two(month!)}-${two(day!)}T${two(hour)}:${minute}:${second}${offset}`);
}

/** 全站统一用北京时间显示，与金十的数据口径一致；认不出来的时间显示占位符。 */
function beijing(options: Intl.DateTimeFormatOptions): (raw: string | number | null | undefined) => string {
  const format = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, ...options });
  return (raw) => {
    const t = parseTime(raw);
    return Number.isFinite(t) ? format.format(t) : '—';
  };
}

export const bjTime = beijing({ hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const bjHM = beijing({ hour: '2-digit', minute: '2-digit' });
export const bjDate = beijing({ month: '2-digit', day: '2-digit' });
export const bjWeekday = beijing({ weekday: 'short' });
const bjYmd = beijing({ year: 'numeric', month: '2-digit', day: '2-digit' });

/** 研究条目有的只给到哪一天，没有钟点。 */
export const hasClock = (raw: string | number): boolean =>
  typeof raw === 'number' || STAMP.exec(raw.trim())?.[4] !== undefined;

/** 日期，不是今年的写上年份。 */
export function bjDay(raw: string | number, now = Date.now()): string {
  const day = bjYmd(raw);
  return day.startsWith(bjYmd(now).slice(0, 5)) ? day.slice(5) : day;
}

/** 日期加钟点；没给钟点的只写日期，不编一个零点出来。 */
export const bjFull = (raw: string | number, now = Date.now()): string =>
  hasClock(raw) && Number.isFinite(parseTime(raw)) ? `${bjDay(raw, now)} ${bjTime(raw)}` : bjDay(raw, now);

export function ago(ts: number, now: number): string {
  if (!Number.isFinite(ts)) return '—';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  return `${Math.floor(s / 86400)}天前`;
}

/** 越短写得越细：64 秒写成“1min”、4.6 分钟写成“5min”，就把真实的刷新代价抹掉了。 */
export function fmtInterval(ms: number): string {
  if (!(ms > 0)) return '按需';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 120_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${(ms / 60_000).toFixed(ms < 600_000 ? 1 : 0)}min`;
}

export function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h${String(m).padStart(2, '0')}m`;
}

/** 财经日历里 "-0.4" 这类值直接展示，null/空串统一成占位符。 */
export const dash = (v: string | null | undefined): string => (v === null || v === undefined || v === '' ? '—' : v);
