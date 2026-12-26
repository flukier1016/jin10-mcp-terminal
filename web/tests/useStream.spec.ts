import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStream } from '../src/lib/useStream';
import type { ConnState } from '../src/types';
import { FakeEventSource, NOW, advance, bars, coverage, flash, freezeTime, news, quota, quote } from './support';

const start = (codes = ['XAUUSD'], focus: string | null = 'XAUUSD') =>
  renderHook((props) => useStream(props.codes, props.focus), { initialProps: { codes, focus } });

const current = () => FakeEventSource.current;
const connections = () => FakeEventSource.all.length;
const params = (es: FakeEventSource) => new URL(es.url, 'http://localhost').searchParams;

const pushQuote = (close: string, at = NOW) => current().emit('quote', { quote: quote('XAUUSD', close), at });

const setVisibility = (state: DocumentVisibilityState) =>
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);

const signal = (type: 'online' | 'visibilitychange') =>
  act(() => void (type === 'online' ? window : document).dispatchEvent(new Event(type)));

beforeEach(freezeTime);

describe('订阅数据', () => {
  it('首批快讯是回填，不算新消息；之后推来的才标成新的', () => {
    const { result } = start();
    current().emit('flash', { items: [flash('旧一'), flash('旧二')] });
    expect(result.current.freshFlash.size).toBe(0);

    current().emit('flash', { items: [flash('突发'), flash('旧一')] });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['突发', '旧一', '旧二']);
    expect([...result.current.freshFlash]).toEqual([flash('突发').url]);
  });

  it('没有链接的快讯各算各的，不会挤成一条', () => {
    const { result } = start();
    current().emit('flash', { items: [flash('甲', { url: '' }), flash('乙', { url: '' })] });
    current().emit('flash', { items: [flash('丙', { url: '' }), flash('甲', { url: '' })] });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['丙', '甲', '乙']);
  });

  it('快讯最多留四百条，先丢最旧的', () => {
    const { result } = start();
    const batch = (name: string, count: number) => Array.from({ length: count }, (_, i) => flash(`${name}${i}`));
    current().emit('flash', { items: batch('旧', 300) });
    current().emit('flash', { items: batch('新', 200) });
    const kept = result.current.flashes.map((f) => f.content);
    expect([kept.length, kept[0], kept.at(-1)]).toEqual([400, '新0', '旧199']);
  });

  it('资讯按 id 去重，新的排前面', () => {
    const { result } = start();
    current().emit('news', { items: [news('1', '早盘')] });
    current().emit('news', { items: [news('2', '午盘'), news('1', '早盘')] });
    expect(result.current.news.map((n) => n.id)).toEqual(['2', '1']);
  });

  it('服务端说断过档，且和手上的一条都不重叠：整个换掉，不把旧的接在后面，也不整批标成新的', () => {
    const { result } = start();
    current().emit('flash', { items: [flash('旧一'), flash('旧二')] });
    current().emit('flash', { items: [flash('突发')] });
    current().emit('news', { items: [news('1', '早盘')] });

    current().emit('flash', { items: [flash('三小时后甲'), flash('三小时后乙')], gap: true });
    current().emit('news', { items: [news('9', '夜盘')], gap: true });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['三小时后甲', '三小时后乙']);
    expect(result.current.freshFlash.size).toBe(0);
    expect(result.current.news.map((n) => n.id)).toEqual(['9']);
    expect(result.current.gaps).toEqual({ flash: 1, news: 1 });
  });

  it('带了 gap 但和手上的有重叠（比如服务端刚重启），照常合并', () => {
    const { result } = start();
    current().emit('flash', { items: [flash('旧一'), flash('旧二')] });
    current().emit('news', { items: [news('1', '早盘')] });
    current().emit('flash', { items: [flash('突发'), flash('旧一')], gap: true });
    current().emit('news', { items: [news('2', '午盘'), news('1', '早盘')], gap: true });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['突发', '旧一', '旧二']);
    expect([...result.current.freshFlash]).toEqual([flash('突发').url]);
    expect(result.current.news.map((n) => n.id)).toEqual(['2', '1']);
    expect(result.current.gaps).toEqual({ flash: 0, news: 0 });
  });

  it('上游更正过的，原地换成新的文字：不挪位置，不标成新的，也不算断档', () => {
    const { result } = start();
    current().emit('flash', { items: [flash('突发', { id: '2' }), flash('初请 21 万人', { id: '1' })] });
    current().emit('news', { items: [news('2', '午盘'), news('1', '早盘')] });

    current().emit('flash', { items: [flash('初请 22 万人', { id: '1' })], gap: true });
    current().emit('news', { items: [news('1', '早盘（更正）')], gap: true });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['突发', '初请 22 万人']);
    expect(result.current.news.map((n) => n.title)).toEqual(['午盘', '早盘（更正）']);
    expect(result.current.freshFlash.size).toBe(0);
    expect(result.current.gaps).toEqual({ flash: 0, news: 0 });
  });

  it('推来的和手上的一模一样，页面就不用重画', () => {
    let renders = 0;
    renderHook(() => {
      renders++;
      useStream(['XAUUSD'], null);
    });
    const items = [flash('甲'), flash('乙')];
    current().emit('flash', { items });
    const before = renders;
    current().emit('flash', { items });
    expect(renders).toBe(before);
  });

  it('报价带出相对上一笔的方向，每次推送都有新的序号', () => {
    const { result } = start();
    const seen: Array<[string, number]> = [];
    for (const close of ['100', '101', '101', '99.5']) {
      pushQuote(close);
      const tick = result.current.quotes.get('XAUUSD')!;
      seen.push([tick.dir, tick.seq]);
    }
    expect(seen.map(([dir]) => dir)).toEqual(['flat', 'up', 'flat', 'down']);
    expect(new Set(seen.map(([, seq]) => seq)).size).toBe(4);
  });

  it('坏掉的一帧直接跳过，不影响后面的', () => {
    const { result } = start();
    current().emit('quote', '{"quote":');
    pushQuote('100');
    expect(result.current.quotes.get('XAUUSD')?.quote.close).toBe('100');
  });

  it('格式没错但内容不对的一帧同样跳过，不会让整页崩掉', () => {
    const { result } = start();
    current().emit('quote', { quote: null, at: NOW });
    current().emit('flash', 'null');
    current().emit('hello', {});
    pushQuote('100');
    expect(result.current.quotes.get('XAUUSD')?.quote.close).toBe('100');
  });

  it('额度重置时刻从收到推送那一刻算起', async () => {
    const { result } = start();
    await advance(5_000);
    current().emit('quota', { quota: quota({ resetInMs: 60_000 }) });
    await advance(3_000);
    expect(result.current.quota?.resetAt).toBe(NOW + 65_000);
  });

  it('hello 带来服务端时刻时，记下和本机的差；旧版不带就保持原样', () => {
    const { result } = start();
    expect(result.current.clockOffset).toBe(0);
    current().emit('hello', { quota: quota(), codes: [], serverTime: NOW - 20 * 60_000 });
    expect(result.current.clockOffset).toBe(-20 * 60_000);
    current().emit('hello', { quota: quota(), codes: [] });
    expect(result.current.clockOffset).toBe(-20 * 60_000);
  });

  it('覆盖度随 hello 和 quota 更新；旧版服务端不带这个字段时保持为空', () => {
    const { result } = start();
    current().emit('hello', { quota: quota(), codes: [] });
    expect(result.current.coverage).toBeUndefined();
    current().emit('hello', { quota: quota(), codes: [], coverage: coverage({ codes: 33 }) });
    current().emit('quota', { quota: quota(), coverage: coverage({ codes: 9 }) });
    expect(result.current.coverage?.codes).toBe(9);
    current().emit('quota', { quota: quota() });
    expect(result.current.coverage?.codes).toBe(9);
  });

  it('重连时服务端还没拿到品种列表，就继续用已有的那份', () => {
    const { result } = start();
    current().emit('hello', { quota: quota(), codes: [{ code: 'XAUUSD', name: '现货黄金' }] });
    current().emit('hello', { quota: quota(), codes: [] });
    expect(result.current.codes).toHaveLength(1);
  });

  it('服务端后来才取到的品种列表，推送过来就用上；空的不当回事', () => {
    const { result } = start();
    current().emit('hello', { quota: quota(), codes: [] });
    current().emit('codes', { codes: [{ code: 'USOIL', name: 'WTI 原油' }] });
    expect(result.current.codes).toEqual([{ code: 'USOIL', name: 'WTI 原油' }]);
    current().emit('codes', { codes: [] });
    expect(result.current.codes).toHaveLength(1);
  });
});

