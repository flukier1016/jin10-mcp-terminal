import { config } from '../config.js';
import type { FetchOptions, Jin10Service } from '../mcp/jin10.js';
import { Attendance } from './attendance.js';
import { beijingDayKey, type QuotaLedger } from './quota.js';
import type { StreamBus } from './bus.js';
import { McpProtocolError, McpRateLimitError, McpToolError, McpTransportError } from '../mcp/client.js';
import { spentNothing, toPublicError } from './errors.js';
import { flashKey, mergeLatest, pageBefore, takeFresh, unbroken } from './feed.js';
import { quoteFromBars, reopenedSince, withBars, type QuoteSnapshot } from './price.js';
import { parseTime } from './time.js';
import { CORE_CODES, INSTRUMENT_BY_CODE, weightOf, type Scope } from './universe.js';
import type { CalendarEvent, FlashItem, KlineBar, NewsItem, Quote, QuoteCode } from '../types.js';

export interface KlineSnapshot {
  name: string;
  bars: KlineBar[];
  at: number;
}

type PollKey = keyof typeof config.poll;
type LoopKey = PollKey | 'codes';

interface Loop {
  /** 跑一轮，返回多少毫秒后再来。 */
  tick: () => Promise<number>;
  timer: NodeJS.Timeout | null;
  running: boolean;
  /** 在途时又被催了一次：跑完马上再来一轮，而不是另起一条。 */
  again: boolean;
  /** 连着失败了几次。 */
  failures: number;
  /** 其中有几次是在上游最近一次恢复之后。 */
  misses: number;
  /** 上游明说了要等多久，恢复之后也不提前去试。 */
  held: boolean;
}

/** 别的通道通着、它却一直失败，就是它自己的问题；上游刚恢复、它还没来得及重试的不算。连着碰上两个坏品种是常事，也不算。 */
const isStuck = ({ failures, misses }: Loop): boolean => failures >= 3 && misses >= 1;

/** 给人看的通道名。 */
const LABEL_OF: Partial<Record<LoopKey, string>> = {
  quote: '完整报价',
  kline: 'K 线',
  flash: '快讯',
  news: '资讯',
  calendar: '财经日历',
};

const TOOL_OF = {
  quote: 'get_quote',
  kline: 'get_kline',
  flash: 'list_flash',
  news: 'list_news',
  calendar: 'list_calendar',
} as const;

const MINUTE = 60_000;

/** 冷启动冲刺的调用间隔。 */
const COLD_START_MS = 800;
/** 失败后第一次重试的等待，之后翻倍到上限；额度用完时也按上限再来看，零点一过很快就能续上。 */
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 5 * MINUTE;
/** 单个品种取不到时先歇这么久，之后翻倍。 */
const BENCH_MIN_MS = MINUTE;
const BENCH_MAX_MS = 60 * MINUTE;
/** 上游接连这么多次说内置品种不行，才信它真的不给，以后只偶尔试试。 */
const SLOW_AFTER = 3;
/** 同一通道连续这么多个内置品种都被上游拒绝，就当成通道本身有问题，整体退避。 */
const BAD_CODE_STREAK = 3;
/** 偶尔一两次失败很常见，中间没有一次成功、连着失败这么多次，才告诉用户上游断了。 */
const OUTAGES_TO_REPORT = 3;
/** 维护结束后给被牵连的品种一次马上重试的机会，隔这么久才能再给一次。 */
const PARDON_MS = 60 * MINUTE;
/** 超时、500 要在这么多轮里都出现，才算品种自己的问题：只有一轮，多半是正好赶上上游出故障。 */
const STRIKES_TO_BENCH = 2;
/** 一直被拒的品种最多占这么多分之一的调用，免得几个坏代码把别人的刷新挤掉。 */
const RETRY_SHARE = 5;
/** 访客打开图表时，这么新的 K 线直接复用。 */
const KLINE_FRESH_MS = 30_000;
/** 正在被人看的图表每分钟补一次就够（一分钟才多一根线）；留 5 秒余量给定时器抖动。 */
const CHART_REFRESH_MS = MINUTE;
const CHART_DUE_MS = CHART_REFRESH_MS - 5_000;
/** 一直有人在看的图，常驻轮询每分钟都在补；新来的人用手上的就行，不必为他另取。 */
const CHART_KEPT_MS = CHART_REFRESH_MS + 15_000;
const MAX_KLINE_SNAPSHOTS = 60;
/** 轮询覆盖不到的品种，手动查询的结果最多复用这么久。 */
const UNCOVERED_FRESH_MS = MINUTE;
const CODES_REFRESH_MS = 6 * 60 * MINUTE;
/** 访客加进来的品种，合起来最多占这么多的轮次。加得再多，大家都在看的也还有三分之二。 */
const GUEST_SHARE = 1 / 3;
/** 访客新加的品种，手上的报价比这还旧就现取一份。 */
const GUEST_FRESH_MS = 30 * MINUTE;
/** 比正常周期晚了一倍还没更新，说明断过网、停过轮询，或刚切回全量，值得一口气补齐。 */
const OVERDUE = 2;
/** 刚开盘、上游的完整报价还没跟上时，隔这么久再要一次。 */
const RESEED_MS = 3 * MINUTE;
/**
 * 外汇换日时整组重取一遍，隔这么久才能再来一次：万一哪个品种的今开老在变，也花不了多少额度。
 * 上游要慢一阵才给新今开的品种，也只追这么久：可能它的今开真的没变。
 */
const FX_ROLL_MS = 60 * MINUTE;

/**
 * 额度感知的轮询调度器。
 *
 * 设计要点：
 *  1. 24/7 常驻：SUSTAIN_HOURS=24 时，间隔正好落在 86400s / 1350 次 ≈ 64 秒，
 *     即把每个工具的日额度铺满一整天而不会提前耗尽。
 *  2. get_quote 与 get_kline 是两套独立的 1500/天额度。用 get_quote 播种拿到
 *     今开/名称，之后用 get_kline 只取最新分钟线的收盘价并按今开重算涨跌幅 ——
 *     等效把行情刷新吞吐翻倍到 2700 次/天。
 *  3. 选品种用"加权最陈旧优先"，而不是固定环形轮转：新加入的品种立刻被补齐，
 *     宏观锚（黄金/原油/美元/美股/中国）靠权重拿到更高的刷新频率。
 *     报价通道看“多久没取过完整报价”，保证每个品种的今开都会定期更新；
 *     K 线通道看“价格多久没核对过”，自然落在两次完整报价的中间。
 *  4. 每条通道任何时刻只有一条执行链；访客进出只会让它提前跑，不会叠加出第二条。
 *  5. 单个品种取不到只罚它自己歇着，连接故障才让整条通道退避。超时、500 这类分不清是谁的问题，
 *     就换别的品种试：换了能取到，多半是刚才那几个品种的问题；换了也不行，才是上游的问题。
 */
