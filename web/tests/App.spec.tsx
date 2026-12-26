import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import App from '../src/App';
import type { KlineSeries } from '../src/types';
import { charts } from './fakeCharts';
import {
  FakeEventSource,
  NOW,
  advance,
  apiError,
  bars,
  calendarEvent,
  coverage,
  deferred,
  flash,
  freezeTime,
  news,
  quota,
  quote,
  settle,
  stubApi,
  universe,
} from './support';

vi.mock('lightweight-charts', () => import('./fakeCharts'));

interface Routes {
  universe?: () => unknown;
  kline?: (code: string) => unknown;
  article?: () => unknown;
  /** 快讯和资讯往下翻的那几页。 */
  paged?: (path: string) => unknown;
}

const series = (code: string, ...closes: string[]): KlineSeries => ({ code, name: code, klines: bars(...closes) });

/** 打开整个应用；只有用例关心的接口才需要另外给数据。 */
const open = async (routes: Routes = {}) => {
  const calls = stubApi((url) => {
    const path = url.pathname.replace('/api', '');
    if (path === '/universe') return (routes.universe ?? universe)();
    if (path.startsWith('/kline/')) {
      const code = path.slice('/kline/'.length);
      return routes.kline ? routes.kline(code) : series(code, '1', '2');
    }
    if (path.startsWith('/news/') && routes.article) return routes.article();
    if ((path === '/flash' || path === '/news') && routes.paged) return routes.paged(path);
    if (path === '/topics') return { groups: {}, topics: [], wisburg: false };
    if (path.startsWith('/topic/')) return { key: 'gold', keyword: '', label: '黄金', items: [], counts: {}, quote: null };
    return apiError(404, `没有这个接口 ${path}`, 'not_found');
  });
  render(<App />);
  await settle();
  return () => calls.map((url) => url.pathname.replace('/api', ''));
};

const watch = (...codes: string[]) => localStorage.setItem('jin10.watchlist', JSON.stringify(codes));
const stream = () => FakeEventSource.current;
const focusOf = (es: FakeEventSource) => new URL(es.url, 'http://localhost').searchParams.get('focus');
const click = (el: Element) => settle(() => void fireEvent.click(el));
const goTo = (label: string) => click(within(screen.getByRole('navigation')).getByRole('button', { name: label }));

const activeCode = () => document.querySelector('.hero-id span')?.textContent;
const watched = () => [...document.querySelectorAll('.wl-code')].map((el) => el.textContent);
const candles = () => charts.at(-1)!.candle.data.map((point) => point.close);
/** 图上空着时写的那句话。 */
const chartText = () => document.querySelector('.chart-empty')?.textContent;

const CODES = [
  { code: 'XAUUSD', name: '现货黄金' },
  { code: 'EURUSD', name: '欧元美元' },
  { code: 'USOIL', name: 'WTI 原油' },
];

const togglePicker = async (code: string) => {
  stream().emit('hello', { quota: quota(), codes: CODES });
  await click(screen.getByRole('button', { name: '＋ 添加品种' }));
  await click(within(screen.getByRole('dialog')).getByRole('button', { name: new RegExp(code) }));
};

beforeEach(() => {
  charts.length = 0;
  freezeTime();
});

