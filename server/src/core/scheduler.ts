import { config } from '../config.js';
import type { FetchOptions, Jin10Service } from '../mcp/jin10.js';
import type { QuotaLedger } from './quota.js';
import type { StreamBus } from './bus.js';
import { McpAuthError, McpRateLimitError, McpToolError, McpTransportError } from '../mcp/client.js';
import { toPublicError } from './errors.js';
import { flashKey, mergeLatest, pageBefore } from './feed.js';
import { parseTime } from './time.js';
import { CORE_CODES, INSTRUMENT_BY_CODE, weightOf, type Scope } from './universe.js';
import type { CalendarEvent, FlashItem, KlineBar, NewsItem, Quote, QuoteCode } from '../types.js';

export interface QuoteSnapshot {
  quote: Quote;
  /** 价格最近一次核对的时间，get_quote 和分钟线都算。 */
  at: number;
  /** 最近一次 get_quote 的时间。今开只有它会给，隔夜不更新的话涨跌幅会一直按昨天的今开算。 */
  seededAt: number;
}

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
  failures: number;
}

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
/** 同一通道连续这么多个内置品种都被上游拒绝，就当成通道本身有问题，整体退避。 */
const BAD_CODE_STREAK = 3;
/** 被拒过的品种最多占这么多分之一的调用，免得几个坏代码把别人的刷新挤掉。 */
const RETRY_SHARE = 5;
/** 访客打开图表时，这么新的 K 线直接复用。 */
const KLINE_FRESH_MS = 30_000;
/** 正在被人看的图表每分钟补一次就够（一分钟才多一根线）；留 5 秒余量给定时器抖动。 */
const CHART_REFRESH_MS = MINUTE;
const CHART_DUE_MS = CHART_REFRESH_MS - 5_000;
const MAX_KLINE_SNAPSHOTS = 60;
/** 轮询覆盖不到的品种，手动查询的结果最多复用这么久。 */
const UNCOVERED_FRESH_MS = MINUTE;
const CODES_REFRESH_MS = 6 * 60 * MINUTE;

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
 *  5. 单个品种取不到只罚它自己歇着，连接故障才让整条通道退避。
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
  private flashSeen = new Set<string>();
  readonly news: NewsItem[] = [];
  private newsSeen = new Set<string>();
  /** 缓冲区从这一刻往后是连续的；更早的可能缺了一段（上游断了很久才恢复），不能当成完整的历史翻给人看。 */
  private readonly unbrokenSince = { flash: Infinity, news: Infinity };
  calendar: CalendarEvent[] = [];
  codes: QuoteCode[] = [];

  /** 正在取的数据，同一份只算一次真实调用。 */
  private readonly inflight = new Map<string, Promise<unknown>>();
  /** 最近取不到的品种：先放一放，避免一个坏代码堵住整条通道。 */
  private readonly benched = new Map<string, { failures: number; until: number; err: unknown }>();
  private readonly badStreak = { quote: 0, kline: 0 };
  private readonly turns = { quote: 0, kline: 0 };
  /** 上一次看到的“正在看图表的品种”，用来认出谁是新打开的。 */
  private charts: string[] = [];

  private lastError: string | null = null;
  private outages = 0;
  private upstreamState: { mcp: 'up' | 'down' | 'connecting'; detail?: string } = { mcp: 'connecting' };
  private lastQuota = { signature: '', at: 0 };
  private startedAt = Date.now();
  /** 没人在线而停下轮询的时刻，只在 POLL_WHEN_IDLE=false 时有值。 */
  private idleSince: number | null = null;
  /** 今开早于这一刻的品种按冷启动处理，尽快重取一遍。 */
  private coldBefore = 0;

  /**
   * 覆盖范围。core = 只轮询核心 9 品种（每个约 5 分钟刷新一次，24/7），
   * full = 覆盖全部 33 个品种（核心约 10 分钟，长尾更慢）。
   */
  scope: Scope = 'full';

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
      this.loops.set(key, { tick: ticks[key], timer: null, running: false, again: false, failures: 0 });
      this.schedule(key, 0);
    }

    this.intervals.push(
      setInterval(() => this.broadcastQuota(), 5_000),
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
      loop.failures = 0;
    } catch (err) {
      loop.failures++;
      delay = this.backoff(key, loop, err);
    }
    loop.running = false;
    if (this.stopped) return;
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
    // 额度用完不是故障：等账本放行即可，没有必要越等越久
    if (err instanceof McpRateLimitError) return RETRY_MAX_MS;
    const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (loop.failures - 1));
    const asked = err instanceof McpTransportError ? (err.retryAfterMs ?? 0) : 0;
    return Math.max(wait, Math.min(asked, 60 * MINUTE));
  }

  /** 24/7 模式下永不待机；否则无客户端时零消耗。 */
  private idle(): boolean {
    return this.bus.size === 0 && !config.quota.pollWhenIdle;
  }

  private pace(key: PollKey): number {
    return this.ledger.suggestIntervalMs(TOOL_OF[key], config.poll[key].min, RETRY_MAX_MS);
  }

  /**
   * 有人来、有人走、有人换品种。
   *
   * 平时进出不动用额度，只有两种情况例外：出现了从没取过报价的品种，或者有人新打开了一张图表。
   */
  private onAudienceChange(): void {
    if (this.stopped) return;
    const before = this.charts;
    this.charts = [...this.bus.focusedCodes()].filter((c) => this.pollable(c));
    if (this.idle()) {
      this.idleSince ??= Date.now();
      return;
    }
    const codes = this.targetCodes();
    // 停了很久才有人来：手上全是旧价。闲置省下的额度够补一整轮时，就按冷启动连着补完
    if (this.idleSince !== null && Date.now() - this.idleSince >= codes.length * this.pace('quote')) {
      this.coldBefore = Date.now();
    }
    this.idleSince = null;
    if (codes.some((c) => this.unseeded(c))) this.kick('quote');
    for (const code of this.charts) {
      if (!before.includes(code)) void this.kline(code).catch(() => undefined);
    }
  }

  // ── 上游状态 ───────────────────────────────────────────────────

  private noteSuccess(): void {
    this.lastError = null;
    this.outages = 0;
    this.setUpstream({ mcp: 'up' });
  }

  private noteFailure(what: string, err: unknown): void {
    this.lastError = toPublicError(err).message;
    this.log(`${what} 取数失败: ${err instanceof Error ? err.message : String(err)}`);
    if (!(err instanceof McpTransportError)) return;
    // 偶尔一次失败很常见，连续两次才告诉用户上游断了；凭证不对则没有必要再等
    if (++this.outages >= 2 || err instanceof McpAuthError) {
      this.setUpstream({ mcp: 'down', detail: this.lastError });
    }
  }

  private setUpstream(next: { mcp: 'up' | 'down' | 'connecting'; detail?: string }): void {
    if (next.mcp === this.upstreamState.mcp && next.detail === this.upstreamState.detail) return;
    this.upstreamState = next;
    this.bus.broadcast({ type: 'status', ...next });
  }

  // ── 品种选择 ───────────────────────────────────────────────────

  /** 品种列表拿到之后，只认列表里有的；访客随手编的代码不值得花一次调用去问。 */
  pollable(code: string): boolean {
    return INSTRUMENT_BY_CODE.has(code) || !this.codes.length || this.codes.some((c) => c.code === code);
  }

  /**
   * 当前需要覆盖的品种集合。
   *
   * core 模式下只覆盖核心 9 品种 + 用户正在看的那个，把全部额度压在少数标的上，
   * 换来每个 5 分钟一次的稳定刷新。
   */
  private targetCodes(): string[] {
    if (this.scope === 'core') return [...new Set([...CORE_CODES, ...this.charts])];
    const base = config.quota.alwaysOnUniverse ? config.universe : [];
    const set = new Set<string>([...base, ...this.bus.subscribedCodes().filter((c) => this.pollable(c))]);
    if (!set.size) for (const c of config.watchlist) set.add(c);
    return [...set];
  }

  /** 还没取过报价，或者手上的报价是停下轮询之前的。 */
  private cold(code: string): boolean {
    const snap = this.quotes.get(code);
    return !snap || snap.seededAt < this.coldBefore;
  }

  /** 值得插队去取的：手上没有能用的报价，上游也还没拒绝过它。 */
  private unseeded(code: string): boolean {
    return this.cold(code) && !this.benched.has(`quote:${code}`);
  }

  /** 这一轮能取的品种。被拒过的歇够了也只偶尔轮到，除非已经没有别的可取。 */
  private candidates(kind: 'quote' | 'kline', codes: string[]): string[] {
    const ready = this.available(kind, codes);
    const good = ready.filter((c) => !this.benched.has(`${kind}:${c}`));
    const rejected = ready.filter((c) => this.benched.has(`${kind}:${c}`));
    const theirTurn = ++this.turns[kind] % RETRY_SHARE === 0;
    return !good.length || (theirTurn && rejected.length) ? rejected : good;
  }

  /** 去掉正在歇着的品种。 */
  private available(kind: 'quote' | 'kline', codes: string[]): string[] {
    const now = Date.now();
    return codes.filter((c) => (this.benched.get(`${kind}:${c}`)?.until ?? 0) <= now);
  }

  /** 加权最陈旧优先：得分 = 已过去的时间 × 权重，取最高分。 */
  private pickStalest(codes: string[], since: 'at' | 'seededAt'): string | null {
    const now = Date.now();
    let best: string | null = null;
    let bestScore = -1;
    for (const code of codes) {
      const score = (now - (this.quotes.get(code)?.[since] ?? 0)) * this.weight(code);
      if (score > bestScore) {
        bestScore = score;
        best = code;
      }
    }
    return best;
  }

  /**
   * 正在被人看的品种平时不用加权：图表通道已经每分钟在刷新它，再加权只是重复花额度。
   * 只有 K 线额度用完、或者偏偏它的 K 线取不到时，才让报价通道多照看它。
   */
  private weight(code: string): number {
    const unserved =
      this.charts.includes(code) && !(this.ledger.canSpend('get_kline') && this.available('kline', [code]).length);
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
        this.noteSuccess();
        return value;
      })
      .catch((err: unknown) => {
        if (isCodeProblem(err)) {
          const failures = (this.benched.get(key)?.failures ?? 0) + 1;
          const rest = Math.min(BENCH_MAX_MS, BENCH_MIN_MS * 2 ** (failures - 1));
          this.benched.set(key, { failures, until: Date.now() + rest, err });
        }
        throw err;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private fetchQuote(code: string, options?: FetchOptions): Promise<QuoteSnapshot> {
    return this.fetchOnce(`quote:${code}`, async () => {
      this.publishQuote(code, await this.jin10.getQuote(code, options), Date.now());
      return this.quotes.get(code)!;
    });
  }

  private fetchKline(code: string, options?: FetchOptions): Promise<KlineSnapshot> {
    return this.fetchOnce(`kline:${code}`, async () => {
      const series = await this.jin10.getKline(code, { count: 100 }, options);
      const snap: KlineSnapshot = { name: series.name, bars: series.klines, at: Date.now() };
      this.klines.delete(code); // 重新写入排到最后，超量时淘汰的是最久没人看的
      this.klines.set(code, snap);
      for (const old of this.klines.keys()) {
        if (this.klines.size <= MAX_KLINE_SNAPSHOTS) break;
        this.klines.delete(old);
      }
      this.bus.broadcast({ type: 'kline', code, ...snap });
      this.refreshPriceFromBars(code, snap.bars);
      return snap;
    });
  }

  /**
   * 访客要看某个品种的报价：有轮询维护的快照就直接给，没有才动用一次额度。
   *
   * @param admit 真要花额度之前调用一次，用来给访客限速；抛错就不取了。
   */
  async quote(code: string, admit?: () => void): Promise<QuoteSnapshot> {
    const snap = this.quotes.get(code);
    const maintained = !this.idle() && this.targetCodes().includes(code);
    if (snap && (maintained || Date.now() - snap.at < UNCOVERED_FRESH_MS)) return snap;
    return this.onDemand('quote', code, snap, admit, () => this.fetchQuote(code, { onDemand: true }));
  }

  /** 访客要看某个品种的分钟线：和轮询共用同一份快照，够新就不再取。 */
  async kline(code: string, admit?: () => void): Promise<KlineSnapshot> {
    const snap = this.klines.get(code);
    if (snap && Date.now() - snap.at < KLINE_FRESH_MS) return snap;
    return this.onDemand('kline', code, snap, admit, () => this.fetchKline(code, { onDemand: true }));
  }

  /** 取不到时，有旧快照就先给旧的（自带时间，页面看得出有多旧）；上游刚说过没有这个品种，就不再问第二遍。 */
  private async onDemand<T>(
    kind: 'quote' | 'kline',
    code: string,
    stale: T | undefined,
    admit: (() => void) | undefined,
    fetch: () => Promise<T>,
  ): Promise<T> {
    try {
      const rest = this.benched.get(`${kind}:${code}`);
      if (rest && rest.until > Date.now()) throw rest.err;
      if (!this.inflight.has(`${kind}:${code}`)) admit?.();
      return await fetch();
    } catch (err) {
      if (stale !== undefined) return stale;
      throw err;
    }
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
    const codes = await this.jin10.quoteCodes();
    this.noteSuccess();
    if (codes.length) this.codes = codes;
    return codes.length ? CODES_REFRESH_MS : 5 * MINUTE;
  }

  /** 上游通知品种列表变了。 */
  refreshCodes(): void {
    this.kick('codes');
  }

  /**
   * 行情主通道：完整快照（今开/最高/最低/成交量/涨跌幅）。
   *
   * 冷启动阶段（还有品种一次都没取过）用最小间隔连续打完 —— 33 个品种一次性
   * 花掉约 2% 的日额度，换来打开就是满屏数据，而不是等十几分钟慢慢长出来。
   */
  private async tickQuote(): Promise<number> {
    if (this.idle()) return 3_000;
    if (!this.ledger.canSpend('get_quote')) return RETRY_MAX_MS;

    const codes = this.targetCodes();
    const ready = this.candidates('quote', codes);
    const code = ready.find((c) => this.unseeded(c)) ?? this.pickStalest(ready, 'seededAt');
    if (!code) return 5_000;
    await this.tolerate('quote', code, this.fetchQuote(code));

    // 还有没播种的品种就继续冲刺
    return codes.some((c) => this.unseeded(c)) ? COLD_START_MS : this.pace('quote');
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

    // 几个人在看不同的品种时轮流来，先补最旧的那张
    const age = (c: string) => Date.now() - (this.klines.get(c)?.at ?? 0);
    const due = (c: string) => this.charts.includes(c) && age(c) >= CHART_DUE_MS;
    // 没有 get_quote 播种过的品种拿不到今开，除了要画图表的，先不考虑
    const codes = [...new Set([...this.charts, ...this.targetCodes()])].filter((c) => due(c) || this.quotes.has(c));
    const ready = this.candidates('kline', codes);
    const code = ready.filter(due).sort((a, b) => age(b) - age(a))[0] ?? this.pickStalest(ready, 'at');
    if (!code) return 5_000;
    await this.tolerate('kline', code, this.fetchKline(code));
    return this.pace('kline');
  }

  /**
   * 只是个别品种有问题就吞掉，通道按原节奏往下走；连接故障、或接连几个内置品种都被拒，照常抛出去退避。
   *
   * 只数内置品种：它们肯定存在，接连被拒说明是上游在维护；访客加进来的代码取不到是常事，不能拖累大家。
   */
  private async tolerate(kind: 'quote' | 'kline', code: string, work: Promise<unknown>): Promise<void> {
    try {
      await work;
      // 维护结束了：期间被拒的品种都是被牵连的，不必再等各自的停歇时间
      if (this.badStreak[kind] >= BAD_CODE_STREAK) {
        for (const key of this.benched.keys()) if (key.startsWith(`${kind}:`)) this.benched.delete(key);
      }
      this.badStreak[kind] = 0;
    } catch (err) {
      if (!isCodeProblem(err)) throw err;
      if (INSTRUMENT_BY_CODE.has(code) && ++this.badStreak[kind] >= BAD_CODE_STREAK) throw err;
      this.noteFailure(code, err);
    }
  }

  /**
   * 用最新分钟线的收盘价刷新已有快照。
   *
   * 今开来自之前的 get_quote，所以涨跌幅可以在本地正确重算；最高/最低把报价之后的每一根分钟线都算进去，
   * 只看最后一根会漏掉中间的尖峰，和同屏的图表对不上；成交量是分钟量而非累计量，因此保留原值不动。
   */
  private refreshPriceFromBars(code: string, bars: KlineBar[]): void {
    const bar = bars.at(-1);
    const prev = this.quotes.get(code)?.quote;
    if (!bar || !prev) return;

    const open = Number(prev.open);
    const quotedAt = parseTime(prev.time);
    // 休市或分钟线还没更新时，这根线比已有报价还旧：价格不能倒退，只记下刚核对过
    if (!open || !Number.isFinite(open) || quotedAt >= (bar.time + 60) * 1000) {
      this.publishQuote(code, prev);
      return;
    }

    const since = bars.filter((b) => !((b.time + 60) * 1000 <= quotedAt));
    const diff = Number(bar.close) - open;
    const digits = Math.max(...[prev.open, prev.close, prev.high, prev.low, bar.close].map(decimalsOf));
    this.publishQuote(code, {
      ...prev,
      close: bar.close,
      high: since.reduce((high, b) => pickPrice(high, b.high, Math.max), prev.high),
      low: since.reduce((low, b) => pickPrice(low, b.low, Math.min), prev.low),
      ups_price: diff.toFixed(digits),
      ups_percent: ((diff / open) * 100).toFixed(2),
      time: new Date(Math.max(bar.time * 1000, quotedAt || 0)).toISOString(),
    });
  }

  private publishQuote(code: string, quote: Quote, seededAt?: number): void {
    const at = Date.now();
    const prev = this.quotes.get(code);
    this.quotes.set(code, { quote, at, seededAt: seededAt ?? prev?.seededAt ?? 0 });
    // 价格没动就不占下行带宽；但超过 30 秒仍推一次，让前端知道链路是活的
    if (!prev || prev.quote.close !== quote.close || at - prev.at > 30_000) {
      this.bus.broadcast({ type: 'quote', quote, at });
    }
  }

  private async tickFlash(): Promise<number> {
    if (this.idle()) return 3_000;
    if (!this.ledger.canSpend('list_flash')) return RETRY_MAX_MS;
    const { items } = await this.jin10.listFlash();
    this.noteSuccess();
    this.noteContinuity('flash', items, items.some((f) => this.flashSeen.has(flashKey(f))));
    const fresh = takeFresh(items, this.flashSeen, flashKey, 2_500);
    if (fresh.length) {
      mergeLatest(this.flashes, fresh, 500);
      this.bus.broadcast({ type: 'flash', items: fresh, at: Date.now() });
    }
    return this.pace('flash');
  }

  private async tickNews(): Promise<number> {
    if (this.idle()) return 5_000;
    if (!this.ledger.canSpend('list_news')) return RETRY_MAX_MS;
    const { items } = await this.jin10.listNews();
    this.noteSuccess();
    this.noteContinuity('news', items, items.some((n) => this.newsSeen.has(n.id)));
    const fresh = takeFresh(items, this.newsSeen, (n) => n.id, 1_000);
    if (fresh.length) {
      mergeLatest(this.news, fresh, 200);
      this.bus.broadcast({ type: 'news', items: fresh, at: Date.now() });
    }
    return this.pace('news');
  }

  /** 新取到的一页和已有内容没有任何重叠，说明中间漏了：连续的部分只能从这一页最早的一条算起。 */
  private noteContinuity(feed: 'flash' | 'news', page: Array<{ time: string }>, overlaps: boolean): void {
    if (!page.length || overlaps) return;
    this.unbrokenSince[feed] = Math.min(...page.map((item) => parseTime(item.time)).filter(Number.isFinite));
  }

  private async tickCalendar(): Promise<number> {
    if (this.idle()) return 10_000;
    if (!this.ledger.canSpend('list_calendar')) return RETRY_MAX_MS;
    this.calendar = await this.jin10.listCalendar();
    this.noteSuccess();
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

  /**
   * 当前覆盖度 —— 前端把这些数字如实显示出来，不做"看起来很实时"的粉饰。
   *
   * 单品种刷新周期 = 总权重 / 合成调用速率 × (1/该品种权重)。
   */
  coverage() {
    const codes = this.targetCodes();
    const quoteMs = this.pace('quote');
    const klineMs = this.pace('kline');
    // 两条通道并行，合成调用速率取倒数之和；K 线通道要先扣掉补图表用掉的部分
    const rate = (key: 'quote' | 'kline', ms: number) => (this.ledger.canSpend(TOOL_OF[key]) ? 1 / ms : 0);
    const callsPerMs =
      rate('quote', quoteMs) + Math.max(0, rate('kline', klineMs) - this.charts.length / CHART_REFRESH_MS);
    // 额度用完时要等到零点才会再刷新，最多就显示一天
    const unit = Math.min(24 * 60 * MINUTE, codes.reduce((sum, c) => sum + this.weight(c), 0) / callsPerMs);
    const maxW = Math.max(1, ...codes.filter((c) => CORE_CODES.includes(c)).map(weightOf));

    return {
      scope: this.scope,
      codes: codes.length,
      coreCodes: CORE_CODES.length,
      /** 正在被人盯着看图表的品种数，大于 0 时总览会相应变慢 */
      charts: this.charts.length,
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

/** 上游明确说这个品种不行（不存在、已下架、没有报价），和连接、额度都无关。 */
const isCodeProblem = (err: unknown): boolean => err instanceof McpToolError && !(err instanceof McpRateLimitError);

/** 价格字符串的小数位，用来让重算出的涨跌额与原始精度一致。 */
function decimalsOf(price: string): number {
  const dot = price.indexOf('.');
  return dot === -1 ? 0 : Math.min(6, price.length - dot - 1);
}

/** 在两个价格字符串里取高或取低，保留原来的写法；其中一个不是数字就用另一个。 */
function pickPrice(a: string, b: string, choose: (x: number, y: number) => number): string {
  if (!a || !Number.isFinite(Number(a))) return b;
  return choose(Number(a), Number(b)) === Number(a) ? a : b;
}

/** 挑出没见过的条目并记住它们；记录条数封顶，先忘掉最早的。 */
function takeFresh<T>(items: T[], seen: Set<string>, keyOf: (item: T) => string, max: number): T[] {
  const fresh = items.filter((item) => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const key of seen) {
    if (seen.size <= max) break;
    seen.delete(key);
  }
  return fresh;
}
