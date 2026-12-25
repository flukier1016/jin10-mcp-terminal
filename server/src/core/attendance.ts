/** 断开重连、换一张图只隔一眨眼，这么久之内回来不算离开过。 */
const BLINK_MS = 60_000;

/** 记着每样东西从什么时候起一直有人要。 */
export class Attendance {
  private readonly seen = new Map<string, { since: number; leftAt: number | null }>();

  /** 现在有人要的是这些。 */
  update(wanted: Iterable<string>): void {
    const now = Date.now();
    const present = new Set(wanted);
    for (const [key, entry] of this.seen) {
      if (!present.has(key)) entry.leftAt ??= now;
      if (entry.leftAt !== null && Math.abs(now - entry.leftAt) > BLINK_MS) this.seen.delete(key);
    }
    for (const key of present) {
      const entry = this.seen.get(key);
      if (entry) entry.leftAt = null;
      else this.seen.set(key, { since: now, leftAt: null });
    }
  }

  has(key: string): boolean {
    return this.seen.get(key)?.leftAt === null;
  }

  /** 一直有人要了多久，毫秒；现在没人要的算 0。 */
  lasted(key: string): number {
    return this.has(key) ? Date.now() - this.seen.get(key)!.since : 0;
  }
}
