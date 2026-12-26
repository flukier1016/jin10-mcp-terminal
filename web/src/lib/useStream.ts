import { useEffect, useRef, useState } from 'react';
import type {
  CalendarEvent,
  ConnState,
  FlashItem,
  NewsItem,
  Quote,
  QuoteCode,
  QuotaSnapshot,
} from '../types';
import type { Coverage } from './api';
import { flashKey, joinFeed } from './feed';
import { newestKline, type KlineSnapshot } from './kline';
import { apiUrl } from './runtime';

export interface QuoteTick {
  quote: Quote;
  at: number;
  /** 相对上一笔的方向，用于触发闪烁动画。 */
  dir: 'up' | 'down' | 'flat';
  /** 每次收到推送自增，作为动画的 key。 */
  seq: number;
}

/** 额度快照加上按本机时钟算好的重置时刻：推送不是每秒都有，倒计时得自己走。 */
export type QuotaState = QuotaSnapshot & { resetAt: number };

export interface UpstreamStatus {
  mcp: 'up' | 'down' | 'connecting';
  detail?: string;
}

export interface StreamState {
  conn: ConnState;
  quotes: Map<string, QuoteTick>;
  kline: KlineSnapshot | null;
  flashes: FlashItem[];
  freshFlash: Set<string>;
  news: NewsItem[];
  /** 快讯、资讯各断过几次档。断一次就是另一条列表，之前往下翻出来的旧页不能再接在后面。 */
  gaps: { flash: number; news: number };
  /** 还没推来时是 null，和“这周没有事件”分得开。 */
  calendar: CalendarEvent[] | null;
  quota: QuotaState | null;
  codes: QuoteCode[];
  /** 服务端和数据源之间通不通；页面自己断线、或服务端版本较旧时未知。 */
  upstream?: UpstreamStatus;
  /** 旧版服务端不推送覆盖度。 */
  coverage?: Coverage;
  /** 服务端时钟减本机时钟。访客电脑快了或慢了，“多久以前”仍按服务端算。 */
  clockOffset: number;
}

/** 服务端每 25 秒必有一次心跳，这么久什么都没收到，就是连接已经悄悄断了。 */
const SILENCE_MS = 60_000;
const CHECK_MS = 5_000;

const withReset = (quota: QuotaSnapshot): QuotaState => ({ ...quota, resetAt: Date.now() + quota.resetInMs });

/**
 * 订阅服务端 SSE。
 *
 * 自选或聚焦变化时重建连接：重连本身不消耗金十额度（服务端只是换个订阅集合），
 * 换来的是新品种立刻被纳入轮询并立即回填首屏快照。已经收到的数据在重连期间一直留着。
 *
 * focus 是正在看图表的品种；没在看图表时传 null，服务端就能把 K 线额度让给总览。
 */
