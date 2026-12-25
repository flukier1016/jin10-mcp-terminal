import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/api';
import { useFeed, usePages, type Page } from '../src/lib/usePages';
import type { Paged } from '../src/types';
import { deferred, minutesAgo, type Deferred } from './support';

/** 每次取页都交给用例决定何时返回，并记下当时用的是哪条列表、哪个游标。 */
const setup = (initialKey = 'a', auto = true) => {
  const calls: Array<{ key: string; cursor?: string; signal: AbortSignal; reply: Deferred<Page<string>> }> = [];
  const hook = renderHook(
    ({ key }) =>
      usePages<string>(
        key,
        (cursor, signal) => {
          const reply = deferred<Page<string>>();
          calls.push({ key, cursor, signal, reply });
          return reply.promise;
        },
        auto,
      ),
    { initialProps: { key: initialKey } },
  );
  const reply = (index: number, items: string[], next: string | null = null) =>
    act(async () => calls[index]!.reply.resolve({ items, next }));
  return { ...hook, calls, reply };
};

describe('可翻页的列表', () => {
  it('自动取第一页，接着用游标往后追加，到底时 next 为 null', async () => {
    const { result, calls, reply } = setup();
    expect(result.current).toMatchObject({ items: [], busy: true });
    expect(result.current.next).toBeUndefined();
    await reply(0, ['1', '2'], 'p2');
    expect(result.current).toMatchObject({ items: ['1', '2'], busy: false, next: 'p2' });

    act(() => result.current.load('p2'));
    expect(result.current.busy).toBe(true);
    await reply(1, ['3']);
    expect(calls[1]!.cursor).toBe('p2');
    expect(result.current).toMatchObject({ items: ['1', '2', '3'], busy: false, next: null });
  });

  it('换了 key，旧请求当场作废，晚到的结果不算数', async () => {
    const { result, rerender, calls, reply } = setup();
    await reply(0, ['1'], 'p2');
    act(() => result.current.load('p2'));
    rerender({ key: 'b' });
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(result.current).toMatchObject({ items: [], busy: true });

    await reply(1, ['旧列表的第二页']);
    expect(result.current).toMatchObject({ items: [], busy: true });
    await reply(2, ['新列表']);
    expect(result.current).toMatchObject({ items: ['新列表'], busy: false });
  });

  it('失败后保留已有内容并给出原因，重试成功就撤掉', async () => {
    const { result, calls, reply } = setup();
    await reply(0, ['1'], 'p2');
    act(() => result.current.load('p2'));
    await act(async () => calls[1]!.reply.reject(new ApiError('上游超时', 'timeout')));
    expect(result.current).toMatchObject({ items: ['1'], busy: false, next: 'p2', error: '上游超时' });

    act(() => result.current.load('p2'));
    expect(result.current.error).toBeNull();
    await reply(2, ['2']);
    expect(result.current.items).toEqual(['1', '2']);
  });

  it('重试把没取到的那一页原样再取一遍，原因留到有结果为止；路上不重复发', async () => {
    const { result, calls, reply } = setup();
    await reply(0, ['1'], 'p2');
    act(() => result.current.load('p2'));
    await act(async () => calls[1]!.reply.reject(new ApiError('上游超时', 'timeout')));

    act(() => result.current.retry());
    expect(calls[2]!.cursor).toBe('p2');
    expect(result.current).toMatchObject({ items: ['1'], busy: true, error: '上游超时' });
    act(() => {
      result.current.retry();
      result.current.load('p2');
    });
    expect(calls).toHaveLength(3);
    await reply(2, ['2']);
    expect(result.current).toMatchObject({ items: ['1', '2'], busy: false, error: null });
  });

  it('从头重取：旧的先留着，取到了整个换掉，不接在后面；翻页翻到一半的作废', async () => {
    const { result, calls, reply } = setup();
    await reply(0, ['1'], 'p2');
    act(() => result.current.load('p2'));
    expect(result.current.stale).toBe(false);
    act(() => result.current.reload());
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(calls[2]!.cursor).toBeUndefined();
    expect(result.current).toMatchObject({ items: ['1'], stale: true });
    act(() => result.current.reload());
    expect(calls).toHaveLength(3);
    await reply(2, ['0', '1'], 'p3');
    expect(result.current).toMatchObject({ items: ['0', '1'], next: 'p3', stale: false });
  });

  it('换走再换回同一条列表，重新取到的也不接在旧的后面', async () => {
    const { result, rerender, reply } = setup();
    await reply(0, ['1', '2'], 'p2');
    rerender({ key: 'b' });
    rerender({ key: 'a' });
    await reply(2, ['0', '1']);
    expect(result.current.items).toEqual(['0', '1']);
  });

  it('意外错误只给一句通用说明，不把内部信息抛给用户', async () => {
    const { result, calls } = setup();
    await act(async () => calls[0]!.reply.reject(new TypeError('Failed to fetch')));
    expect(result.current.error).toBe('加载失败');
  });

  it('auto 为 false 时等人来取', () => {
    const { result, calls } = setup('live', false);
    expect(calls).toHaveLength(0);
    expect(result.current.busy).toBe(false);
  });

  it('卸载时取消还在路上的请求', () => {
    const { unmount, calls } = setup();
    unmount();
    expect(calls[0]!.signal.aborted).toBe(true);
  });
});

