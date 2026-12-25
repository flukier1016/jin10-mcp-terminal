import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/api';
import { usePages, type Page } from '../src/lib/usePages';
import { deferred, type Deferred } from './support';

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