export function useStream(codes: string[], focus: string | null): StreamState {
  const [state, setState] = useState<StreamState>({
    conn: 'connecting',
    quotes: new Map(),
    kline: null,
    flashes: [],
    freshFlash: new Set(),
    news: [],
    gaps: { flash: 0, news: 0 },
    calendar: null,
    quota: null,
    codes: [],
    clockOffset: 0,
  });

  const latest = useRef(state);
  const seq = useRef(0);
  const key = `${[...codes].sort().join(',')}|${focus ?? ''}`;

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: number | undefined;
    let backoff = 1000;
    let heardAt = 0;

    // 收到事件的当下就把新状态算好。放进 setState 的回调里会拖到渲染时才执行，一帧坏数据就能让整页崩掉
    const update = (change: (s: StreamState) => Partial<StreamState>) => {
      const changes = change(latest.current);
      // 没带来新东西的一帧，不惊动页面
      if (!Object.keys(changes).length) return;
      latest.current = { ...latest.current, ...changes };
      setState(latest.current);
    };

    const drop = () => {
      es?.close();
      es = null;
      update(() => ({ conn: 'down', upstream: undefined }));
      retry = window.setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 15_000);
    };

    const connect = () => {
      clearTimeout(retry);
      // 后台标签不占着连接。HTTP/1.1 下一个浏览器对同一地址只能同时开六条，第七个标签会一直打不开
      if (document.visibilityState === 'hidden') {
        es?.close();
        es = null;
        return;
      }
      es?.close();
      heardAt = Date.now();
      const chart = focus ? `&focus=${encodeURIComponent(focus)}` : '';
      const source = new EventSource(apiUrl(`/stream?codes=${encodeURIComponent(codes.join(','))}${chart}`));
      es = source;

      source.onopen = () => {
        backoff = 1000;
        update(() => ({ conn: 'live' }));
      };
      source.onerror = drop;

      const on = <T,>(type: string, change: (d: T, s: StreamState) => Partial<StreamState>) => {
        source.addEventListener(type, (ev) => {
          heardAt = Date.now();
          try {
            const data = JSON.parse((ev as MessageEvent).data) as T;
            update((s) => change(data, s));
          } catch {
            /* 忽略坏帧 */
          }
        });
      };

      on<{ quota: QuotaSnapshot; codes?: QuoteCode[]; coverage?: Coverage; serverTime?: number }>('hello', (d, s) => ({
        conn: 'live',
        quota: withReset(d.quota),
        coverage: d.coverage ?? s.coverage,
        // 服务端刚重启时品种列表可能还没取到，先沿用手上的
        codes: d.codes?.length ? d.codes : s.codes,
        clockOffset: typeof d.serverTime === 'number' ? d.serverTime - Date.now() : s.clockOffset,
      }));

      // 品种列表是服务端后来才取到的，会补发给已经打开的页面
      on<{ codes: QuoteCode[] }>('codes', ({ codes }) => (codes.length ? { codes } : {}));

      on<{ quota: QuotaSnapshot; coverage?: Coverage }>('quota', (d, s) => ({
        quota: withReset(d.quota),
        coverage: d.coverage ?? s.coverage,
      }));

      on<UpstreamStatus>('status', ({ mcp, detail }) => ({ upstream: { mcp, detail } }));

      on<{ quote: Quote; at: number }>('quote', ({ quote, at }, s) => {
        const before = Number(s.quotes.get(quote.code)?.quote.close);
        const after = Number(quote.close);
        const dir = after > before ? 'up' : after < before ? 'down' : 'flat';
        return { quotes: new Map(s.quotes).set(quote.code, { quote, at, dir, seq: ++seq.current }) };
      });

      // 重连后服务端会回填一份快照，可能比手上的旧，不能倒退
      on<KlineSnapshot>('kline', ({ code, bars, at }, s) => ({
        kline: newestKline(code, [{ code, bars: bars ?? [], at }, s.kline]),
      }));

      // 每次连上后的第一批是回填。电脑睡久了再醒，它可能和手上的接不上，和服务端明说断档（gap）同样处理
      const backfill = { flash: true, news: true };

      on<{ items: FlashItem[]; gap?: boolean }>('flash', (d, s) => {
        const { items, fresh, broken } = joinFeed(s.flashes, d.items ?? [], flashKey, backfill.flash || !!d.gap);
        backfill.flash = false;
        if (items === s.flashes) return {};
        const flashes = items.slice(0, 400);
        if (broken) return { flashes, freshFlash: new Set(), gaps: { ...s.gaps, flash: s.gaps.flash + 1 } };
        // 首屏回填的一整批不该全部高亮，只有增量推送才标记为“新”
        if (!s.flashes.length) return { flashes };
        return { flashes, freshFlash: new Set([...fresh.map(flashKey), ...s.freshFlash].slice(0, 60)) };
      });

      on<{ items: NewsItem[]; gap?: boolean }>('news', (d, s) => {
        const { items, broken } = joinFeed(s.news, d.items ?? [], (n) => n.id, backfill.news || !!d.gap);
        backfill.news = false;
        if (items === s.news) return {};
        return { news: items.slice(0, 200), gaps: broken ? { ...s.gaps, news: s.gaps.news + 1 } : s.gaps };
      });

      on<{ events: CalendarEvent[] }>('calendar', (d) => ({ calendar: d.events ?? [] }));

      on<unknown>('ping', () => ({ conn: 'live' }));
    };

    // 电脑睡眠或网络悄悄断掉时，浏览器不会报错，只能靠多久没动静来判断
    const check = () => {
      if (es && Date.now() - heardAt >= SILENCE_MS) drop();
    };
    // 刚恢复网络、刚切回这个页面：正等着重试或早就没动静的，马上重连，不必等倒计时
    const wake = () => {
      check();
      if (!es) connect();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearTimeout(retry);
        es?.close();
        es = null;
        return;
      }
      wake();
    };

    connect();
    const watchdog = window.setInterval(check, CHECK_MS);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(retry);
      clearInterval(watchdog);
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', onVisibility);
      es?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return state;
}

/** 每秒滴答一次，供“N秒前”这类相对时间实时走动。 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