describe('记住的设置', () => {
  it('存着不认识的页面名时回到终端页，而不是一片空白', async () => {
    localStorage.setItem('jin10.view', 'hologram');
    await open();
    expect(screen.getByText('自选行情')).toBeTruthy();
  });

  it('研究源关闭时，存着的研究页退回终端页，也不去请求研究接口', async () => {
    localStorage.setItem('jin10.view', 'research');
    const paths = await open();
    expect(screen.getByText('自选行情')).toBeTruthy();
    expect(paths().filter((path) => path.startsWith('/research'))).toEqual([]);
  });

  it('研究源开着时照常停在研究页', async () => {
    localStorage.setItem('jin10.view', 'research');
    await open({ universe: () => universe({ sources: { jin10: true, wisburg: true } }) });
    expect(screen.getByLabelText('搜索智堡研究')).toBeTruthy();
  });

  it('浏览器禁止本地存储时照样能用', async () => {
    const denied = () => {
      throw new DOMException('Access is denied for this document.', 'SecurityError');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied);
    await open();
    expect(screen.getByText('自选行情')).toBeTruthy();
    await click(screen.getByRole('button', { name: '切换到日间模式' }));
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('切换日夜后，整页的底色和手机地址栏的颜色一起换', async () => {
    const page = new DOMParser().parseFromString(readFileSync(join(import.meta.dirname, '../index.html'), 'utf8'), 'text/html');
    const head = [...page.querySelectorAll('meta[name="theme-color"], style')];
    document.head.append(...head);
    onTestFinished(() => {
      head.forEach((el) => el.remove());
      document.documentElement.removeAttribute('style');
    });
    // 挂载之前那段脚本也照跑一遍
    new Function(page.querySelector('body script:not([src])')!.textContent!)();
    await open();

    const colors = () => [
      getComputedStyle(document.documentElement).backgroundColor,
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content,
    ];
    expect(colors()).toEqual(['rgb(5, 7, 12)', '#05070c']);
    await click(screen.getByRole('button', { name: '切换到日间模式' }));
    expect(colors()).toEqual(['rgb(238, 241, 246)', '#eef1f6']);
    await click(screen.getByRole('button', { name: '切换到夜间模式' }));
    expect(colors()).toEqual(['rgb(5, 7, 12)', '#05070c']);
  });

  it('自选、页面、主题和配色下次打开都还在；写坏的配色值当没存过', async () => {
    watch('EURUSD');
    localStorage.setItem('jin10.scheme', 'rainbow');
    await open();
    expect(watched()).toEqual(['EURUSD']);
    expect(screen.getByRole('button', { name: '红涨绿跌' })).toBeTruthy();

    await click(screen.getByRole('button', { name: '红涨绿跌' }));
    await click(screen.getByRole('button', { name: '切换到日间模式' }));
    await goTo('总览');
    expect(Object.fromEntries(['view', 'theme', 'scheme'].map((k) => [k, localStorage.getItem(`jin10.${k}`)]))).toEqual({
      view: 'overview',
      theme: 'light',
      scheme: 'western',
    });
  });
});

describe('自选和当前品种', () => {
  it('从列表移除正在看的品种，自动换到剩下的品种', async () => {
    watch('XAUUSD', 'EURUSD');
    await open();
    await click(screen.getByRole('button', { name: /从自选移除 现货黄金/ }));
    expect(watched()).toEqual(['EURUSD']);
    expect(activeCode()).toBe('EURUSD');
  });

  it('在选择器里取消正在看的品种，同样要换到剩下的品种', async () => {
    watch('XAUUSD', 'EURUSD');
    await open();
    await togglePicker('XAUUSD');
    expect(watched()).toEqual(['EURUSD']);
    expect(activeCode()).toBe('EURUSD');
  });

  it('移除别的品种不影响正在看的', async () => {
    watch('XAUUSD', 'EURUSD', 'USOIL');
    await open();
    await click(screen.getByRole('button', { name: /从自选移除 欧元\/美元/ }));
    expect(activeCode()).toBe('XAUUSD');
  });

  it('清空以后再添加，第一个加进来的品种自动选中', async () => {
    watch('XAUUSD');
    const paths = await open();
    await click(screen.getByRole('button', { name: /从自选移除 现货黄金/ }));
    expect(watched()).toEqual([]);
    expect(screen.queryByText('加载 K 线…')).toBeNull();
    expect(paths()).not.toContain('/kline/');
    await togglePicker('EURUSD');
    expect(watched()).toEqual(['EURUSD']);
    expect(activeCode()).toBe('EURUSD');
  });

  it('自选清空后，下次打开仍是空的，不会变回默认列表', async () => {
    watch('XAUUSD');
    const paths = await open();
    await click(screen.getByRole('button', { name: /从自选移除 现货黄金/ }));
    cleanup();
    await open();
    expect(watched()).toEqual([]);
    expect(screen.getByText(/暂无自选/)).toBeTruthy();
    expect(screen.queryByText('加载 K 线…')).toBeNull();
    expect(paths()).not.toContain('/kline/');
  });

  it('报价没到之前就显示品种名：先用品种清单里的，推送来了更全的列表再补上', async () => {
    watch('USOIL', 'EURUSD');
    await open();
    const names = () => [...document.querySelectorAll('.hero-id b, .wl-name')].map((el) => el.textContent);
    expect(names()).toEqual(['USOIL', '欧元/美元', 'USOIL']);

    stream().emit('codes', { codes: CODES });
    expect(names()).toEqual(['WTI 原油', '欧元美元', 'WTI 原油']);
    expect(screen.getByRole('button', { name: 'WTI 原油 等待数据' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '从自选移除 WTI 原油' })).toBeTruthy();

    stream().emit('quote', { quote: quote('USOIL', '81.5', { name: '西德州原油' }), at: NOW });
    expect(names()).toEqual(['西德州原油', '欧元美元', '西德州原油']);
  });

  it('从总览点一个品种，加进自选并回到终端页', async () => {
    watch('XAUUSD');
    await open();
    await goTo('总览');
    await click(screen.getByRole('button', { name: /欧元\/美元/ }));
    expect(watched()).toEqual(['XAUUSD', 'EURUSD']);
    expect(activeCode()).toBe('EURUSD');
  });
});

describe('K 线', () => {
  it('换品种时先清空旧蜡烛，新数据到了只铺满一次', async () => {
    watch('XAUUSD', 'EURUSD');
    const euro = deferred();
    await open({ kline: (code) => (code === 'EURUSD' ? euro.promise : series(code, '4020', '4026')) });
    expect(candles()).toEqual([4020, 4026]);

    await click(screen.getByRole('button', { name: /^欧元\/美元/ }));
    expect(candles()).toEqual([]);
    expect(screen.getByText('加载 K 线…')).toBeTruthy();

    await settle(() => euro.resolve(series('EURUSD', '1.1398', '1.1399')));
    expect(candles()).toEqual([1.1398, 1.1399]);
    expect(charts.at(-1)!.fits).toBe(2);
  });

  it('新品种的 K 线取不到时如实说取不到，不说成没有，也不留着上一个品种的图；推送一到就画上', async () => {
    watch('XAUUSD', 'EURUSD');
    await open({ kline: (code) => (code === 'EURUSD' ? apiError(502, '暂时连不上数据源，请稍后再试') : series(code, '4020')) });
    await click(screen.getByRole('button', { name: /^欧元\/美元/ }));
    expect(chartText()).toBe('K 线暂时取不到，恢复后自动显示');
    expect(candles()).toEqual([]);

    stream().emit('kline', { code: 'EURUSD', bars: bars('1.13', '1.14'), at: NOW });
    expect(chartText()).toBeUndefined();
    expect(candles()).toEqual([1.13, 1.14]);
  });

  it('上游说了为什么取不到就照着说；取到了但一根也没有，才说没有', async () => {
    watch('XAUUSD', 'EURUSD');
    await open({ kline: (code) => (code === 'EURUSD' ? apiError(502, '没有权限查看该品种', 'tool') : series(code)) });
    expect(chartText()).toBe('暂无 K 线数据');
    await click(screen.getByRole('button', { name: /^欧元\/美元/ }));
    expect(chartText()).toBe('取不到 K 线（没有权限查看该品种）');
    // 自选清空后没有品种了，上一个品种的原因不能还挂在图上
    await click(screen.getByRole('button', { name: /^从自选移除 (?!欧元)/ }));
    await click(screen.getByRole('button', { name: /^从自选移除 欧元/ }));
    expect([watched(), chartText()]).toEqual([[], '暂无 K 线数据']);
  });

  it('推送和接口谁的数据新就用谁的，不看谁后到', async () => {
    watch('XAUUSD');
    const rest = deferred();
    await open({ kline: () => rest.promise });
    stream().emit('kline', { code: 'XAUUSD', bars: bars('10', '11'), at: NOW });
    await settle(() => rest.resolve({ ...series('XAUUSD', '8', '9'), _at: NOW - 30_000 }));
    expect(candles()).toEqual([10, 11]);

    // 重连后服务端回填了一份更旧的快照，同样不能倒退
    stream().emit('kline', { code: 'XAUUSD', bars: bars('5', '6'), at: NOW - 600_000 });
    expect(candles()).toEqual([10, 11]);
    stream().emit('kline', { code: 'XAUUSD', bars: bars('12', '13'), at: NOW + 60_000 });
    expect(candles()).toEqual([12, 13]);
  });

  it('主报价和图表坐标轴的小数位一致', async () => {
    watch('EURUSD');
    await open({ kline: () => series('EURUSD', '1.13980', '1.13991') });
    stream().emit('quote', { quote: quote('EURUSD', '1.1399', { ups_price: '-0.0021' }), at: NOW });
    expect(document.querySelector('.hero-price')!.textContent).toBe('1.13990');
    expect(screen.getByText('-0.00210')).toBeTruthy();
    expect(charts.at(-1)!.candle.options.priceFormat).toMatchObject({ precision: 5 });
  });

  it('同一个价在主报价、自选、热力格里写得一样；换到别的品种、上游省掉末尾的 0，也不变回去', async () => {
    watch('EURUSD', 'XAUUSD');
    await open({ kline: (code) => series(code, ...(code === 'EURUSD' ? ['1.13980', '1.13991'] : ['4026.47'])) });
    const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name} `) });
    stream().emit('quote', { quote: quote('EURUSD', '1.1399', { name: '欧元' }), at: NOW });
    stream().emit('quote', { quote: quote('XAUUSD', '4026.5', { name: '黄金' }), at: NOW });
    expect(document.querySelector('.hero-price')!.textContent).toBe('1.13990');
    expect(row('欧元').getAttribute('aria-label')).toBe('欧元 1.13990 0.00%');

    await click(row('黄金'));
    stream().emit('quote', { quote: quote('EURUSD', '1.14', { name: '欧元' }), at: NOW + 1_000 });
    expect(row('欧元').querySelector('.wl-price')!.textContent).toBe('1.14000');
    await goTo('总览');
    const cell = screen.getByTitle('欧元 (EURUSD)');
    expect(cell.querySelector('.heat-price')!.textContent).toBe('1.14000');
    expect(cell.getAttribute('aria-label')).toContain('，1.14000，');
  });

  it('报价比 K 线新时推着最后一根走，K 线更新时以 K 线为准', async () => {
    watch('XAUUSD');
    await open({ kline: () => ({ ...series('XAUUSD', '100', '101'), _at: NOW }) });
    stream().emit('quote', { quote: quote('XAUUSD', '90'), at: NOW - 60_000 });
    expect(candles()).toEqual([100, 101]);
    stream().emit('quote', { quote: quote('XAUUSD', '103'), at: NOW + 1_000 });
    expect(candles()).toEqual([100, 103]);
  });
});

describe('实时连接', () => {
  const banners = () => [...document.querySelectorAll('.connection-banner')].map((el) => el.textContent);
  const badge = () => document.querySelector('.live')!.textContent;

  it('第一次打开就连不上时，不说留着快照，也不写成 0 项、0 篇', async () => {
    await open({ universe: () => apiError(502, '服务端内部错误'), kline: () => apiError(502, '暂时连不上数据源，请稍后再试') });
    stream().fail();
    expect(banners()).toEqual(['数据连接正在恢复还没取到数据，正在自动重试。']);
    expect(screen.getByText('日历还没到，取到后自动显示')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/快照|暂无|本周 0 项|0\/0/);
    await click(screen.getByRole('button', { name: '深度资讯' }));
    expect(document.body.textContent).not.toContain('0 篇');
    await goTo('总览');
    expect(document.body.textContent).not.toMatch(/0\/0/);
  });

  it('页面连上了、服务端还没连上数据源时，左上角不亮 LIVE；手上有数据才说留着快照', async () => {
    await open();
    stream().open();
    stream().emit('status', { mcp: 'connecting' });
    expect(badge()).toBe('CONNECTING');
    expect(banners()).toEqual(['正在连接数据源首批行情到达后会自动更新。']);
    stream().emit('quote', { quote: quote('XAUUSD', '4026.47'), at: NOW });
    expect(banners()).toEqual(['正在连接数据源页面保留最近一次快照，连上后会自动更新。']);
    stream().emit('status', { mcp: 'up' });
    expect(badge()).toBe('LIVE');
    expect(banners()).toEqual([]);
  });

  it('上游断了、次数用完时手上还什么都没有，也不说留着快照', async () => {
    await open();
    stream().open();
    stream().emit('status', { mcp: 'down' });
    expect(banners()).toEqual(['上游数据源暂时不可用还没取到数据。恢复后会自动更新。']);
    stream().emit('status', { mcp: 'up' });
    stream().emit('quota', { quota: quota({ tools: quota().tools.map((t) => ({ ...t, spendable: 0 })) }) });
    expect(banners()).toEqual(['今天的行情、快讯次数用完了还没取到数据，最迟北京时间零点恢复。']);
  });

  it('只有终端页带着 focus；换页重连时已有的数据不清空，也不闪断线提示', async () => {
    watch('XAUUSD');
    await open();
    const first = stream();
    first.open();
    first.emit('quote', { quote: quote('XAUUSD', '4026.47', { name: '现货黄金', ups_percent: '0.52' }), at: NOW });
    first.emit('flash', { items: [flash('突发快讯')] });
    first.emit('news', { items: [news('1', '早盘综述')] });
    first.emit('calendar', { events: [calendarEvent('美国 CPI', '2026-07-23 20:30')] });
    expect(focusOf(first)).toBe('XAUUSD');

    await goTo('总览');
    expect(first.closed).toBe(true);
    expect(focusOf(stream())).toBeNull();
    expect(screen.getByTitle(/现货黄金 \(XAUUSD\)/).textContent).toContain('+0.52%');
    expect(screen.queryByText(/数据连接/)).toBeNull();

    await goTo('终端');
    expect(focusOf(stream())).toBe('XAUUSD');
    expect(screen.getByText('突发快讯')).toBeTruthy();
    expect(screen.getByText('美国 CPI')).toBeTruthy();
    await click(screen.getByRole('button', { name: '深度资讯' }));
    expect(screen.getByText('早盘综述')).toBeTruthy();
  });

  it('页面连着但上游断了，提示一行；恢复后收起', async () => {
    await open();
    stream().open();
    const badge = document.querySelector('.live')!;
    expect(screen.queryByText(/数据源/)).toBeNull();
    expect(badge.textContent).toBe('LIVE');
    stream().emit('status', { mcp: 'down' });
    expect(screen.getByText('上游数据源暂时不可用')).toBeTruthy();
    expect(badge.textContent).toContain('PAUSED');
    expect(screen.getByText(/恢复后会自动更新/)).toBeTruthy();
    stream().emit('status', { mcp: 'down', detail: '数据源没有接受当前凭证，请检查服务端配置' });
    expect(screen.getByText(/数据源没有接受当前凭证/)).toBeTruthy();
    stream().emit('status', { mcp: 'up' });
    expect(screen.queryByText(/数据源/)).toBeNull();
    expect(badge.textContent).toBe('LIVE');
  });

  it('当天的次数用完了，说清楚是哪几类、什么时候恢复；几件事同时发生只说最要紧的一件', async () => {
    await open();
    const { tools } = quota();
    const left = (spendable: number) => ({
      quota: quota({ tools: [...tools, { ...tools[0]!, tool: 'get_kline' }].map((t) => ({ ...t, spendable })) }),
    });
    stream().open();
    stream().emit('hello', { ...left(1), codes: [] });
    stream().emit('quote', { quote: quote('XAUUSD', '4026.47'), at: NOW });
    expect(banners()).toEqual([]);

    const spent = '今天的行情、快讯、K 线次数用完了页面保留最近一次数据，最迟北京时间零点恢复。';
    stream().emit('quota', left(0));
    expect(banners()).toEqual([spent]);
    stream().emit('status', { mcp: 'down' });
    expect(banners()).toEqual([expect.stringContaining('上游数据源暂时不可用')]);
    stream().fail();
    expect(banners()).toEqual([expect.stringContaining('数据连接正在恢复')]);

    await advance(1_000);
    stream().open();
    expect(banners()).toEqual([spent]);
    stream().emit('quota', left(1));
    expect(banners()).toEqual([]);
  });

  it('连得上、只有某一类数据取不到时，说清楚是哪一类，左上角仍是 LIVE；好了就撤掉', async () => {
    await open();
    stream().open();
    stream().emit('status', { mcp: 'up', detail: 'K 线暂时取不到，其余数据照常更新' });
    expect(banners()).toEqual(['K 线暂时取不到，其余数据照常更新']);
    expect(document.querySelector('.live')!.textContent).toBe('LIVE');
    stream().emit('status', { mcp: 'up' });
    expect(banners()).toEqual([]);
  });

  it('上游断过一阵、接不上之前的内容时，快讯和资讯都整个换掉，翻出来的旧页也清掉', async () => {
    const older: Record<string, unknown> = { '/flash': [flash('更早的快讯')], '/news': [news('0', '更早的文章')] };
    await open({ paged: (path) => ({ items: older[path], next_cursor: 'c2', has_more: true }) });
    await click(screen.getByRole('button', { name: '深度资讯' }));
    stream().emit('flash', { items: [flash('断档前的快讯')] });
    stream().emit('news', { items: [news('1', '断档前的文章')] });
    await click(screen.getByRole('button', { name: '加载更早快讯' }));
    await click(screen.getByRole('button', { name: '加载更多' }));
    const shown = () => [...document.querySelectorAll('.flash-text, .news-title')].map((el) => el.textContent);
    expect(shown()).toEqual(['断档前的文章', '更早的文章', '断档前的快讯', '更早的快讯']);

    stream().emit('flash', { items: [flash('断档后的快讯')], gap: true });
    stream().emit('news', { items: [news('9', '断档后的文章')], gap: true });
    expect(shown()).toEqual(['断档后的文章', '断档后的快讯']);
  });

  it('上游更正了一条快讯和一篇资讯：原地换成新的文字，不当成新消息，翻出来的旧页也还在', async () => {
    const older: Record<string, unknown> = { '/flash': [flash('更早的快讯')], '/news': [news('0', '更早的文章')] };
    await open({ paged: (path) => ({ items: older[path], next_cursor: 'c2', has_more: true }) });
    await click(screen.getByRole('button', { name: '深度资讯' }));
    stream().emit('flash', { items: [flash('突发'), flash('初请 21 万人', { id: '1' })] });
    stream().emit('news', { items: [news('2', '午盘'), news('1', '早盘')] });
    await click(screen.getByRole('button', { name: '加载更早快讯' }));
    await click(screen.getByRole('button', { name: '加载更多' }));

    stream().emit('flash', { items: [flash('初请 22 万人', { id: '1' })] });
    stream().emit('news', { items: [news('1', '早盘（更正）')] });
    const shown = [...document.querySelectorAll('.flash-text, .news-title')].map((el) => el.textContent);
    expect(shown).toEqual(['午盘', '早盘（更正）', '更早的文章', '突发', '初请 22 万人', '更早的快讯']);
    expect(document.querySelector('.flash-item.fresh')).toBeNull();
  });

  it('页面自己断线时只说连接的事', async () => {
    await open();
    expect(screen.getByText('正在建立数据连接')).toBeTruthy();
    stream().open();
    stream().emit('status', { mcp: 'down' });
    stream().fail();
    expect(screen.getByText('数据连接正在恢复')).toBeTruthy();
    expect(screen.queryByText('上游数据源暂时不可用')).toBeNull();
  });

  it('额度重置倒计时自己走，不等服务端下一次推送', async () => {
    await open();
    stream().emit('hello', { quota: quota({ resetInMs: 3 * 3_600_000 }), codes: [] });
    expect(screen.getByLabelText('数据工具额度').textContent).toContain('3h00m');
    await advance(10 * 60_000);
    expect(screen.getByLabelText('数据工具额度').textContent).toContain('2h50m');
  });

  it('总览的覆盖度跟着推送走，不停在打开页面时那一份', async () => {
    await open();
    await goTo('总览');
    expect(document.querySelector('.ov-cov')!.textContent).toContain('覆盖品种33');
    stream().emit('quota', { quota: quota(), coverage: coverage({ codes: 21 }) });
    expect(document.querySelector('.ov-cov')!.textContent).toContain('覆盖品种21');
  });

  it('自选里哪一行算旧，跟着推送来的刷新节奏走', async () => {
    watch('XAUUSD', 'EURUSD');
    await open();
    const late = () => [...document.querySelectorAll('.wl-row:has(.wl-age) .wl-name')].map((el) => el.textContent);
    stream().emit('hello', { quota: quota(), codes: [], coverage: coverage() });
    for (const code of ['XAUUSD', 'EURUSD']) stream().emit('quote', { quote: quote(code, '1'), at: NOW - 40 * 60_000 });
    expect(late()).toEqual(['XAUUSD']);
    stream().emit('quota', { quota: quota(), coverage: coverage({ coreCycleMs: 1_800_000, cycleMs: 5_400_000 }) });
    expect(late()).toEqual([]);
  });

  it('品种清单第一次没取到，过几秒自动再取', async () => {
    let attempt = 0;
    await open({ universe: () => (attempt++ === 0 ? apiError(502, '服务刚启动') : universe()) });
    await goTo('总览');
    expect(screen.queryByText('现货黄金')).toBeNull();
    await advance(5_000);
    expect(screen.getByRole('button', { name: /现货黄金/ })).toBeTruthy();
  });
});

describe('坏数据', () => {
  it('一条坏记录只影响内容区，点重试能恢复', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    stream().emit('calendar', { events: [null] });
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('navigation')).toBeTruthy();
    expect(screen.queryByText('自选行情')).toBeNull();

    stream().emit('calendar', { events: [calendarEvent('美国 CPI', '2026-07-23 20:30')] });
    await click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByText('美国 CPI')).toBeTruthy();
  });

  it('弹层里的坏记录，点重试会先关掉弹层，不会反复出错', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open({ article: () => ({ id: '1', title: { zh: '标题不是文字' } }) });
    stream().emit('news', { items: [news('1', '早盘综述')] });
    await click(screen.getByRole('button', { name: '深度资讯' }));
    await click(screen.getByRole('button', { name: '打开资讯：早盘综述' }));
    await click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByText('自选行情')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('内容区出错后换到别的页面不受影响', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open();
    stream().emit('calendar', { events: [null] });
    await goTo('总览');
    expect(screen.getByText('市场宽度')).toBeTruthy();
  });
});

describe('审查里还没修的几处', () => {
  it('本机时钟快了二十分钟，刚到的报价仍按服务端的时刻算', async () => {
    watch('XAUUSD');
    await open();
    await advance(20 * 60_000);
    stream().emit('hello', { quota: quota(), codes: [], serverTime: NOW });
    stream().emit('quote', { quote: quote('XAUUSD', '1'), at: NOW });
    expect(screen.getByText('0秒前')).toBeTruthy();
    expect(screen.queryByText('20分钟前')).toBeNull();
  });

  it('离开终端再回来，刚才标成新的快讯不再重播', async () => {
    await open();
    stream().emit('flash', { items: [flash('旧的')] });
    stream().emit('flash', { items: [flash('突发'), flash('旧的')] });
    expect(screen.getByText('突发').closest('article')?.className).toContain('fresh');
    await goTo('总览');
    await goTo('终端');
    expect(screen.getByText('突发').closest('article')?.className).not.toContain('fresh');
  });

  it('换页后标题和读屏用的页名跟着换', async () => {
    await open();
    expect(document.title).toBe('终端 · 金十实时终端');
    expect(screen.getByRole('heading', { name: '终端' })).toBeTruthy();
    await goTo('总览');
    expect(document.title).toBe('总览 · 金十实时终端');
    expect(screen.getByRole('heading', { name: '总览' })).toBeTruthy();
  });

  it('弹窗开着时按返回，只关掉弹窗，页面还在', async () => {
    await open();
    stream().emit('hello', { quota: quota(), codes: CODES });
    await click(screen.getByRole('button', { name: '＋ 添加品种' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    await settle(() => void window.dispatchEvent(new PopStateEvent('popstate')));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('自选行情')).toBeTruthy();
  });

  it('换成排在后面的自选品种，这一行会滚进视野', async () => {
    const seen: Element[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView() {
      seen.push(this);
    };
    watch('XAUUSD', 'EURUSD');
    await open();
    stream().emit('hello', {
      quota: quota(),
      codes: [
        { code: 'XAUUSD', name: '现货黄金' },
        { code: 'EURUSD', name: '欧元美元' },
      ],
    });
    seen.length = 0;
    await click(screen.getByRole('button', { name: '欧元美元 等待数据' }));
    expect(seen.some((el) => el.classList.contains('wl-row') && el.classList.contains('on'))).toBe(true);
  });
});