describe('首屏由实时推送给出的列表', () => {
  interface Item {
    n: number;
    time: string;
  }
  /** 从新到旧：第 from 条到第 to 条，编号差一，时间差一分钟。 */
  const range = (from: number, to: number): Item[] =>
    Array.from({ length: from - to + 1 }, (_, i) => ({ n: from - i, time: minutesAgo(9999 - from + i) }));
  const numbers = (items: Item[]) => items.map((item) => item.n);
  const keyOf = (item: Item) => String(item.n);

  const show = (live: Item[]) => {
    const calls: Array<{ cursor?: string; reply: Deferred<Paged<Item>> }> = [];
    const hook = renderHook(
      ({ live, gaps }) =>
        useFeed(live, gaps, keyOf, (cursor) => {
          const reply = deferred<Paged<Item>>();
          calls.push({ cursor, reply });
          return reply.promise;
        }),
      { initialProps: { live, gaps: 0 } },
    );
    return {
      ...hook,
      calls,
      more: () => act(() => hook.result.current.load(hook.result.current.next ?? hook.result.current.from)),
      reply: (index: number, items: Item[]) =>
        act(async () => calls[index]!.reply.resolve({ items, next_cursor: null, has_more: true })),
      shown: () => numbers(hook.result.current.items),
    };
  };

  it('翻过旧页以后，实时列表从末尾挤掉的留在中间，不缺一段', async () => {
    const { rerender, more, reply, shown } = show(range(100, 91));
    more();
    // 那一页还在路上，末尾就已经挤掉了几条
    rerender({ live: range(105, 96), gaps: 0 });
    await reply(0, range(90, 81));
    for (const top of [110, 118, 126]) rerender({ live: range(top, top - 9), gaps: 0 });
    expect(shown()).toEqual(numbers(range(126, 81)));

    more();
    await reply(1, range(80, 71));
    expect(shown()).toEqual(numbers(range(126, 71)));
  });

  it('没取到的那一页过一阵子再重试，中间也不缺', async () => {
    const { result, rerender, calls, more, reply, shown } = show(range(100, 91));
    more();
    await act(async () => calls[0]!.reply.reject(new ApiError('上游超时', 'timeout')));
    rerender({ live: range(108, 99), gaps: 0 });
    act(() => result.current.retry());
    expect(calls[1]!.cursor).toBe(calls[0]!.cursor);
    await reply(1, range(90, 81));
    expect(shown()).toEqual(numbers(range(108, 81)));
  });

  it('没往下翻过就跟着实时列表走，挤掉的不攒着；从当时的末尾开始翻', async () => {
    const { rerender, calls, more, reply, shown } = show(range(100, 91));
    rerender({ live: range(105, 96), gaps: 0 });
    expect(shown()).toEqual(numbers(range(105, 96)));
    more();
    expect(calls[0]!.cursor).toBe(String(Date.parse(range(96, 96)[0]!.time)));
    await reply(0, range(95, 86));
    expect(shown()).toEqual(numbers(range(105, 86)));
  });

  it('断过档就整个换成新的，留着的和翻出来的都不要', async () => {
    const { rerender, more, reply, shown } = show(range(100, 91));
    more();
    await reply(0, range(90, 81));
    rerender({ live: range(105, 96), gaps: 0 });
    rerender({ live: range(500, 491), gaps: 1 });
    expect(shown()).toEqual(numbers(range(500, 491)));
    rerender({ live: range(505, 496), gaps: 1 });
    expect(shown()).toEqual(numbers(range(505, 496)));
  });

  it('开着很久、攒得太多，就放下翻过的旧页，从实时列表重新往下翻', async () => {
    const { result, rerender, more, reply, shown } = show(range(1000, 601));
    more();
    await reply(0, range(600, 551));
    for (const top of [1400, 1800, 2200, 2600, 3000]) rerender({ live: range(top, top - 399), gaps: 0 });
    expect(shown()).toEqual(numbers(range(3000, 551)));
    rerender({ live: range(3010, 2611), gaps: 0 });
    expect(shown()).toEqual(numbers(range(3010, 2611)));
    expect(result.current.next).toBeUndefined();
  });
});
