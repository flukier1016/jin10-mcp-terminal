import type { Coverage, UniverseMeta } from './api';

const MINUTE = 60_000;

/**
 * 多久没更新才算旧：按这个品种该有的刷新周期放宽一半，最短 15 分钟，最长 90 分钟。
 * 不能写死一个数：三十三个品种轮一遍本来就要半小时，有人看图表时要一小时。
 *
 * coreCycleMs 说的是核心里权重最高的那几个；白银、恒指权重低一档，轮到得少，要按自己的权重算，否则会误标。
 */
export function staleAfter(
  code: string,
  meta: Pick<UniverseMeta, 'core' | 'instruments'> | null,
  cov: Pick<Coverage, 'coreCycleMs' | 'cycleMs'> | undefined,
): number {
  // 还不知道多久刷新一次，就按最宽的来，不冤枉它
  if (!cov) return 90 * MINUTE;
  const weight = meta?.instruments.find((i) => i.code === code)?.weight;
  const cycle = meta?.core.includes(code)
    ? Math.max(cov.coreCycleMs, weight ? cov.cycleMs / weight : 0)
    : cov.cycleMs;
  return Math.min(90 * MINUTE, Math.max(15 * MINUTE, 1.5 * cycle));
}
