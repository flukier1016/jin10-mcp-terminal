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

/** 轮询再慢也不该慢过这个间隔；除非剩下的次数按它也撑不到零点，那就均匀铺开。 */
export const SLOWEST_MS = 5 * MINUTE_MS;

/** 补齐落下的品种最多动用这么多的富余。比默认给访客的三成多留一截，访客把他们那份用光了，换日、开盘也还能马上补。 */
const SPRINT_RATIO = 0.5;

export function beijingDayKey(now = Date.now()): string {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function msUntilBeijingMidnight(now = Date.now()): number {
  const shifted = now + BEIJING_OFFSET_MS;
  return DAY_MS - (shifted % DAY_MS);
}

/** 一天的账。 */
interface Book {
  day: string;
  counts: Map<string, number>;
  synced: Record<string, number>;
  presumedShare: number;
  blocked: Map<string, number>;
  refusals: Map<string, number>;
}

export class QuotaLedger {
  private day = beijingDayKey();
  private counts = new Map<string, number>();
  /** 上一次读写账本文件时各工具的次数，用来看出别的进程又记了多少。 */
  private synced: Record<string, number> = {};
  /**
   * 启动时找不到账本的话，按一天已经过去的比例当作用掉了，只用来定节奏。
   *
   * 账本放在临时目录、白天重新部署时就会丢。真当成一次没用过，会照着“全天额度留给剩下几小时”加速跑，
   * 傍晚撞上上游的硬上限，行情一直停到零点。
   */
  private presumedShare = 0;
  /** 被上游明确拒绝（今日额度耗尽）的工具 → 停到什么时候再探一次。到点了也先留着，探通才算恢复。 */
  private blocked = new Map<string, number>();
  /** 工具 → 接连被拒了几次。 */
  private refusals = new Map<string, number>();
  /** 工具 → 上次探通的时间。账本文件里比这更早的封停已经不作数。 */
  private reopened = new Map<string, number>();
  private persistenceError: string | null = null;
  /** 刚翻过去那一天的账。系统时钟偶尔会跳到别的日子又跳回来，那时要接着原来的记，不能从零开始。 */
  private lastBook: Book | null = null;

  /**
   * @param demandRatio 访客临时触发的调用（翻历史 K 线、加载更多等）最多能动用剩余额度的多少。
   *   常驻轮询和访客共用同一份额度，不设上限的话一个人不停翻历史 K 线就能让所有人的行情停到第二天。
   */
  constructor(
    private readonly limit: number,
    private readonly reserveRatio: number,
    private readonly sustainHours: number,
    private readonly stateFile?: string,
    private readonly demandRatio = 1,
  ) {
    if (!this.restore()) this.presumedShare = 1 - this.plannedLeft();
  }

  /** 扣掉安全垫后，每天真正打算用的次数。 */
  get budget(): number {
    return Math.max(0, this.limit - Math.ceil(this.limit * this.reserveRatio));
  }

  /**
   * 按计划的节奏，这时候额度还应该剩几成。和 suggestIntervalMs 是同一条曲线：
   * 铺满 24 小时是匀速；铺得更短时，先按剩余额度的固定比例花（越花越慢），离零点不到那么久了再匀速花完，
   * 中途总会留够按最慢的间隔跑到零点的次数。
   */
  private plannedLeft(): number {
    const left = msUntilBeijingMidnight();
    const span = Math.min(this.sustainHours * HOUR_MS, DAY_MS);
    const curve = Math.exp(-(DAY_MS - Math.max(left, span)) / span) * Math.min(1, left / span);
    return Math.max(curve, Math.min(left / DAY_MS, left / SLOWEST_MS / this.budget));
  }

  private roll(): void {
    const today = beijingDayKey();
    if (today === this.day) return;
    const { day, counts, synced, presumedShare, blocked, refusals, lastBook } = this;
    const back = lastBook?.day === today ? lastBook : null;
    this.lastBook = { day, counts, synced, presumedShare, blocked, refusals };
    this.day = today;
    this.counts = back?.counts ?? new Map();
    this.synced = back?.synced ?? {};
    this.presumedShare = back?.presumedShare ?? 0;
    this.blocked = back?.blocked ?? new Map();
    this.refusals = back?.refusals ?? new Map();
    this.persist();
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

  /** 现在还能不能调用。访客临时触发的调用只能动用富余的那部分。 */
  canSpend(tool: string, onDemand = false): boolean {
    return onDemand ? this.hasSlack(tool, this.demandRatio) : this.spendable(tool) > 0;
  }

  /** 轮询自己能不能连着多取一批，把落下的品种一口气补齐。不够富余就按正常节奏慢慢来，反复重启也不会把当天用光。 */
  canSprint(tool: string): boolean {
    return this.hasSlack(tool, SPRINT_RATIO);
  }

  /**
   * 剩下的够不够常驻轮询按正常节奏的 (1 - ratio) 跑到零点。
   * 看的是“还剩多少”而不是“已经多用了多少”，所以傍晚再集中查询也只会让刷新变慢，不会让它停下来。
   */
  private hasSlack(tool: string, ratio: number): boolean {
    const keep = Math.round(this.budget * (1 - ratio) * this.plannedLeft());
    return this.spendable(tool) - this.budget * this.presumedShare > keep;
  }

  record(tool: string): void {
    this.roll();
    this.counts.set(tool, (this.counts.get(tool) ?? 0) + 1);
    this.persist();
  }

  /** 记过账但最后根本没发出去的调用，退回一次。 */
  refund(tool: string): void {
    this.roll();
    const used = this.counts.get(tool) ?? 0;
    if (!used) return;
    this.counts.set(tool, used - 1);
    this.persist();
  }

  /**
   * 上游回了“今日该工具调用次数已达上限”，本地先停下来。
   *
   * 不直接封到明天：刚过零点就被拒，多半只是两边时钟差几秒，封一整天太冤。
   * 先隔五分钟探一次，之后越隔越久，最长一小时：代价最多二十几次被拒的调用，换来额度恢复后自动续上。
   */
  markExhausted(tool: string): void {
    // 几路同时在调会一起被拒，封停期里到的都是封停之前发出去的，只算一次
    if (this.isBlocked(tool)) return;
    const refusals = (this.refusals.get(tool) ?? 0) + 1;
    this.refusals.set(tool, refusals);
    const sinceMidnight = DAY_MS - msUntilBeijingMidnight();
    const wait = Math.min(HOUR_MS, 5 * MINUTE_MS * 2 ** (refusals - 1), Math.max(2 * MINUTE_MS, sinceMidnight));
    this.blocked.set(tool, Date.now() + wait);
    this.persist();
  }

  /** 上游又肯答了。封停期内到的答复不算，那是封停之前就发出去的。 */
  markAvailable(tool: string): void {
    if (!this.blocked.has(tool) || this.isBlocked(tool)) return;
    this.blocked.delete(tool);
    this.refusals.delete(tool);
    this.reopened.set(tool, Date.now());
    this.persist();
  }

  isBlocked(tool: string): boolean {
    this.roll();
    return Date.now() < (this.blocked.get(tool) ?? 0);
  }

  /**
   * 按剩余额度算出建议轮询间隔。
   *
   * 额度零点清零、过期作废，所以要铺满的时长取“sustainHours 小时”和“离零点还有多久”里较短的：
   * 默认 24 小时下全天稳定在同一个间隔（64 秒），既不会提前断供，也不会剩一大截白白作废。
   * 小于 24 时起步更快，随后随余额放慢；大于 24 表示只肯用掉一部分（48 = 每天用一半左右）。
   *
   * 剩下的次数连按最慢的间隔都撑不到零点时，不管哪个档位都改成均匀铺到零点，宁可几个小时一次也不提前断供。
   */
  suggestIntervalMs(tool: string, min: number): number {
    if (!this.spendable(tool)) return SLOWEST_MS;
    const toMidnight = msUntilBeijingMidnight();
    const even = toMidnight / Math.max(1, this.spendable(tool) - this.budget * this.presumedShare);
    if (even >= SLOWEST_MS) return Math.round(even);

    const planned = this.budget * Math.min(1, 24 / this.sustainHours) * (1 - this.presumedShare) - this.used(tool);
    const horizon = Math.min(this.sustainHours * HOUR_MS, toMidnight);
    const pace = planned > 0 ? horizon / planned : SLOWEST_MS;
    return Math.round(Math.max(min, Math.min(SLOWEST_MS, pace)));
  }

  snapshot(tools: Array<{ tool: string; intervalMs: number }>): QuotaSnapshot {
    this.roll();
    const list: ToolQuota[] = tools.map(({ tool, intervalMs }) => {
      // 上游说用完了就按用完显示，哪怕本地只数到一半（同一个 token 可能还有别处在用）；
      // 直到探通为止，免得每次试探时先跳回“还有剩”、被拒后又归零
      const spent = this.blocked.has(tool);
      return {
        tool,
        used: spent ? this.limit : this.used(tool),
        limit: this.limit,
        remaining: spent ? 0 : this.remaining(tool),
        spendable: spent ? 0 : this.spendable(tool),
        intervalMs,
      };
    });
    return { day: this.day, resetInMs: msUntilBeijingMidnight(), tools: list };
  }

  get persistenceStatus(): { enabled: boolean; ok: boolean; error: string | null } {
    return {
      enabled: Boolean(this.stateFile),
      ok: Boolean(this.stateFile) && this.persistenceError === null,
      error: this.persistenceError,
    };
  }

  /** 返回是否知道今天用了多少：读到今天的账，或者读到以前的账（说明今天还没动过）都算。 */
  private restore(): boolean {
    if (!this.stateFile) return false;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const saved = this.absorb();
      // 写着将来的日子（系统时钟跳过），或者没有次数，都等于不知道今天用了多少
      if (!saved?.counts || saved.day! > this.day) return false;
      if (saved.day === this.day && Number.isFinite(saved.presumedShare)) {
        this.presumedShare = Math.min(1, Math.max(0, saved.presumedShare!));
      }
      this.persistenceError = null;
      return true;
    } catch {
      this.persistenceError = '额度状态读取失败，将在下次写入时重建';
      return false;
    }
  }

  /**
   * 把账本文件里别的进程记的部分并进来。命令行同步和服务端共用智堡的账，重新部署时新旧两个进程也会短暂并存，
   * 各写各的会把对方刚记的次数和封停状态盖掉。返回文件内容，没有可用的账本时返回 null。
   */
  private absorb(): Partial<LedgerState> | null {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return null;
    const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<LedgerState>;
    if (saved.version !== 1 || typeof saved.day !== 'string') return null;
    if (saved.day !== this.day) return saved;
    for (const [tool, count] of Object.entries(saved.counts ?? {})) {
      if (!Number.isFinite(count) || count < 0) continue;
      const byOthers = Math.trunc(count) - (this.synced[tool] ?? 0);
      this.counts.set(tool, Math.max(0, (this.counts.get(tool) ?? 0) + byOthers));
      this.synced[tool] = Math.trunc(count);
    }
    for (const tool of saved.blocked ?? []) {
      if (typeof tool !== 'string' || !tool) continue;
      // 旧版本只记了名字，没有恢复时间，按一小时后再探处理
      const until = saved.blockedUntil?.[tool] ?? Date.now() + HOUR_MS;
      if (until <= (this.reopened.get(tool) ?? 0)) continue;
      this.blocked.set(tool, Math.max(until, this.blocked.get(tool) ?? 0));
    }
    return saved;
  }

  private persist(): void {
    if (!this.stateFile) return;
    try {
      this.absorb();
    } catch {
      // 读不出来就不并，下面照常写一份新的
    }
    const temp = `${this.stateFile}.${process.pid}.tmp`;
    const state: LedgerState = {
      version: 1,
      day: this.day,
      counts: Object.fromEntries(this.counts),
      presumedShare: this.presumedShare,
      blocked: [...this.blocked.keys()],
      blockedUntil: Object.fromEntries(this.blocked),
    };
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(temp, this.stateFile);
      this.synced = state.counts;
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

interface LedgerState {
  version: 1;
  day: string;
  counts: Record<string, number>;
  blocked: string[];
  /** 后加的两项，旧状态文件里没有。 */
  presumedShare?: number;
  blockedUntil?: Record<string, number>;
}