describe('重新订阅', () => {
  it('没在看图表时不带 focus 参数', () => {
    start(['XAUUSD'], null);
    expect(params(current()).has('focus')).toBe(false);
  });

  it('换了聚焦品种就换连接，已有的数据和连接状态都留着', () => {
    const { result, rerender } = start();
    const first = current();
    first.open();
    pushQuote('100');
    first.emit('flash', { items: [flash('甲')] });
    first.emit('news', { items: [news('1', '早盘')] });
    first.emit('calendar', { events: [{ pub_time: '2026-07-23 20:30', title: 'CPI' }] });
    first.emit('kline', { code: 'XAUUSD', bars: bars('100'), at: NOW });

    rerender({ codes: ['XAUUSD'], focus: null });
    expect(first.closed).toBe(true);
    expect(connections()).toBe(2);
    const { conn, quotes, flashes, calendar } = result.current;
    expect(conn).toBe<ConnState>('live');
    expect([quotes.size, flashes.length, result.current.news.length, calendar?.length]).toEqual([1, 1, 1, 1]);
  });

  it('品种只是换了顺序，不重连', () => {
    const { rerender } = start(['XAUUSD', 'EURUSD']);
    rerender({ codes: ['EURUSD', 'XAUUSD'], focus: 'XAUUSD' });
    expect(connections()).toBe(1);
  });
});

