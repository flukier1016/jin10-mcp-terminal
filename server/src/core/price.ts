import { parseTime } from './time.js';
import type { KlineBar, Quote } from '../types.js';

/** 停盘超过这么久再开，今开多半已经换了。午休也会超过，顶多多取一次完整报价。 */
const SESSION_GAP_MS = 45 * 60_000;

/**
 * 涨跌是跟哪个价格比出来的。
 *
 * 上游没写明是按今开还是按昨收，所以不猜：用同一份报价里的“现价减涨跌额”反推，再和涨跌幅核对一遍。
 * 对不上或缺数据时退回今开；今开也没有就返回 null，涨跌留空好过编一个。
 */
export function changeBase(quote: Quote): number | null {
  const base = Number(quote.close) - Number(quote.ups_price);
  const matches = Math.abs((Number(quote.ups_price) / base) * 100 - Number(quote.ups_percent)) <= 0.02;
  if (quote.ups_price && quote.ups_percent && base && matches) return base;
  const open = Number(quote.open);
  return open && Number.isFinite(open) ? open : null;
}

/** 报价之后停过盘又重新开了的话，返回开盘那根分钟线的时间（秒）；没停过返回 null。 */
export function reopenedSince(quote: Quote, bars: KlineBar[]): number | null {
  let last = parseTime(quote.time);
  let reopened: number | null = null;
  for (const { time } of bars) {
    const at = time * 1000;
    if (at <= last) continue;
    if (at - last >= SESSION_GAP_MS) reopened = time;
    last = at;
  }
  return reopened;
}

/**
 * 用报价之后的分钟线把它往前推：现价取最后一根，最高最低把中间每一根都算进去（只看最后一根会漏掉尖峰，
 * 和同屏的图表对不上），涨跌按同一个基准重算。成交量是分钟量不是累计量，保持原值。
 *
 * 分钟线还没有报价新时原样返回，价格不能倒退。
 *
 * @param takenAt 取到这份报价的时刻，报价自带的时间读不懂时用它比新旧。
 * @param baseKnown 基准已经过期（刚过了一次停盘）就传 false，涨跌留空等下一份完整报价。
 */
export function withBars(quote: Quote, bars: KlineBar[], takenAt: number, baseKnown = true): Quote {
  const quotedAt = parseTime(quote.time) || takenAt;
  const newer = bars.filter((b) => (b.time + 60) * 1000 > quotedAt);
  const last = newer.at(-1);
  if (!last) return quote;

  const base = baseKnown ? changeBase(quote) : null;
  const diff = Number(last.close) - (base ?? 0);
  const digits = Math.max(...[quote.open, quote.close, quote.high, quote.low, last.close].map(decimalsOf));
  return {
    ...quote,
    close: last.close,
    high: newer.reduce((high, b) => pick(high, b.high, Math.max), quote.high),
    low: newer.reduce((low, b) => pick(low, b.low, Math.min), quote.low),
    ups_price: base === null ? '' : diff.toFixed(digits),
    ups_percent: base === null ? '' : ((diff / base) * 100).toFixed(2),
    time: new Date(Math.max(last.time * 1000, quotedAt)).toISOString(),
  };
}

/** 价格字符串的小数位，用来让重算出的涨跌额与原始精度一致。 */
function decimalsOf(price: string): number {
  const dot = price.indexOf('.');
  return dot === -1 ? 0 : Math.min(6, price.length - dot - 1);
}

/** 在两个价格字符串里取高或取低，保留原来的写法；其中一个不是数字就用另一个。 */
function pick(a: string, b: string, choose: (x: number, y: number) => number): string {
  if (!a || !Number.isFinite(Number(a))) return b;
  return choose(Number(a), Number(b)) === Number(a) ? a : b;
}
