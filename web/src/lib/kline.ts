import type { KlineBar, KlineSeries } from '../types';

export interface KlineSnapshot {
  code: string;
  bars: KlineBar[];
  /** 服务端取到这份数据的时刻。 */
  at: number;
}

/** 接口返回的 K 线。旧版服务端不带取数时刻，就用最后一根线的时间代替，误差不超过一分钟。 */
export function toSnapshot({ code, klines, _at }: KlineSeries): KlineSnapshot {
  const bars = klines ?? [];
  return { code, bars, at: _at ?? (bars.at(-1)?.time ?? 0) * 1000 };
}

/** 同一品种的 K 线有接口和推送两个来源，谁取得晚用谁，和谁先到无关。 */
export function newestKline(code: string, sources: Array<KlineSnapshot | null>): KlineSnapshot | null {
  const usable = sources.filter((s): s is KlineSnapshot => s?.code === code && s.bars.length > 0);
  return usable.sort((a, b) => b.at - a.at)[0] ?? null;
}

/** 该留几位小数：照着报价本身的写法来，1.13990 就是五位。K 线和报价都可以放进来。 */
export function priceDecimals(prices: Array<Pick<KlineBar, 'open' | 'high' | 'low' | 'close'>>): number {
  const digits = prices.flatMap((b) => [b.open, b.high, b.low, b.close]).map((v) => String(v).split('.')[1]?.length ?? 0);
  return Math.min(6, Math.max(2, ...digits));
}