export class Scheduler {
  private readonly loops = new Map<LoopKey, Loop>();
  private readonly intervals: NodeJS.Timeout[] = [];
  private offBus: (() => void) | null = null;
  private stopped = false;

  /** 行情最新快照，新连接进来可立即回填而不必额外调用。 */
  readonly quotes = new Map<string, QuoteSnapshot>();
  /** 聚焦品种的 K 线快照。 */
  readonly klines = new Map<string, KlineSnapshot>();
  /** 快讯滚动缓冲（按 url/id 去重）。 */
  readonly flashes: FlashItem[] = [];
  private readonly flashSeen = new Map<string, string>();
  readonly news: NewsItem[] = [];
  private readonly newsSeen = new Map<string, string>();
  /** 缓冲区从这一刻往后是连续的；更早的可能缺了一段（上游断了很久才恢复），不能当成完整的历史翻给人看。 */
  private readonly unbrokenSince = { flash: Infinity, news: Infinity };
  calendar: CalendarEvent[] = [];
  private calendarDay = '';
  codes: QuoteCode[] = [];
  /** 上次重读品种列表的时间。启动时那一次记成 0，不然刚启动就来的变动要等上一分钟。 */
  private codesReadAt: number | undefined;
  private listed = new Set<string>();

  /** 正在取的数据，同一份只算一次真实调用。 */
  private readonly inflight = new Map<string, Promise<unknown>>();
  /** 最近取不到的品种：先放一放，避免一个坏代码堵住整条通道。 */
  private readonly benched = new Map<string, { failures: number; until: number; err: unknown }>();
  /** 这一轮接连超时或报 500 的品种，还分不清是它们的问题还是上游的问题；换一个能取到，这一轮就结束。 */
  private readonly suspects = { quote: new Map<string, unknown>(), kline: new Map<string, unknown>() };
  /** 各品种在几轮里都这样，自己取到一次就清零。 */
  private readonly strikes = new Map<string, number>();
  private readonly pardonedAt = { quote: -Infinity, kline: -Infinity };
  private readonly badStreak = { quote: 0, kline: 0 };
  private readonly turns = { quote: 0, kline: 0 };
  /** 访客加进来的品种攒了几轮，攒满一轮就轮到他们一次。 */
  private readonly guestTurns = { quote: 0, kline: 0 };
  /** 正在被人看图表的品种，各有哪些访客在看。 */
  private charts = new Map<string, Set<string>>();
  /** 正在被人看的图，各从什么时候起一直有人看。 */
  private readonly watched = new Attendance();
  /** 每个访客排着队等现取的品种。 */
  private readonly queues = new Map<string, Set<string>>();
  /** 访客加进来的品种，各从什么时候起一直有人要。 */
  private readonly guests = new Attendance();
  /** 上次给每个访客补图表的时刻。 */
  private readonly servedAt = new Map<string, number>();
  /** 报价通道上一次正常轮到的时刻，和上一次插队补齐的时刻。 */
  private turnedAt = 0;
  private extraAt = 0;

  private lastError: string | null = null;
  private outages = 0;
  private reachable = false;
  private upstreamState: { mcp: 'up' | 'down' | 'connecting'; detail?: string } = { mcp: 'connecting' };
  private lastQuota = { signature: '', at: 0 };
  private startedAt = Date.now();
  /** 分钟线取回来是空的：没核对到价格，不能算更新过，但也不能让它一直排在最前面。 */
  private readonly emptyAt = new Map<string, number>();
  /** 今开还是上一场的品种，以及从什么时候起该重取。 */
  private readonly reseedAt = new Map<string, number>();
  /** 最近一次外汇换日：哪些品种还没看到新的今开；第二个品种也变了，才算真的换日。 */
  private fxRoll = { at: -Infinity, real: false, waiting: new Set<string>() };
  /** 冲刺取回来的品种各垫多少年龄，见 stagger。 */
  private readonly headStart = { seededAt: new Map<string, number>(), at: new Map<string, number>() };
  private staggered = 0;

  /**
   * 覆盖范围。core = 只轮询核心 9 品种（每个约 5 分钟刷新一次，24/7），
   * full = 覆盖全部 33 个品种（核心约 10 分钟，长尾更慢）。
   */
  scope: Scope = config.quota.scope;
  private ledgerError: string | null = null;
  /** 是哪个访客临时改了范围，和最近一次见到他是什么时候。 */
  private scopeChanged: { by: string; seenAt: number } | null = null;

  constructor(
    private readonly jin10: Jin10Service,
    private readonly ledger: QuotaLedger,
    private readonly bus: StreamBus,
    private readonly log: (msg: string) => void = () => undefined,
  ) {}

  /** 立即返回，不等上游：上游暂时不可用时页面也要能打开，并如实显示状态。 */
  start(): void {
    const ticks: Record<LoopKey, () => Promise<number>> = {
      codes: () => this.tickCodes(),
      quote: () => this.tickQuote(),
      kline: () => this.tickKline(),
      flash: () => this.tickFlash(),
      news: () => this.tickNews(),
      calendar: () => this.tickCalendar(),
    };
    for (const key of Object.keys(ticks) as LoopKey[]) {
      this.loops.set(key, { tick: ticks[key], timer: null, running: false, again: false, failures: 0, misses: 0, held: false });
      this.schedule(key, 0);
    }

    this.intervals.push(
      setInterval(() => {
        this.reviewScope();
        this.reviewLedger();
        this.broadcastQuota();
      }, 5_000),
      // 心跳，防止中间层掐断闲置的 SSE 连接
      setInterval(() => this.bus.broadcast({ type: 'ping', at: Date.now() }), 25_000),
    );
    this.offBus = this.bus.onChange(() => this.onAudienceChange());
  }

  stop(): void {
    this.stopped = true;
    this.offBus?.();
    for (const loop of this.loops.values()) if (loop.timer) clearTimeout(loop.timer);
    for (const t of this.intervals) clearInterval(t);
  }

  get status() {
    return {
      lastError: this.lastError,
      clients: this.bus.size,
      uptimeMs: Date.now() - this.startedAt,
      quotaPersistence: this.ledger.persistenceStatus,
      upstream: this.upstreamState,
    };
  }

  // ── 循环骨架 ───────────────────────────────────────────────────

  private schedule(key: LoopKey, delay: number): void {
    const loop = this.loops.get(key)!;
    if (loop.timer) clearTimeout(loop.timer);
    loop.timer = setTimeout(() => void this.run(key, loop), delay);
  }