describe('断线重连', () => {
  it('失败后逐次加倍等待，最长 15 秒；连上以后从头计', async () => {
    const { result } = start();
    for (const wait of [1000, 2000, 4000, 8000, 15_000, 15_000]) {
      const before = connections();
      current().fail();
      expect(result.current.conn).toBe<ConnState>('down');
      await advance(wait - 1);
      expect(connections()).toBe(before);
      await advance(1);
      expect(connections()).toBe(before + 1);
    }
    current().open();
    expect(result.current.conn).toBe<ConnState>('live');
    const before = connections();
    current().fail();
    await advance(1000);
    expect(connections()).toBe(before + 1);
  });

  it('六十秒没有任何动静就当断线并重连，恢复后回到正常', async () => {
    const { result } = start();
    const first = current();
    first.open();
    first.emit('ping', { at: NOW });
    await advance(55_000);
    expect(result.current.conn).toBe<ConnState>('live');

    await advance(15_000);
    expect(result.current.conn).toBe<ConnState>('down');
    expect(first.closed).toBe(true);
    expect(connections()).toBe(2);
    current().open();
    expect(result.current.conn).toBe<ConnState>('live');
  });

  it('重连后的第一批接不上手上的，整个换掉；之后的增量照常接在前面', async () => {
    const { result } = start();
    current().emit('flash', { items: [flash('睡前')] });
    current().emit('news', { items: [news('1', '早盘')] });
    current().fail();
    await advance(1_000);
    expect(connections()).toBe(2);

    current().emit('flash', { items: [flash('醒来甲'), flash('醒来乙')] });
    current().emit('news', { items: [news('9', '夜盘')] });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['醒来甲', '醒来乙']);
    expect(result.current.freshFlash.size).toBe(0);
    expect(result.current.news.map((n) => n.id)).toEqual(['9']);

    current().emit('flash', { items: [flash('突发')] });
    current().emit('news', { items: [news('10', '快评')] });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['突发', '醒来甲', '醒来乙']);
    expect(result.current.news.map((n) => n.id)).toEqual(['10', '9']);
    expect(result.current.gaps).toEqual({ flash: 1, news: 1 });
  });

  it('重连后的第一批和手上的有重叠，照常合并', async () => {
    const { result } = start();
    current().emit('flash', { items: [flash('甲')] });
    current().fail();
    await advance(1_000);
    current().emit('flash', { items: [flash('乙'), flash('甲')] });
    expect(result.current.flashes.map((f) => f.content)).toEqual(['乙', '甲']);
    expect(result.current.gaps.flash).toBe(0);
  });

  it('心跳正常时不会误判断线', async () => {
    const { result } = start();
    current().open();
    for (let i = 0; i < 12; i++) {
      await advance(25_000);
      current().emit('ping', { at: Date.now() });
    }
    expect(connections()).toBe(1);
    expect(result.current.conn).toBe<ConnState>('live');
  });

  it('一直连不上又不报错，同样会放弃重来', async () => {
    start();
    await advance(70_000);
    expect(connections()).toBe(2);
  });

  it('电脑睡醒后页面重新可见，立刻检查并重连', () => {
    setVisibility('visible');
    const { result } = start();
    current().open();
    vi.setSystemTime(NOW + 10 * 60_000);
    signal('visibilitychange');
    expect(connections()).toBe(2);
    current().open();
    expect(result.current.conn).toBe<ConnState>('live');
  });

  it('只是切了一下标签页，连接还新鲜，就不折腾', () => {
    setVisibility('visible');
    start();
    current().open();
    vi.setSystemTime(NOW + 20_000);
    signal('visibilitychange');
    signal('online');
    expect(connections()).toBe(1);
  });

  it('切到后台就放开连接，回到前台再连上，好让第七个标签打得开', () => {
    setVisibility('visible');
    const { result } = start();
    current().open();
    expect(connections()).toBe(1);
    setVisibility('hidden');
    signal('visibilitychange');
    expect(current().closed).toBe(true);
    setVisibility('visible');
    signal('visibilitychange');
    expect(connections()).toBe(2);
    current().open();
    expect(result.current.conn).toBe<ConnState>('live');
  });

  it('一开始就在后台的标签先不连，免得占掉别人的名额', () => {
    setVisibility('hidden');
    start();
    expect(FakeEventSource.all.length).toBe(0);
    setVisibility('visible');
    signal('visibilitychange');
    expect(connections()).toBe(1);
  });

  it('网络恢复时不等退避倒计时，马上重连', async () => {
    start();
    for (let i = 0; i < 5; i++) {
      current().fail();
      await advance(15_000);
    }
    current().fail();
    const before = connections();
    signal('online');
    expect(connections()).toBe(before + 1);
    // 倒计时已经作废，不会再冒出第二条连接
    await advance(16_000);
    expect(connections()).toBe(before + 1);
  });

  it('卸载后关闭连接，不再重连，也不再响应网络事件', async () => {
    const { unmount } = start();
    const es = current();
    es.fail();
    unmount();
    await advance(120_000);
    signal('online');
    signal('visibilitychange');
    expect(connections()).toBe(1);

    const again = start();
    again.unmount();
    expect(current().closed).toBe(true);
  });
});

describe('上游状态', () => {
  it('跟着 status 事件走；页面自己断线后不再沿用旧结论', () => {
    const { result } = start();
    current().open();
    expect(result.current.upstream).toBeUndefined();
    current().emit('status', { type: 'status', mcp: 'down', detail: '暂时连不上数据源，请稍后再试' });
    expect(result.current.upstream).toMatchObject({ mcp: 'down', detail: '暂时连不上数据源，请稍后再试' });
    current().emit('status', { type: 'status', mcp: 'up' });
    expect(result.current.upstream).toMatchObject({ mcp: 'up' });

    current().emit('status', { type: 'status', mcp: 'down' });
    current().fail();
    expect(result.current.upstream).toBeUndefined();
  });
});
