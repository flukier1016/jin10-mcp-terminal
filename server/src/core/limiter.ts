import { beijingDayKey } from './quota.js';

interface Visitor {
  day: string;
  used: number;
  /** 还能连着用几次，随时间补回来。 */
  tokens: number;
  at: number;
}

export interface VisitorLimits {
  /** 每个访客每天最多触发多少次真实的上游调用。 */
  perDay: number;
  /** 允许的瞬时连发次数。 */
  burst?: number;
  /** 每隔多久补一次。 */
  refillMs?: number;
  maxVisitors?: number;
}

/**
 * 按访客限速，只在确实要花一次上游额度时才计数，命中缓存不算。
 *
 * 上游额度是大家共用的：没有这一层，一个人写个循环刷搜索，几分钟就能把当天的搜索次数全部用掉。
 */
export class VisitorLimiter {
  private readonly visitors = new Map<string, Visitor>();
  private readonly burst: number;
  private readonly refillMs: number;
  private readonly maxVisitors: number;

  constructor(private readonly limits: VisitorLimits) {
    this.burst = limits.burst ?? 20;
    this.refillMs = limits.refillMs ?? 3_000;
    this.maxVisitors = limits.maxVisitors ?? 5_000;
  }

  /** 放行返回 0，并记一次；否则返回还要等多少毫秒（当天次数用完时返回 Infinity）。 */
  take(id: string): number {
    const now = Date.now();
    const day = beijingDayKey(now);
    const seen = this.visitors.get(id);
    const visitor: Visitor = seen ?? { day, used: 0, tokens: this.burst, at: now };
    if (visitor.day !== day) Object.assign(visitor, { day, used: 0 });
    visitor.tokens = Math.min(this.burst, visitor.tokens + (now - visitor.at) / this.refillMs);
    visitor.at = now;

    // 重新写入排到最后，超量时先忘掉最久没来的
    this.visitors.delete(id);
    this.visitors.set(id, visitor);
    if (this.visitors.size > this.maxVisitors) this.visitors.delete(this.visitors.keys().next().value!);

    if (visitor.used >= this.limits.perDay) return Infinity;
    if (visitor.tokens < 1) return Math.ceil((1 - visitor.tokens) * this.refillMs);
    visitor.tokens -= 1;
    visitor.used += 1;
    return 0;
  }

  /** 退还一次：最后没花到上游的额度，当天的次数就不该少。点得太快还是要等。 */
  giveBack(id: string): void {
    const visitor = this.visitors.get(id);
    if (visitor?.used) visitor.used -= 1;
  }

  get size(): number {
    return this.visitors.size;
  }
}
