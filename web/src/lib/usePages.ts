import { useEffect, useMemo, useRef, useState } from 'react';
import type { Paged } from '../types';
import { ApiError } from './api';
import { nextCursor, timeCursor, uniqueBy } from './feed';

export interface Page<T> {
  items: T[];
  /** 下一页从哪里接着翻；null 表示到底了。 */
  next: string | null;
  total?: number;
}

interface PagesState<T> {
  key: string;
  items: T[];
  /** undefined 表示一页都还没取到。 */
  next?: string | null;
  total?: number;
  busy: boolean;
  error: string | null;
  /** 最近一次取的是后面的页，不是第一页。 */
  turning: boolean;
}

/**
 * 一条可以往下翻的列表。
 *
 * key 是列表的身份（关键词、栏目、筛选条件）。key 一换就是另一条列表：旧请求当场作废，
 * 晚到的那一页不会拼进新列表，也不会把“加载中”卡住。几个面板共用，免得同样的竞态各修一遍。
 *
 * auto 为 false 时不自动取第一页，用在首屏已经由实时推送给出的列表上。
 */
export function usePages<T>(
  key: string,
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<Page<T>>,
  auto = true,
) {
  const blank: PagesState<T> = { key, items: [], busy: auto, error: null, turning: !auto };
  const [state, setState] = useState(blank);
  const request = useRef<AbortController | null>(null);
  const cursor = useRef<string>(undefined);
  const current = state.key === key ? state : blank;

  /** 没取到就只留下原因，手上已有的不丢。 */
  const fetchFrom = (from: string | undefined, turning: boolean, error: string | null = null) => {
    request.current?.abort();
    const ac = new AbortController();
    request.current = ac;
    cursor.current = from;
    const finish = (result: Partial<PagesState<T>>) => {
      if (!ac.signal.aborted) setState({ ...current, turning, busy: false, ...result });
    };
    setState({ ...current, turning, busy: true, error });
    fetchPage(from, ac.signal).then(
      (page) => finish({ ...page, items: turning ? [...current.items, ...page.items] : page.items, error: null }),
      (e: unknown) => finish({ error: e instanceof ApiError ? e.message : '加载失败' }),
    );
  };

  useEffect(() => {
    if (auto) fetchFrom(undefined, false);
    return () => request.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return {
    ...current,
    /** 第一页正在重取，手上的是上一次的。 */
    stale: current.busy && !current.turning && current.items.length > 0,
    /** 取后面的一页，接在已有的下面。 */
    load: (from?: string) => {
      if (!current.busy) fetchFrom(from, true);
    },
    /** 从第一页重新取，取到了整个换掉。第一页本来就在路上时不重复发。 */
    reload: () => {
      if (!current.busy || current.turning) fetchFrom(undefined, false);
    },
    /** 上一次没取到的再取一遍。原因先留着，那一行不会在手指底下消失。 */
    retry: () => {
      if (!current.busy) fetchFrom(cursor.current, current.turning, current.error);
    },
  };
}

/** 挤出来的攒到这么多，就放下翻过的旧页，从实时列表重新往下翻；不然开着几天，页面越来越重。 */
const MAX_KEPT = 2000;

/**
 * 首屏由实时推送给出、往下翻才去取的列表。gaps 变了就是换了一条列表，翻出来的旧页和游标都作废。
 *
 * 实时列表只留最新的几百条，旧页是从点下去那一刻的末尾接着翻的。这以后再来新的，末尾会被挤掉：
 * 挤出来的要留在中间，不然两段之间悄悄缺一截。
 */
export function useFeed<T extends { time: string }>(
  live: T[],
  gaps: number,
  keyOf: (item: T) => string,
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<Paged<T>>,
) {
  const [round, setRound] = useState(0);
  const older = usePages<T>(
    `${gaps}/${round}`,
    async (cursor, signal) => {
      const page = await fetchPage(cursor, signal);
      return { items: page.items ?? [], next: nextCursor(page, cursor) };
    },
    false,
  );
  const turned = older.busy || older.error !== null || older.next !== undefined;
  const last = useRef(live);
  const head = useMemo(() => (turned ? uniqueBy([...live, ...last.current], keyOf) : live), [live, turned, keyOf]);
  useEffect(() => {
    last.current = head;
    if (head.length - live.length > MAX_KEPT) setRound((n) => n + 1);
  }, [head, live]);

  const items = useMemo(() => uniqueBy([...head, ...older.items], keyOf), [head, older.items, keyOf]);
  /** 一页都没翻过时从哪里往下翻。 */
  const from = useMemo(() => timeCursor(head), [head]);
  return { ...older, items, from };
}

/** 只有一份的：详情、名单。 */
export function useOne<T>(key: string, fetchOne: (signal: AbortSignal) => Promise<T>, auto = true) {
  const { items, ...rest } = usePages<T>(
    key,
    async (_, signal) => ({ items: [await fetchOne(signal)], next: null }),
    auto,
  );
  return { ...rest, data: items[0] };
}