  private async run(key: LoopKey, loop: Loop): Promise<void> {
    loop.timer = null;
    loop.running = true;
    let delay: number;
    try {
      delay = await loop.tick();
      loop.failures = loop.misses = 0;
      loop.held = false;
    } catch (err) {
      loop.failures++;
      loop.misses++;
      delay = this.backoff(key, loop, err);
    }
    loop.running = false;
    if (this.stopped) return;
    this.reportStatus();
    const again = loop.again && loop.failures === 0;
    loop.again = false;
    this.schedule(key, again ? 0 : delay);
  }

  /** 让某条通道提前跑一轮。正在跑就记下来跑完再说；正在故障退避就不催，免得把上游越催越慢。 */
  private kick(key: LoopKey): void {
    const loop = this.loops.get(key);
    if (!loop || loop.failures > 0 || this.stopped) return;
    if (loop.running) loop.again = true;
    else this.schedule(key, 0);
  }

  private backoff(key: LoopKey, loop: Loop, err: unknown): number {
    this.noteFailure(key, err);
    // 每条通道最多数两次：早就取不到的那几条，再失败多少次也说明不了上游断了
    const news = err instanceof McpTransportError && loop.failures <= 2;
    if (news && ++this.outages >= OUTAGES_TO_REPORT) this.loseUpstream();
    // 额度用完不是故障：等账本放行即可，没有必要越等越久
    loop.held = err instanceof McpRateLimitError;
    if (loop.held) return RETRY_MAX_MS;
    const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (loop.failures - 1));
    const asked = err instanceof McpTransportError ? (err.retryAfterMs ?? 0) : 0;
    loop.held = asked > wait;
    return Math.max(wait, Math.min(asked, 60 * MINUTE));
  }

  /** 账本写不进磁盘时说一声。页面上看不出来，可是一重启，当天用掉的次数就忘了。 */
  private reviewLedger(): void {
    const { error } = this.ledger.persistenceStatus;
    if (error && error !== this.ledgerError) this.log(`⚠️  ${error}：${config.stateDir}`);
    this.ledgerError = error;
  }

  /** 24/7 模式下永不待机；否则无客户端时零消耗。 */
  private idle(): boolean {
    return this.bus.size === 0 && !config.quota.pollWhenIdle;
  }

  private pace(key: PollKey): number {
    return this.ledger.suggestIntervalMs(TOOL_OF[key], config.poll[key].min);
  }

  /** 有人来、有人走、有人换品种。进出本身不动用额度；有该补的内置品种就马上补，新打开的图表另走 `openChart`。 */
  private onAudienceChange(): void {
    if (this.stopped) return;
    this.reviewScope();
    this.charts = new Map([...this.bus.charts()].filter(([code]) => this.pollable(code)));
    this.watched.update(this.charts.keys());
    this.guests.update(this.bus.subscribedCodes().filter((c) => !isOurs(c)));
    if (!this.idle()) this.kick('quote');
  }

  /**
   * 临时改覆盖范围，返回不能改的原因；改成了返回 null。
   *
   * 轮询是大家共用的：一个人切到核心，别人看着的二十几个品种就不再更新了。所以只有他一个人开着页面时才行。
   */
  setScope(scope: Scope, visitor: string): string | null {
    if (scope !== config.quota.scope) {
      const here = this.bus.visitors();
      if (!here.has(visitor)) return '要开着页面才能切换覆盖范围';
      if (here.size > 1) return '还有别人在看，现在不能切换覆盖范围';
    }
    this.scope = scope;
    this.scopeChanged = scope === config.quota.scope ? null : { by: visitor, seenAt: Date.now() };
    return null;
  }

  /** 别人一打开页面，或他走开一分钟以上（换图时断开重连只隔一眨眼），范围就恢复成平时的。 */
  private reviewScope(): void {
    const changed = this.scopeChanged;
    if (!changed) return;
    const here = this.bus.visitors();
    if (here.delete(changed.by)) changed.seenAt = Date.now();
    if (!here.size && ageOf(changed.seenAt) < MINUTE) return;
    this.scope = config.quota.scope;
    this.scopeChanged = null;
  }

  // ── 上游状态 ───────────────────────────────────────────────────

  private noteSuccess(): void {
    this.lastError = null;
    this.outages = 0;
    if (!this.reachable) {
      this.reachable = true;
      // 刚恢复：其余通道多半只是被牵连，不必等各自的退避时间，马上再试一次
      for (const [key, loop] of this.loops) {
        loop.misses = 0;
        if (loop.failures && !loop.running && !loop.held) this.schedule(key, COLD_START_MS);
      }
    }
    this.reportStatus();
  }

  /** 整体断了就说断了，哪怕从来没连上过；只有某几条通道连着失败时，说清楚是哪几样取不到。 */
  private reportStatus(): void {
    const shown = [...this.loops].filter(([key]) => LABEL_OF[key]);
    const stuck = shown.filter(([, loop]) => isStuck(loop)).map(([key]) => LABEL_OF[key]);
    if (stuck.length === shown.length) return this.loseUpstream();
    if (!this.reachable) return;
    this.setUpstream({ mcp: 'up', ...(stuck.length ? { detail: `${stuck.join('、')}暂时取不到，其余数据照常更新` } : {}) });
  }

  private loseUpstream(): void {
    this.reachable = false;
    this.setUpstream({ mcp: 'down', detail: this.lastError ?? undefined });
  }

  private noteFailure(what: string, err: unknown): void {
    this.lastError = toPublicError(err).message;
    this.log(`${what} 取数失败: ${err instanceof Error ? err.message : String(err)}`);
  }

  private setUpstream(next: { mcp: 'up' | 'down' | 'connecting'; detail?: string }): void {
    if (next.mcp === this.upstreamState.mcp && next.detail === this.upstreamState.detail) return;
    this.upstreamState = next;
    this.bus.broadcast({ type: 'status', ...next });
  }

  // ── 品种选择 ───────────────────────────────────────────────────

  /** 值得放进常驻轮询的品种：内置的、配置里写的、官方列表里有的。访客随手编的代码不值得花额度去问。 */
  private pollable(code: string): boolean {
    return INSTRUMENT_BY_CODE.has(code) || config.watchlist.includes(code) || this.listed.has(code);
  }

  /** 访客能不能单独查这个品种。列表还没拿到时先放行，由上游判断有没有。 */
  known(code: string): boolean {
    return !this.codes.length || this.pollable(code);
  }

  /**
   * 当前需要覆盖的品种集合。
   *
   * core 模式下只覆盖核心 9 品种 + 用户正在看的那个，把全部额度压在少数标的上，
   * 换来每个 5 分钟一次的稳定刷新。
   *
   * 有人在看的排前面：刚启动、或停了很久才有人来时，先补他屏幕上的那几个。
   */
  private targetCodes(): string[] {
    if (this.scope === 'core') return [...new Set([...this.charts.keys(), ...CORE_CODES])];
    const base = config.quota.alwaysOnUniverse ? config.universe : [];
    const set = new Set<string>([...this.bus.subscribedCodes().filter((c) => this.pollable(c)), ...base]);
    if (!set.size) for (const c of config.watchlist) set.add(c);
    return [...set];
  }

  /** 急着要完整报价的：还没取过，或者手上的今开是上一场交易的；上游一直拒绝的不算。 */
  private unseeded(code: string): boolean {
    const cold = !this.quotes.get(code)?.seededAt || (this.reseedAt.get(code) ?? Infinity) <= Date.now();
    return cold && !this.rejected('quote', code);
  }

  /** 连价格都还没有，完整报价又一时拿不到：通道正在退避，额度不够连着补，或者上游单单拒绝它。 */
  private stranded(code: string): boolean {
    if (this.quotes.has(code)) return false;
    return this.loops.get('quote')!.failures > 0 || !this.ledger.canSprint('get_quote') || this.rejected('quote', code);
  }

  /**
   * 值得插队一口气补齐的内置品种：急着要的，还有比正常周期晚了一倍还多的。
   * 刚启动、断网恢复、隔很久才有人来看、从核心切回全量，都归到这一条。
   */
  private overdue(codes: string[]): string[] {
    const { ours, cycle } = this.rota(codes);
    const late = (c: string) => (Date.now() - (this.quotes.get(c)?.seededAt ?? 0)) * this.weight(c) > OVERDUE * cycle;
    return ours.filter((c) => this.unseeded(c) || (late(c) && !this.rejected('quote', c)));
  }

  /** 内置品种和访客加进来的各占多少轮次；cycle 是完整报价轮一圈的毫秒数（权重为 1 的品种）。 */
  private rota(codes: string[]) {
    const ours = codes.filter(isOurs);
    const weight = ours.reduce((sum, c) => sum + this.weight(c), 0);
    const guests = codes.length - ours.length;
    const guestShare = guests && ours.length ? Math.min(GUEST_SHARE, guests / (weight + guests)) : 0;
    const total = (ours.length ? weight : guests) / (1 - guestShare);
    return { ours, guestShare, total, cycle: total * this.pace('quote') };
  }

  /**
   * 这一轮轮到哪一队。内置的和访客加进来的分开排：混在一起的话，一个人不停换新品种，
   * 没取过的总排在最前，大家都在看的就再也轮不到了。访客刚加、还没取过的，按上限给轮次。
   */
  private nextLine(kind: 'quote' | 'kline', ready: string[]): string[] {
    const ours = ready.filter(isOurs);
    const guests = ready.filter((c) => !isOurs(c));
    if (!ours.length || !guests.length) return ready;
    this.guestTurns[kind] += guests.some((c) => this.unseeded(c)) ? GUEST_SHARE : this.rota(ready).guestShare;
    if (this.guestTurns[kind] < 1) return ours;
    this.guestTurns[kind] -= 1;
    return guests;
  }

  /** 这张图上次问过上游到现在多久，回来是空的也算问过。 */
  private chartAge(code: string): number {
    return Math.min(ageOf(this.klines.get(code)?.at), ageOf(this.emptyAt.get(code)));
  }

  /** 几个人在看不同的图时轮流来：先给等得最久的那个人，补他最旧的那张。不然一个人开三十张图，别人的就没得刷了。 */
  private nextChart(due: string[]): string | undefined {
    const waiting = (c: string) => Math.min(...[...this.charts.get(c)!].map((visitor) => this.servedAt.get(visitor) ?? 0));
    const code = [...due].sort((a, b) => waiting(a) - waiting(b) || this.chartAge(b) - this.chartAge(a))[0];
    if (!code) return undefined;
    for (const [visitor, at] of this.servedAt) if (Date.now() - at > 60 * MINUTE) this.servedAt.delete(visitor);
    for (const visitor of this.charts.get(code)!) this.servedAt.set(visitor, Date.now());
    return code;
  }

  /**
   * 接连被拒，或刚有几个失败得不明不白，说不准是品种的问题还是通道的问题：先拿取到过、没被罚过的探路。
   * 它通了，就说明通道是好的，不必为几个坏品种整条退避，别的也不用跟着等；它也不行，才是上游的问题。
   * 没什么可怀疑的，或者还没有取到过的，返回空。
   */
  private probes(kind: 'quote' | 'kline', codes: string[]): string[] {
    if (this.badStreak[kind] < BAD_CODE_STREAK && !this.suspects[kind].size) return [];
    const had = (c: string) => (kind === 'quote' ? this.quotes.get(c)?.seededAt : this.klines.has(c));
    const clean = (c: string) => !this.benched.has(`${kind}:${c}`) && !this.strikes.has(`${kind}:${c}`);
    return this.available(kind, codes).filter((c) => had(c) && clean(c));
  }

  /** 这一轮能取的品种。一直被拒的歇够了也只偶尔轮到，除非已经没有别的可取。 */
  private candidates(kind: 'quote' | 'kline', codes: string[]): string[] {
    const probes = this.probes(kind, codes);
    if (probes.length) return probes;
    const ready = this.available(kind, codes);
    const good = ready.filter((c) => !this.rejected(kind, c));
    const rejected = ready.filter((c) => this.rejected(kind, c));
    const theirTurn = ++this.turns[kind] % RETRY_SHARE === 0;
    return !good.length || (theirTurn && rejected.length) ? rejected : good;
  }

  /** 去掉正在歇着的品种；这一轮失败得不明不白的那些也先放一放，换别的试。 */
  private available(kind: 'quote' | 'kline', codes: string[]): string[] {
    const now = Date.now();
    const ready = codes.filter((c) => (this.benched.get(`${kind}:${c}`)?.until ?? 0) <= now);
    const others = ready.filter((c) => !this.suspects[kind].has(c));
    return others.length ? others : ready;
  }

  /**
   * 上游一直不给的。刚被赦免的不算，它有一次马上重试的机会。
   * 访客加进来的取不到是常事，一次就算；超时、500 在歇着之前已经数过好几轮，也是一次就算。
   */
  private rejected(kind: 'quote' | 'kline', code: string): boolean {
    const entry = this.benched.get(`${kind}:${code}`);
    if (!entry?.until) return false;
    return entry.failures >= (isOurs(code) && isCodeProblem(entry.err) ? SLOW_AFTER : 1);
  }

  /** 记下这个品种取不到，歇一会儿再试；连着失败就越歇越久。 */
  private bench(key: string, err: unknown): void {
    const failures = (this.benched.get(key)?.failures ?? 0) + 1;
    this.benched.set(key, { failures, until: Date.now() + Math.min(BENCH_MAX_MS, BENCH_MIN_MS * 2 ** (failures - 1)), err });
  }

  /** 别的品种能取到、唯独它不行，记一次；够次数了才让它歇着，免得上游每抖一下都有好品种被罚。 */
  private strike(key: string, err: unknown): void {
    const strikes = (this.strikes.get(key) ?? 0) + 1;
    this.strikes.set(key, strikes);
    if (strikes >= STRIKES_TO_BENCH) this.bench(key, err);
  }

  /**
   * 维护结束了：期间被拒的多半是被牵连的，不必等各自的停歇时间，马上再试一次。
   * 真被拒绝的也混在里面，所以失败次数留着、隔一小时才放一次，否则每次放出来都要重新冲刺一轮，半夜就能把全天额度烧光。
   */
  private pardon(kind: 'quote' | 'kline'): void {
    if (Date.now() - this.pardonedAt[kind] < PARDON_MS) return;
    this.pardonedAt[kind] = Date.now();
    for (const [key, entry] of this.benched) if (key.startsWith(`${kind}:`)) entry.until = 0;
  }

  /** 加权最陈旧优先：得分 = 已过去的时间 × 权重，取最高分。 */
  private pickStalest(codes: string[], since: 'at' | 'seededAt'): string | null {
    let best: string | null = null;
    let bestScore = -1;
    for (const code of codes) {
      const checked = since === 'at' ? ageOf(this.emptyAt.get(code)) : Infinity;
      const age = Math.min(ageOf(this.quotes.get(code)?.[since]), checked);
      const score = (age + (this.headStart[since].get(code) ?? 0)) * this.weight(code);
      if (score > bestScore) {
        bestScore = score;
        best = code;
      }
    }
    return best;
  }

  /**
   * 冲刺时一口气取回来的一批，年龄全都一样，接下来会挤在一起排队，排在最后的要等正常周期的两倍。
   * 所以给每个品种垫一个不同的年龄，就当它们早已在轮流刷新；各自再刷新一次就不用垫了。
   */
  private stagger(code: string): void {
    const turn = (this.staggered++ * 0.618) % 1; // 按黄金分割取，先后取到的几个自然散开
    const ahead = (turn * this.rota(this.targetCodes()).cycle) / this.weight(code);
    this.headStart.seededAt.set(code, ahead);
    // K 线通道在两次完整报价的正中间补一次：完整报价还早的由它先来，马上就到的不用它管
    if (turn < 0.5) this.headStart.at.set(code, ahead);
    else this.headStart.at.delete(code);
  }

  /**
   * 正在被人看的品种平时不用加权：图表通道已经每分钟在刷新它，再加权只是重复花额度。
   * 只有 K 线额度用完、或者偏偏它的 K 线取不到时，才让报价通道多照看它。
   */
  private weight(code: string): number {
    const unserved =
      this.charts.has(code) && !(this.ledger.canSpend('get_kline') && this.available('kline', [code]).length);
    return weightOf(code) * (unserved ? config.quota.focusBoost : 1);
  }

  // ── 取数：轮询和访客请求共用 ────────────────────────────────────

  /**
   * 合并在途的同一份请求；被上游拒绝的品种记下来歇一会儿，成功就清掉记录。
   * 断网、超时、额度用完都不怪品种，不记：否则恢复之后它还要白白多等一阵。
   */
  private fetchOnce<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = fn()
      .then((value) => {
        this.benched.delete(key);
        this.strikes.delete(key);
        this.noteSuccess();
        return value;
      })
      .catch((err: unknown) => {
        if (isCodeProblem(err)) this.bench(key, err);
        throw err;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private fetchQuote(code: string, options?: FetchOptions, sprint = false): Promise<QuoteSnapshot> {
    return this.fetchOnce(`quote:${code}`, async () => {
      const quote = await this.jin10.getQuote(code, options);
      const { bars, at: barsAt } = this.klines.get(code) ?? { bars: [], at: 0 };
      const at = Date.now();
      const snap = { quote, at, seededAt: at };
      // 刚开盘、刚换日时上游给的可能还是上一场的报价，隔几分钟再要一次
      const behind = this.behindFxRoll(code, this.quotes.get(code)?.quote.open, quote.open);
      if (reopenedSince(snap, bars) !== null) this.reseedAt.set(code, at + RESEED_MS);
      else if (behind) this.reseedAt.set(code, at + Math.max(RESEED_MS, ageOf(this.fxRoll.at) / 3)); // 越追越疏
      else this.reseedAt.delete(code);
      // 完整报价常比分钟线慢几分钟，直接换上去价格会往回跳
      this.publishQuote(code, withBars(snap, bars, barsAt), at);
      this.headStart.seededAt.delete(code);
      this.headStart.at.delete(code);
      if (sprint) this.stagger(code);
      return this.quotes.get(code)!;
    });
  }

  private fetchKline(code: string, options?: FetchOptions): Promise<KlineSnapshot> {
    return this.fetchOnce(`kline:${code}`, async () => {
      const series = await this.jin10.getKline(code, { count: 100 }, options);
      const snap: KlineSnapshot = { name: series.name, bars: series.klines, at: Date.now() };
      if (!snap.bars.length) {
        this.emptyAt.set(code, snap.at);
        const held = this.klines.get(code);
        if (held?.bars.length) return held; // 上游偶尔会回一份空的，画好的图不能跟着清空
      }
      this.klines.delete(code); // 重新写入排到最后，超量时淘汰的是最久没人看的
      this.klines.set(code, snap);
      for (const old of this.klines.keys()) {
        if (this.klines.size <= MAX_KLINE_SNAPSHOTS) break;
        this.klines.delete(old);
      }
      this.bus.broadcast({ type: 'kline', code, ...snap });
      this.refreshPriceFromBars(code, snap);
      return snap;
    });
  }

  /**
   * 访客要看某个品种的报价：有轮询维护的快照就直接给，没有才动用一次额度。
   *
   * @param admit 真要花额度之前调用一次，用来给访客限速；抛错就不取了。返回的函数用来退还这一次。
   */
  async quote(code: string, admit?: Admit): Promise<QuoteSnapshot> {
    const snap = this.quotes.get(code);
    const maintained = !this.idle() && this.targetCodes().includes(code);
    if (snap && (maintained || ageOf(snap.at) < UNCOVERED_FRESH_MS)) return snap;
    return this.onDemand('quote', code, snap, admit, () => this.fetchQuote(code, { onDemand: true }));
  }

  /** 访客要看某个品种的分钟线：和轮询共用同一份快照，够新就不再取。 */
  async kline(code: string, admit?: Admit): Promise<KlineSnapshot> {
    const snap = this.klines.get(code);
    const kept = this.watched.lasted(code) > MINUTE && this.ledger.canSpend('get_kline');
    if (snap && this.chartAge(code) < (kept ? CHART_KEPT_MS : KLINE_FRESH_MS)) return snap;
    return this.onDemand('kline', code, snap, admit, () => this.fetchKline(code, { onDemand: true }));
  }

  /** 访客打开了一张图表：不等轮询，马上取一份推过去。被限速拦下也不要紧，轮询一分钟左右就会补到。 */
  openChart(code: string, admit?: Admit): void {
    if (!this.stopped && this.pollable(code)) void this.kline(code, admit).catch(() => undefined);
  }

  /**
   * 访客加了内置之外的品种：不等轮到，马上一个个取报价，算在他头上；内置的不用管，本来就一直在取。
   *
   * 一个访客同一时刻只排一条队，开着几个页面、连着改订阅都接到后面；页面关了就不再替他取。
   */
  async openQuotes(visitor: string, codes: string[], admit?: Admit): Promise<void> {
    const cycle = this.guestCycle();
    const queue = this.queues.get(visitor) ?? new Set<string>();
    for (const code of codes) if (this.worthAsking(code, cycle)) queue.add(code);
    if (this.queues.has(visitor) || !queue.size) return;
    this.queues.set(visitor, queue);
    for (const code of queue) {
      while (!this.stopped && this.guests.has(code) && ageOf(this.quotes.get(code)?.seededAt) >= GUEST_FRESH_MS) {
        const wait = await this.ask(code, admit);
        if (!wait) break;
        await new Promise((resolve) => setTimeout(resolve, wait * 1_000));
      }
      queue.delete(code);
    }
    this.queues.delete(visitor);
  }

  /** 替访客现取一份，返回要等几秒再来；0 是取到了，或不用再试了：当天的次数用完、上游不给，都留给轮询。 */
  private async ask(code: string, admit?: Admit): Promise<number> {
    // 刚启动，品种列表还没读到，认不认识等一下才知道
    if (!this.codes.length) return 1;
    if (!this.pollable(code)) return 0;
    return this.onDemand('quote', code, undefined, admit, () => this.fetchQuote(code, { onDemand: true })).then(
      () => 0,
      // 加得多会被限速拦下，等几秒接着取同一个
      (err: { retryAfterSec?: number } | undefined) => err?.retryAfterSec ?? 0,
    );
  }

  /**
   * 访客报来的品种要不要马上取。刚加的，手上没有或旧了就取；断开重连、换图时会把同样的再报一遍，
   * 一直有人要的已经在轮了，落下太多才取，不然光是换图看就把他当天的次数用完了。
   */
  private worthAsking(code: string, cycle: number): boolean {
    if (isOurs(code)) return false;
    const patience = this.guests.lasted(code) > MINUTE ? OVERDUE * cycle : 0;
    return ageOf(this.quotes.get(code)?.seededAt) >= Math.max(GUEST_FRESH_MS, patience);
  }

  /** 访客加进来的品种，正常隔多久轮到一次完整报价。 */
  private guestCycle(): number {
    const codes = this.targetCodes();
    const { ours, guestShare, cycle } = this.rota(codes);
    return guestShare ? ((codes.length - ours.length) / guestShare) * this.pace('quote') : cycle;
  }

  /** 取不到时，有旧快照就先给旧的（自带时间，页面看得出有多旧）；上游刚说过没有这个品种，就不再问第二遍。 */
  private async onDemand<T>(
    kind: 'quote' | 'kline',
    code: string,
    stale: T | undefined,
    admit: Admit | undefined,
    fetch: () => Promise<T>,
  ): Promise<T> {
    let refund: (() => void) | undefined;
    try {
      const rest = this.benched.get(`${kind}:${code}`);
      if (rest && rest.until > Date.now()) throw rest.err;
      if (!this.inflight.has(`${kind}:${code}`)) refund = admit?.();
      return await fetch();
    } catch (err) {
      if (spentNothing(err)) refund?.();
      if (stale !== undefined) return stale;
      throw err;
    }
  }

  /** 首屏用的最新几条，只取连续的那一段。 */
  latestFlash(size: number): FlashItem[] {
    return unbroken(this.flashes, this.unbrokenSince.flash).slice(0, size);
  }

  latestNews(size: number): NewsItem[] {
    return unbroken(this.news, this.unbrokenSince.news).slice(0, size);
  }

  /** 从缓冲区里翻更早的快讯和资讯；翻不到返回 null，再由调用方决定要不要问上游。 */
  olderFlash(before: number): { items: FlashItem[]; next: number } | null {
    return pageBefore(this.flashes, before, this.unbrokenSince.flash, 30);
  }

  olderNews(before: number): { items: NewsItem[]; next: number } | null {
    return pageBefore(this.news, before, this.unbrokenSince.news, 20);
  }

  // ── 各任务 ────────────────────────────────────────────────────

  /** 品种列表走 resources/read，不计入工具额度；没拿到就一直退避重试，拿到后隔几小时再看一眼。 */
  private async tickCodes(): Promise<number> {
    // 上游要是连着通知，一分钟最多读一次
    const wait = MINUTE - ageOf(this.codesReadAt);
    if (wait > 0) return wait;
    const codes = await this.jin10.quoteCodes();
    this.codesReadAt = this.codesReadAt === undefined ? 0 : Date.now();
    this.noteSuccess();
    if (!codes.length) return 5 * MINUTE;
    const changed = JSON.stringify(codes) !== JSON.stringify(this.codes);
    this.codes = codes;
    this.listed = new Set(codes.map((c) => c.code));
    if (changed) {
      // 已经打开的页面等着用它填选择器；刚才因为不认识而没轮询的品种，现在也可以取了
      this.bus.broadcast({ type: 'codes', codes });
      this.onAudienceChange();
      if ([...this.charts.keys()].some((c) => !this.klines.has(c))) this.kick('kline');
    }
    return CODES_REFRESH_MS;
  }

  /** 上游通知品种列表变了。 */
  refreshCodes(): void {
    this.kick('codes');
  }

  /**
   * 行情主通道：完整快照（今开/最高/最低/成交量/涨跌幅）。
   *
   * 平时按账本给的节奏一个个轮。有品种落下太多时（刚启动最典型，三十三个一个都没有），就在两轮之间
   * 用最小间隔连着补：花掉约 2% 的日额度，换来打开就是满屏数据，而不是等十几分钟慢慢长出来。
   */
  private async tickQuote(): Promise<number> {
    if (this.idle()) return 3_000;
    if (!this.ledger.canSpend('get_quote')) return RETRY_MAX_MS;

    const codes = this.targetCodes();
    const missing = () => {
      const [late] = this.ledger.canSprint('get_quote') ? this.available('quote', this.overdue(codes)) : [];
      return late && (this.probes('quote', codes)[0] ?? late);
    };
    // 补过一次，正常的轮次就往后让一个间隔，不然报价通道会赶到 K 线通道前面，两边挤着刷新同一个品种，长尾就要多等。
    // 最多让两个间隔：一直有要补的，也不能把正常的轮次挤没了
    const wait = () => {
      const pace = this.pace('quote');
      const turned = ageOf(this.turnedAt);
      return pace - Math.min(turned, Math.max(ageOf(this.extraAt), turned - 2 * pace));
    };
    if (wait() > 0) {
      const extra = missing();
      if (extra) {
        await this.tolerate('quote', extra, this.fetchQuote(extra, undefined, true));
        this.extraAt = Date.now();
      }
    } else {
      const line = this.nextLine('quote', this.candidates('quote', codes));
      const code = line.find((c) => this.unseeded(c)) ?? this.pickStalest(line, 'seededAt');
      if (!code) return 5_000;
      await this.tolerate('quote', code, this.fetchQuote(code));
      this.turnedAt = Date.now();
    }
    return missing() ? COLD_START_MS : Math.max(0, wait());
  }

  /**
   * K 线通道，一线两用：
   *  - 有人正在看某个品种 → 每分钟给图表补一次（顺带刷新该品种价格）
   *  - 没人看图表，或图表刚补过 → 拿它当第二条行情通道，刷新最陈旧的品种
   *
   * 取 2 根还是 100 根都只算一次调用，所以一律取 100 根存成快照，谁点开这个品种都能立刻有图。
   */
  private async tickKline(): Promise<number> {
    if (this.idle()) return 5_000;
    if (!this.ledger.canSpend('get_kline')) return RETRY_MAX_MS;

    const due = (c: string) => this.charts.has(c) && this.chartAge(c) >= CHART_DUE_MS;
    // 平时等完整报价来了再接着刷新；它一时拿不到，就先用分钟线把价格补上，总览不至于空着
    const wanted = (c: string) => due(c) || this.quotes.has(c) || this.stranded(c);
    const codes = [...new Set([...this.charts.keys(), ...this.targetCodes()])].filter(wanted);
    const ready = this.candidates('kline', codes);
    const code = this.nextChart(ready.filter(due)) ?? this.pickStalest(this.nextLine('kline', ready), 'at');
    if (!code) return 5_000;
    await this.tolerate('kline', code, this.fetchKline(code));
    const blank = codes.some((c) => isOurs(c) && this.stranded(c) && !this.emptyAt.has(c) && !this.benched.has(`kline:${c}`));
    return blank && this.ledger.canSprint('get_kline') ? COLD_START_MS : this.pace('kline');
  }

  /**
   * 只是个别品种有问题就吞掉，通道按原节奏往下走；连接故障、或接连几个内置品种都被拒，照常抛出去退避。
   *
   * 只数内置品种：它们肯定存在，接连被拒说明是上游在维护；访客加进来的代码取不到是常事，不能拖累大家。
   */
  private async tolerate(kind: 'quote' | 'kline', code: string, work: Promise<unknown>): Promise<void> {
    const suspects = this.suspects[kind];
    try {
      await work;
      for (const [c, err] of suspects) if (c !== code) this.strike(`${kind}:${c}`, err);
      suspects.clear();
      if (this.badStreak[kind] >= BAD_CODE_STREAK) this.pardon(kind);
      this.badStreak[kind] = 0;
    } catch (err) {
      if (!isCodeProblem(err)) {
        if (isAmbiguous(err)) suspects.set(code, err);
        throw err;
      }
      if (INSTRUMENT_BY_CODE.has(code) && ++this.badStreak[kind] >= BAD_CODE_STREAK) throw err;
      this.noteFailure(code, err);
    }
  }

  /**
   * 用分钟线刷新报价。没有更新的线时价格不动，只记下刚核对过。
   *
   * 停盘后重新开盘，手上的今开就是上一场的，马上补一份完整报价；拿到之前涨跌先留空。
   */
  private refreshPriceFromBars(code: string, { name, bars, at }: KlineSnapshot): void {
    if (!bars.length) return;
    const snap = this.quotes.get(code);
    if (snap && reopenedSince(snap, bars) !== null) this.reseedAt.set(code, Date.now());
    this.headStart.at.delete(code);
    this.publishQuote(code, snap?.seededAt ? withBars(snap, bars, at) : quoteFromBars(code, name, bars));
    if (this.unseeded(code)) this.kick('quote');
  }

  /**
   * 外汇换日不停盘，从分钟线上看不出来，上游也没写明几点换。只能看今开：有一个变了，别的外汇马上跟着重取，
   * 不然要等各自轮到，最长半小时还在按昨天的今开算涨跌。第二个也变了，就是真的换日，还给着旧今开的隔几分钟再要，越要越疏。
   *
   * 返回这个品种是不是还没跟上。
   */
  private behindFxRoll(code: string, before: string | undefined, open: string): boolean {
    const isFx = (c: string) => INSTRUMENT_BY_CODE.get(c)?.asset === 'fx';
    if (!before || !open || !isFx(code)) return false;
    const now = Date.now();
    const { at, real, waiting } = this.fxRoll;
    const changed = Number(before) !== Number(open);
    if (now - at < FX_ROLL_MS) {
      if (!waiting.has(code)) return false;
      if (!changed) return real;
      waiting.delete(code);
      if (!real) {
        for (const c of waiting) if (!this.reseedAt.has(c)) this.reseedAt.set(c, now + RESEED_MS);
        this.fxRoll = { at: now, real: true, waiting };
      }
    } else if (changed) {
      const others = [...this.quotes.keys()].filter((c) => c !== code && isFx(c));
      this.fxRoll = { at: now, real: false, waiting: new Set(others) };
      for (const c of others) this.reseedAt.set(c, now);
    }
    return false;
  }

  private publishQuote(code: string, quote: Quote, seededAt?: number): void {
    const at = Date.now();
    const prev = this.quotes.get(code);
    this.quotes.set(code, { quote, at, seededAt: seededAt ?? prev?.seededAt ?? 0 });
    // 价格和涨跌都没动就不占下行带宽；但超过 30 秒仍推一次，让前端知道链路是活的
    const moved = prev?.quote.close !== quote.close || prev.quote.ups_percent !== quote.ups_percent;
    if (!prev || moved || at - prev.at > 30_000) {
      this.bus.broadcast({ type: 'quote', quote, at });
    }
  }

  private async tickFlash(): Promise<number> {
    if (this.idle()) return 3_000;
    if (!this.ledger.canSpend('list_flash')) return RETRY_MAX_MS;
    const { items } = await this.jin10.listFlash();
    this.noteSuccess();
    const gap = this.noteContinuity('flash', items, items.some((f) => this.flashSeen.has(flashKey(f))));
    const fresh = takeFresh(items, this.flashSeen, flashKey, 2_500);
    if (fresh.length) {
      mergeLatest(this.flashes, fresh, 500, flashKey);
      this.bus.broadcast({ type: 'flash', items: fresh, at: Date.now(), ...gap });
    }
    return this.pace('flash');
  }

  private async tickNews(): Promise<number> {
    if (this.idle()) return 5_000;
    if (!this.ledger.canSpend('list_news')) return RETRY_MAX_MS;
    const { items } = await this.jin10.listNews();
    this.noteSuccess();
    const gap = this.noteContinuity('news', items, items.some((n) => this.newsSeen.has(n.id)));
    const fresh = takeFresh(items, this.newsSeen, (n) => n.id, 1_000);
    if (fresh.length) {
      mergeLatest(this.news, fresh, 200, (n) => n.id);
      this.bus.broadcast({ type: 'news', items: fresh, at: Date.now(), ...gap });
    }
    return this.pace('news');
  }

  /** 新取到的一页和已有内容没有任何重叠，说明中间漏了：连续的部分只能从这一页最早的一条算起，推送里也注明。 */
  private noteContinuity(feed: 'flash' | 'news', page: Array<{ time: string }>, overlaps: boolean): { gap?: true } {
    if (!page.length || overlaps) return {};
    this.unbrokenSince[feed] = Math.min(...page.map((item) => parseTime(item.time)).filter(Number.isFinite));
    return { gap: true };
  }

  private async tickCalendar(): Promise<number> {
    if (this.idle()) return 10_000;
    if (!this.ledger.canSpend('list_calendar')) return RETRY_MAX_MS;
    const events = await this.jin10.listCalendar();
    this.noteSuccess();
    // 上游偶尔会回一份空的，当天的内容不能跟着清空
    const today = beijingDayKey();
    if (events.length || today !== this.calendarDay) this.calendar = events;
    if (events.length) this.calendarDay = today;
    this.bus.broadcast({ type: 'calendar', events: this.calendar, at: Date.now() });
    return this.pace('calendar');
  }

  // ── 额度与覆盖度 ───────────────────────────────────────────────

  /** 用量变了才推，没变也至少每分钟推一次；倒计时由前端自己走。 */
  private broadcastQuota(): void {
    if (!this.bus.size) return;
    const quota = this.quotaSnapshot();
    const coverage = this.coverage();
    const signature = JSON.stringify([
      quota.day,
      quota.tools.map((t) => [t.used, t.remaining]),
      coverage.scope,
      coverage.codes,
      coverage.charts,
    ]);
    if (signature === this.lastQuota.signature && Date.now() - this.lastQuota.at < MINUTE) return;
    this.lastQuota = { signature, at: Date.now() };
    this.bus.broadcast({ type: 'quota', quota, coverage });
  }

  quotaSnapshot() {
    return this.ledger.snapshot([
      ...(Object.keys(TOOL_OF) as PollKey[]).map((key) => ({ tool: TOOL_OF[key], intervalMs: this.pace(key) })),
      { tool: 'search_flash', intervalMs: 0 },
      { tool: 'search_news', intervalMs: 0 },
      { tool: 'get_news', intervalMs: 0 },
    ]);
  }

  /** 当前覆盖度：前端把这些数字如实显示出来，不假装每个品种都很实时。 */
  coverage() {
    const codes = this.targetCodes();
    const quoteMs = this.pace('quote');
    const klineMs = this.pace('kline');
    // 两条通道并行，合成调用速率取倒数之和；K 线通道要先扣掉补图表用掉的部分
    const rate = (key: 'quote' | 'kline', ms: number) => (this.ledger.canSpend(TOOL_OF[key]) ? 1 / ms : 0);
    const callsPerMs = rate('quote', quoteMs) + Math.max(0, rate('kline', klineMs) - this.charts.size / CHART_REFRESH_MS);
    // 额度用完时要等到零点才会再刷新，最多就显示一天
    const unit = Math.min(24 * 60 * MINUTE, this.rota(codes).total / callsPerMs);
    const maxW = Math.max(1, ...codes.filter((c) => CORE_CODES.includes(c)).map(weightOf));

    return {
      scope: this.scope,
      codes: codes.length,
      coreCodes: CORE_CODES.length,
      /** 正在被人盯着看图表的品种数，大于 0 时总览会相应变慢 */
      charts: this.charts.size,
      /** 权重最高（核心锚）品种的刷新周期 */
      coreCycleMs: Math.round(unit / maxW),
      /** 权重为 1 的长尾品种的刷新周期 */
      cycleMs: Math.round(unit),
      quoteIntervalMs: quoteMs,
      klineIntervalMs: klineMs,
      /** 两条通道合计每天可用的调用次数 */
      dailyCalls: [quoteMs, klineMs].reduce((sum, ms) => sum + Math.min(this.ledger.budget, Math.round(86_400_000 / ms)), 0),
    };
  }
}

export type Coverage = ReturnType<Scheduler['coverage']>;

/** 把一次手动取数记在访客头上，超限就抛错；返回的函数用来退还。 */
export type Admit = () => () => void;

/** 内置的和配置里写明的品种，有没有人看都在轮询；其余是访客自己加进来的。 */
const isOurs = (code: string): boolean => INSTRUMENT_BY_CODE.has(code) || config.watchlist.includes(code);

/** 上游收到了、也答复了，但说这个品种不行（不存在、已下架、处理时出错），和连接、额度都无关。 */
const isCodeProblem = (err: unknown): boolean =>
  err instanceof McpProtocolError || (err instanceof McpToolError && !(err instanceof McpRateLimitError));

/** 超时、500、403、读不懂的答复：可能是上游整体有问题，也可能只是这一个品种不行。连都没连上的不怪品种。 */
const isAmbiguous = (err: unknown): boolean => err instanceof McpTransportError && err.kind !== 'unreachable';

/** 离那时过去了多久。时刻落在将来，说明系统时钟被往回拨过：按早就过期算，否则要等时钟追上来才会再刷新。 */
const ageOf = (at = 0): number => {
  const age = Date.now() - at;
  return age < 0 ? Infinity : age;
};

