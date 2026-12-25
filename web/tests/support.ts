import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { Coverage, UniverseMeta } from '../src/lib/api';
import type { QuoteTick } from '../src/lib/useStream';
import type { CalendarEvent, FlashItem, KlineBar, NewsItem, Quote, QuotaSnapshot } from '../src/types';

/** 所有用例共用的“现在”：2026-07-23（周四）北京时间 12:00:00。 */
export const NOW = Date.UTC(2026, 6, 23, 4, 0, 0);

/** 相对 NOW 往前推若干分钟，返回带时区的时间串。 */
export const minutesAgo = (n: number): string => new Date(NOW - n * 60_000).toISOString();

// ── 假的 SSE 连接 ───────────────────────────────────────────────

/** 和真的 EventSource 一样：close() 之后不再触发任何事件。 */
export class FakeEventSource {
  static all: FakeEventSource[] = [];

  static get current(): FakeEventSource {
    const es = FakeEventSource.all.at(-1);
    if (!es) throw new Error('页面还没有建立 SSE 连接');
    return es;
  }

  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  closed = false;
  private readonly handlers = new Map<string, Array<(e: MessageEvent) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }

  addEventListener(type: string, fn: (e: MessageEvent) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    if (!this.closed) act(() => this.onopen?.(new Event('open')));
  }

  fail(): void {
    if (!this.closed) act(() => this.onerror?.(new Event('error')));
  }

  /** data 传字符串时原样发出，用来模拟坏帧。 */
  emit(type: string, data: unknown): void {
    if (this.closed) return;
    const event = new MessageEvent(type, { data: typeof data === 'string' ? data : JSON.stringify(data) });
    act(() => this.handlers.get(type)?.forEach((fn) => fn(event)));
  }
}

// ── 假的服务端 ──────────────────────────────────────────────────

type Handler = (url: URL, init?: RequestInit) => unknown;

/**
 * 用一个函数顶替服务端：返回值自动套上 { ok, data } 信封，返回 Response 则原样交出去。
 * 请求被 abort 时像真的 fetch 一样立刻拒绝。返回按顺序记录的请求地址。
 */
export function stubApi(handler: Handler): URL[] {
  const calls: URL[] = [];
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    calls.push(url);
    return new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort);
      Promise.resolve()
        .then(() => handler(url, init))
        .then((data) => resolve(data instanceof Response ? data : Response.json({ ok: true, data })), reject);
    });
  });
  return calls;
}

export const apiError = (status: number, message: string, kind = 'internal'): Response =>
  Response.json({ ok: false, error: { kind, message } }, { status });

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

/** 由测试决定什么时候返回的响应，用来摆出“请求还在路上”的局面。 */
export function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 执行动作，并等它引发的请求和重渲染全部落地。 */
export const settle = (fn?: () => void): Promise<void> =>
  act(async () => {
    fn?.();
  });

/** 把时钟停在 NOW，之后只由 advance 推着走。setImmediate 留着真的，React 的 act 要靠它收尾。 */
export const freezeTime = (): void => {
  vi.useFakeTimers({
    now: NOW,
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
};

export const advance = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

// ── 数据样本 ────────────────────────────────────────────────────

export const quote = (code: string, close: string, extra: Partial<Quote> = {}): Quote => ({
  code,
  name: code,
  time: '2026-07-23T12:00:00+08:00',
  open: close,
  close,
  high: close,
  low: close,
  volume: 0,
  ups_price: '0',
  ups_percent: '0',
  ...extra,
});

export const tick = (q: Quote, extra: Partial<QuoteTick> = {}): QuoteTick => ({
  quote: q,
  at: NOW,
  dir: 'flat',
  seq: 1,
  ...extra,
});

/** 从 NOW 往回数的一段分钟线，收盘价依次为 closes。 */
export const bars = (...closes: string[]): KlineBar[] =>
  closes.map((close, i) => ({
    time: NOW / 1000 - (closes.length - 1 - i) * 60,
    open: close,
    high: close,
    low: close,
    close,
    volume: 10,
  }));

export const flash = (content: string, extra: Partial<FlashItem> = {}): FlashItem => ({
  content,
  time: minutesAgo(1),
  url: `https://flash.example.com/${encodeURIComponent(content)}`,
  ...extra,
});

export const news = (id: string, title: string, extra: Partial<NewsItem> = {}): NewsItem => ({
  id,
  title,
  introduction: '',
  time: minutesAgo(1),
  url: '',
  ...extra,
});

export const quota = (extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
  day: '2026-07-23',
  resetInMs: 12 * 3_600_000,
  tools: [
    { tool: 'get_quote', used: 300, limit: 1500, remaining: 1200, spendable: 1125, intervalMs: 64_000 },
    { tool: 'list_flash', used: 100, limit: 1500, remaining: 1400, spendable: 1325, intervalMs: 90_000 },
  ],
  ...extra,
});

export const calendarEvent = (title: string, pub_time: string, extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  pub_time,
  star: 3,
  title,
  previous: null,
  consensus: null,
  actual: null,
  revised: null,
  affect_txt: '',
  ...extra,
});

export const coverage = (extra: Partial<Coverage> = {}): Coverage => ({
  scope: 'full',
  codes: 33,
  coreCodes: 9,
  coreCycleMs: 600_000,
  cycleMs: 1_860_000,
  quoteIntervalMs: 64_000,
  klineIntervalMs: 64_000,
  dailyCalls: 2700,
  ...extra,
});

export const universe = (extra: Partial<UniverseMeta> = {}): UniverseMeta => ({
  instruments: [
    { code: 'XAUUSD', label: '现货黄金', region: 'global', asset: 'metal' },
    { code: 'EURUSD', label: '欧元/美元', region: 'eu', asset: 'fx' },
  ],
  core: ['XAUUSD'],
  regions: { global: '全球大宗', eu: '欧洲' },
  assets: { metal: '贵金属', fx: '外汇' },
  coverage: coverage(),
  sources: { jin10: true, wisburg: false },
  ...extra,
});
