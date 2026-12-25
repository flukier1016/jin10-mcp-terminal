import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api';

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
}

/**
 * 一条可以往下翻的列表。
 *
 * key 是列表的身份（关键词、栏目、筛选条件）。key 一换就是另一条列表：旧请求当场作废，
 * 晚到的那一页不会拼进新列表，也不会把“加载中”卡住。四个面板共用，免得同样的竞态各修一遍。
 *
 * auto 为 false 时不自动取第一页，用在首屏已经由实时推送给出的列表上。
 */
export function usePages<T>(
  key: string,
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<Page<T>>,
  auto = true,
) {
  const blank: PagesState<T> = { key, items: [], busy: auto, error: null };
  const [state, setState] = useState(blank);
  const request = useRef<AbortController | null>(null);
  const current = state.key === key ? state : blank;

  const load = (cursor?: string) => {
    request.current?.abort();
    const ac = new AbortController();
    request.current = ac;
    const finish = (change: (s: PagesState<T>) => Partial<PagesState<T>>) => {
      if (!ac.signal.aborted) setState((s) => ({ ...s, ...change(s), busy: false }));
    };
    setState({ ...current, busy: true, error: null });
    fetchPage(cursor, ac.signal).then(
      (page) => finish((s) => ({ ...page, items: [...s.items, ...page.items] })),
      (e: unknown) => finish(() => ({ error: e instanceof ApiError ? e.message : '加载失败' })),
    );
  };

  useEffect(() => {
    if (auto) load();
    return () => request.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return { ...current, load };
}
