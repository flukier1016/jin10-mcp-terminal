/**
 * 上游时间的统一解析。
 *
 * 金十的时间有两种写法：带时区的 ISO（`2026-07-23T12:34:56+08:00`）和不带时区的
 * 北京时间（`2026-07-23 12:34`）。后一种直接交给 Date.parse 会按服务器本地时区理解，
 * 部署在 UTC 机器上就整整差 8 小时，所以全部走这里。
 */
const BEIJING_LOCAL = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/;

const WITH_ZONE = /^\d{4}-\d{2}-\d{2}[T\s].*(?:Z|[+-]\d{2}:?\d{2})$/i;

/** 解析成毫秒时间戳；认不出来返回 NaN，由调用方决定怎么兜底。 */
export function parseTime(raw: unknown): number {
  if (typeof raw !== 'string') return NaN;
  const text = raw.trim();
  const m = BEIJING_LOCAL.exec(text);
  // Date.parse 对“待定 5”这种也会硬凑出一个日期来，所以只有写明时区的才交给它
  if (!m) return WITH_ZONE.test(text) ? Date.parse(text) : NaN;
  const pad = (v: string | undefined) => (v ?? '0').padStart(2, '0');
  return Date.parse(`${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${pad(m[5])}:${pad(m[6])}+08:00`);
}

/**
 * 换成北京时间的统一写法，存进库里直接按文字比就是先后。
 *
 * 上游只给日期的还是只有日期，不替它编一个零点；认不出来的给空，排在最后。
 */
export function sortableTime(raw: string): string {
  const at = parseTime(raw);
  if (!Number.isFinite(at)) return '';
  const beijing = new Date(at + 8 * 3_600_000).toISOString();
  return raw.includes(':') ? `${beijing.slice(0, 19)}+08:00` : beijing.slice(0, 10);
}
