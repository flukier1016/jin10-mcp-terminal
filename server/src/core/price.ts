import { parseTime } from './time.js';
import type { KlineBar, Quote } from '../types.js';

export interface QuoteSnapshot {
  quote: Quote;
  /** 价格最近一次核对的时间，get_quote 和分钟线都算。 */
  at: number;
  /** 最近一次 get_quote 的时间，0 表示还没取到过。今开只有它会给，隔夜不更新的话涨跌幅会一直按昨天的今开算。 */
  seededAt: number;
}

/** 停盘超过这么久再开，今开多半已经换了。午休也会超过，顶多多取一次完整报价。 */
const SESSION_GAP_MS = 45 * 60_000;
/** 取回来的分钟线够不到报价那一刻时，中间空着多半只是隔得久才更新一次；够隔一夜的（最短的也有十五个小时）才算停过盘。 */
const UNSEEN_GAP_MS = 12 * 60 * 60_000;
/** 刚开盘这段时间里，上游的完整报价自己也可能还没跟上；过了就信它。 */
const SETTLE_MS = 10 * 60_000;

/**
 * 涨跌是跟哪个价格比出来的。
 *
 * 上游没写明是按今开还是按昨收，所以不猜：用同一份报价里的“现价减涨跌额”反推，再和涨跌幅核对一遍。
 * 对不上或缺数据时退回今开；今开也没有就返回 null，涨跌留空好过编一个。
 */
export function changeBase(quote: Quote): number | null {
  const base = Number(quote.close) - Number(quote.ups_price);
  // 价格可以是负的（2020 年的原油），涨跌幅的正负跟着涨跌额走
  const matches = Math.abs((Number(quote.ups_price) / Math.abs(base)) * 100 - Number(quote.ups_percent)) <= 0.02;
  if (quote.ups_price && quote.ups_percent && base && matches) return base;
  const open = Number(quote.open);
  return open && Number.isFinite(open) ? open : null;
}

/**
 * 手上的完整报价是上一场的吗？是的话返回新一场开盘那根分钟线的时间（秒），否则返回 null。
 *
 * 看两件事：报价自带的时间之后停过盘又开了；而且它是开盘前，或刚开盘那几分钟取的。
 * 第二条防的是自带的时间不可靠，否则开盘很久之后取到的报价也会被一直当成旧的。
 */
export function reopenedSince({ quote, seededAt }: QuoteSnapshot, bars: KlineBar[]): number | null {
  let last = parseTime(quote.time);
  let gap = bars[0] && bars[0].time * 1000 <= last ? SESSION_GAP_MS : UNSEEN_GAP_MS;
  let reopened: number | null = null;
  for (const { time } of bars) {
    const at = time * 1000;
    if (at <= last) continue;
    if (at - last >= gap) reopened = time;
    last = at;
    gap = SESSION_GAP_MS;
  }
  return reopened !== null && seededAt < reopened * 1000 + SETTLE_MS ? reopened : null;
}

/**
 * 用报价之后的分钟线把它往前推：现价取最后一根，最高最低把中间每一根都算进去（只看最后一根会漏掉尖峰，
 * 和同屏的图表对不上），涨跌按同一个基准重算。成交量是分钟量不是累计量，保持原值。
 *
 * 分钟线还没有报价新时原样返回，价格不能倒退。还没走完的那一根只新到取回来的那一刻（barsAt），
 * 不能当成已经走到这一分钟的末尾，否则会盖掉在它之后取的报价。
 *
 * 报价是上一场的，今开就不能再用：今开和涨跌留空，最高最低只算新一场的，等下一份完整报价来补齐。
 */
export function withBars(snap: QuoteSnapshot, bars: KlineBar[], barsAt: number): Quote {
  const { quote, at } = snap;
  // 报价不可能来自取到它之后；自带的时间读不懂或跑到了未来，就按取到的时刻算
  const quotedAt = Math.min(parseTime(quote.time) || at, at);
  const newer = bars.filter((b) => Math.min((b.time + 60) * 1000, barsAt) > quotedAt);
  const last = newer.at(-1);
  if (!last) return quote;

  const reopened = reopenedSince(snap, bars);
  const start = reopened === null ? quote : { ...quote, open: '', high: '', low: '', ups_price: '' };
  const session = reopened === null ? newer : newer.filter((b) => b.time >= reopened);
  const base = changeBase(start);
  const diff = Number(last.close) - (base ?? 0);
  const digits = Math.max(...[quote.open, quote.close, quote.high, quote.low, last.close].map(decimalsOf));
  return {
    ...start,
    close: last.close,
    high: session.reduce((high, b) => pick(high, b.high, Math.max), start.high),
    low: session.reduce((low, b) => pick(low, b.low, Math.min), start.low),
    ups_price: base === null ? '' : diff.toFixed(digits),
    ups_percent: base === null ? '' : ((diff / Math.abs(base)) * 100).toFixed(2),
    time: new Date(Math.max(last.time * 1000, quotedAt)).toISOString(),
  };
}

/** 一份完整报价都没有时，先用分钟线给出现价。今开只有完整报价里有，涨跌和最高最低都留空，不拿最近一百分钟的来充数。 */
export function quoteFromBars(code: string, name: string, bars: KlineBar[]): Quote {
  const last = bars.at(-1)!;
  const blank = { open: '', high: '', low: '', volume: 0, ups_price: '', ups_percent: '' };
  return { code, name, time: new Date(last.time * 1000).toISOString(), close: last.close, ...blank };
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
