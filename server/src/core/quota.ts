import fs from 'node:fs';
import path from 'node:path';
import type { QuotaSnapshot, ToolQuota } from '../types.js';

/**
 * 每工具每日调用额度跟踪。
 *
 * 金十的限流口径是"每用户每工具每天 1500 次，按北京时间自然日重置"，
 * 因此这里的日界线固定用 UTC+8 计算，而不是服务器本地时区。
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const BEIJING_OFFSET_MS = 8 * HOUR_MS;

export function beijingDayKey(now = Date.now()): string {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function msUntilBeijingMidnight(now = Date.now()): number {
  const shifted = now + BEIJING_OFFSET_MS;
  return DAY_MS - (shifted % DAY_MS);
}

export class QuotaLedger {
  private day = beijingDayKey();
  private counts = new Map<string, number>();
  /** counts 里由访客临时触发的那部分（翻历史 K 线、加载更多等），单独设上限。 */
  private demand = new Map<string, number>();
  /** 被上游明确拒绝（今日额度耗尽）的工具 → 停到什么时候再探一次。 */
  private blocked = new Map<string, number>();
  private persistenceError: string | null = null;

  /**
   * @param demandRatio 访客临时触发的调用最多占每日可用额度的比例。常驻轮询和访客共用同一份
   *   额度，不设上限的话一个人不停翻历史 K 线就能让所有人的行情停到第二天。
   */
  constructor(
    private readonly limit: number,
    private readonly reserveRatio: number,
    private readonly sustainHours: number,
    private readonly stateFile?: string,
    private readonly demandRatio = 1,
  ) {
    this.restore();
  }

  /** 扣掉安全垫后，每天真正打算用的次数。 */
  private get budget(): number {
    return Math.max(0, this.limit - Math.ceil(this.limit * this.reserveRatio));
  }

  private roll(): void {
    const today = beijingDayKey();
    if (today !== this.day) {
      this.day = today;
      this.counts.clear();
      this.demand.clear();
      this.blocked.clear();
      this.persist();
    }
  }

  used(tool: string): number {
    this.roll();
    return this.counts.get(tool) ?? 0;
  }

  remaining(tool: string): number {
    return this.isBlocked(tool) ? 0 : Math.max(0, this.limit - this.used(tool));
  }

  /** 扣除安全垫后真正可花的次数。 */
  spendable(tool: string): number {
    return Math.max(0, this.remaining(tool) - (this.limit - this.budget));
  }

  canSpend(tool: string, onDemand = false): boolean {
    if (this.spendable(tool) <= 0) return false;
    return !onDemand || (this.demand.get(tool) ?? 0) < Math.floor(this.budget * this.demandRatio);
  }

  record(tool: string, onDemand = false): void {
    this.roll();
    this.counts.set(tool, (this.counts.get(tool) ?? 0) + 1);
    if (onDemand) this.demand.set(tool, (this.demand.get(tool) ?? 0) + 1);
    this.persist();
  }

  /**
   * 上游回了“今日该工具调用次数已达上限”，本地先停下来。
   *
   * 不直接封到明天：刚过零点就被拒，多半只是两边时钟差几秒，封一整天太冤；
   * 其余时候每小时探一次，代价最多二十几次被拒的调用，换来额度恢复后自动续上。
   */
  markExhausted(tool: string): void {
    this.roll();
    const sinceMidnight = DAY_MS - msUntilBeijingMidnight();
    this.blocked.set(tool, Date.now() + Math.min(HOUR_MS, Math.max(2 * MINUTE_MS, sinceMidnight)));
    this.persist();
  }

  isBlocked(tool: string): boolean {
    this.roll();
    const until = this.blocked.get(tool);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.blocked.delete(tool);
    return false;
  }

  /**
   * 按剩余额度算出建议轮询间隔。
   *
   * 额度零点清零、过期作废，所以要铺满的时长取“sustainHours 小时”和“离零点还有多久”里较短的：
   * 默认 24 小时下全天稳定在同一个间隔（64 秒），既不会提前断供，也不会剩一大截白白作废。
   * 小于 24 时起步更快，随后随余额放慢；大于 24 表示只肯用掉一部分（48 = 每天最多用一半）。
   */
  suggestIntervalMs(tool: string, min: number, max: number): number {
    const planned = this.budget * Math.min(1, 24 / this.sustainHours) - this.used(tool);
    const left = Math.min(this.spendable(tool), planned);
    if (left <= 0) return max;
    const horizon = Math.min(this.sustainHours * HOUR_MS, msUntilBeijingMidnight());
    return Math.min(max, Math.max(min, Math.round(horizon / left)));
  }

  snapshot(tools: Array<{ tool: string; intervalMs: number }>): QuotaSnapshot {
    this.roll();
    const list: ToolQuota[] = tools.map(({ tool, intervalMs }) => ({
      tool,
      // 上游说用完了就按用完显示，哪怕本地只数到一半（同一个 token 可能还有别处在用）
      used: this.isBlocked(tool) ? this.limit : this.used(tool),
      limit: this.limit,
      remaining: this.remaining(tool),
      spendable: this.spendable(tool),
      intervalMs,
    }));
    return { day: this.day, resetInMs: msUntilBeijingMidnight(), tools: list };
  }

  get persistenceStatus(): { enabled: boolean; ok: boolean; error: string | null } {
    return {
      enabled: Boolean(this.stateFile),
      ok: Boolean(this.stateFile) && this.persistenceError === null,
      error: this.persistenceError,
    };
  }

  private restore(): void {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<LedgerState>;
      if (raw.version !== 1 || raw.day !== this.day) return;
      restoreCounts(this.counts, raw.counts);
      restoreCounts(this.demand, raw.demand);
      for (const tool of raw.blocked ?? []) {
        // 旧版本只记了名字，没有恢复时间，按一小时后再探处理
        if (typeof tool === 'string' && tool) this.blocked.set(tool, raw.blockedUntil?.[tool] ?? Date.now() + HOUR_MS);
      }
      this.persistenceError = null;
    } catch {
      this.persistenceError = '额度状态读取失败，将在下次写入时重建';
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    const state: LedgerState = {
      version: 1,
      day: this.day,
      counts: Object.fromEntries(this.counts),
      demand: Object.fromEntries(this.demand),
      blocked: [...this.blocked.keys()],
      blockedUntil: Object.fromEntries(this.blocked),
    };
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temp, this.stateFile);
      this.persistenceError = null;
    } catch {
      this.persistenceError = '额度状态写入失败，重启后计数可能丢失';
      try {
        fs.unlinkSync(temp);
      } catch {
        // 临时文件可能尚未创建
      }
    }
  }
}

function restoreCounts(target: Map<string, number>, saved: Record<string, number> | undefined): void {
  for (const [tool, count] of Object.entries(saved ?? {})) {
    if (Number.isFinite(count) && Number(count) >= 0) target.set(tool, Math.trunc(Number(count)));
  }
}

interface LedgerState {
  version: 1;
  day: string;
  counts: Record<string, number>;
  blocked: string[];
  /** 后加的两项，旧状态文件里没有。 */
  demand?: Record<string, number>;
  blockedUntil?: Record<string, number>;
}
