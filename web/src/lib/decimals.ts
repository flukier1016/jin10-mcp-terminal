import { useMemo, useState } from 'react';
import { priceDecimals, type KlineSnapshot } from './kline';
import type { QuoteTick } from './useStream';

/** 品种代码到小数位。 */
export type Decimals = ReadonlyMap<string, number>;

/**
 * 每个品种的价格写几位小数：见过的报价和 K 线里最多的那个，只增不减。
 * 上游会省掉末尾的 0，只看眼前这一笔的话，同一个价会这里四位、那里五位，还一会儿一变。
 * 没有变宽的就返回原来那份。
 */
export function widen(
  seen: Decimals,
  quotes: ReadonlyMap<string, QuoteTick>,
  klines: ReadonlyArray<KlineSnapshot | null>,
): Decimals {
  const next = new Map(seen);
  const note = (code: string, prices: Parameters<typeof priceDecimals>[0]) =>
    next.set(code, Math.max(next.get(code) ?? 0, priceDecimals(prices)));
  for (const [code, { quote }] of quotes) note(code, [quote]);
  for (const k of klines) if (k?.bars.length) note(k.code, k.bars);
  return [...next].some(([code, digits]) => digits !== seen.get(code)) ? next : seen;
}

/** 整个页面共用的一份，主报价、自选、热力格和图表坐标轴都从这里取。 */
export function useDecimals(quotes: ReadonlyMap<string, QuoteTick>, ...klines: Array<KlineSnapshot | null>): Decimals {
  const [seen, setSeen] = useState<Decimals>(new Map());
  const next = useMemo(() => widen(seen, quotes, klines), [seen, quotes, ...klines]);
  if (next !== seen) setSeen(next);
  return next;
}
