import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import { LAPTOP, PHONE, TABLET, stylesheet, wear } from './styles';
import {
  FakeEventSource,
  NOW,
  bars,
  coverage,
  flash,
  freezeTime,
  minutesAgo,
  news,
  quota,
  quote,
  settle,
  stubApi,
  universe,
} from './support';

vi.mock('lightweight-charts', () => import('./fakeCharts'));

const TITLE = '演示标题';
const tags = [{ dimension: 'topic', value: '黄金', score: 1 }];

/** 每个页面都有内容可看的服务端。 */
const answers = (path: string): unknown => {
  if (path === '/universe') return universe({ sources: { jin10: true, wisburg: true } });
  if (path.startsWith('/kline/')) return { code: 'XAUUSD', name: '', klines: bars('1', '2') };
  if (path === '/topics') {
    return {
      groups: { metal: '贵金属' },
      topics: [{ key: 'gold', label: '黄金', group: 'metal', keyword: '黄金' }],
      wisburg: true,
    };
  }
  if (path === '/companies') return { scanned: 1, facets: [{ name: '示例银行', count: 1, refs: [] }] };
  if (path.startsWith('/topic/')) {
    const item = { id: '1', source: 'wisburg', kind: 'report', kindLabel: '投行研报', title: TITLE, ts: NOW };
    return {
      key: 'gold',
      keyword: '黄金',
      label: '黄金',
      code: 'XAUUSD',
      items: [{ ...item, time: minutesAgo(5), companies: ['示例银行'] }],
      counts: {},
      quote: { ...quote('XAUUSD', '4026.47'), _at: NOW },
    };
  }
  if (path === '/matrix/stats') {
    const totals = { documents: 60, complete: 50, characters: 1, oldest: null, newest: null, databaseBytes: 1 };
    return { ...totals, byKind: [], byCategory: [{ key: 'ib', count: 40 }], sync: [], lastRun: null };
  }
  if (path === '/matrix/facets') return [{ dimension: 'topic', value: '黄金', count: 5 }];
  if (path === '/matrix/grid') {
    return { row: 'topic', column: 'stance', cells: [{ row: '黄金', column: '偏多', count: 5 }] };
  }
  if (path === '/matrix/search') {
    const doc = { docKey: '1', kind: 'report', category: 'ib', title: TITLE, conclusion: '', summary: '', tags };
    return { items: [{ ...doc, detailStatus: 'complete', charCount: 1, publishedAt: minutesAgo(5) }], total: 2 };
  }
  return { items: [{ id: '1', title: TITLE, time: minutesAgo(5) }], next_cursor: '2', has_more: true };
};

const click = (name: string | RegExp) => settle(() => void fireEvent.click(screen.getByRole('button', { name })));

/** 打开应用并走到某一页；行情、快讯、资讯都已经到了。 */
const open = async (page: string) => {
  stubApi((url) => answers(url.pathname.replace('/api', '')));
  render(<App />);
  await settle();
  const es = FakeEventSource.current;
  es.emit('hello', { quota: quota(), coverage: coverage(), codes: [{ code: 'XAUUSD', name: '现货黄金' }] });
  es.emit('quote', { quote: quote('XAUUSD', '4026.47', { name: '现货黄金' }), at: NOW });
  es.emit('flash', { items: [flash('演示快讯')] });
  es.emit('news', { items: [news('1', '演示资讯')] });
  await settle(() => void fireEvent.click(within(screen.getByRole('navigation')).getByText(page)));
};

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const style = (selector: string) => getComputedStyle(all(selector)[0]!);

/** 一整块的卡片，里面好几行字，本来就比 40px 高得多。 */
const CARDS = '.heat-cell, .news-item, .tl-item, .res-card, .matrix-card-open, .wb-quote, .wl-main, .wl-del';
/** 画得小，靠 ::after 上下多接住几个像素，jsdom 量不到。 */
const CAPSULES = '.tl-chip, .matrix-tags button, .flash-link';

const tooShort = () => {
  const controls = all('button, a[href], input, [role="button"]');
  // 页面没画出来的话，后面怎么查都是“没有问题”
  expect(controls.length).toBeGreaterThan(12);
  return controls
    .filter((el) => !el.matches(`${CARDS}, ${CAPSULES}`))
    .filter((el) => !(parseFloat(getComputedStyle(el).minHeight) >= 40))
    .map((el) => el.className || el.tagName);
};

beforeEach(() => freezeTime());

describe('手机和平板', () => {
  it.each([
    ['终端', PHONE],
    ['总览', PHONE],
    ['主题', PHONE],
    ['矩阵', PHONE],
    ['研究', PHONE],
    ['终端', TABLET],
  ])('%s页能点的都有 40px 高', async (page, device) => {
    wear(device);
    await open(page);
    expect(tooShort()).toEqual([]);
  });

  it('资讯页签、公司页签和品种选择里的也一样', async () => {
    wear(PHONE);
    await open('终端');
    await click('深度资讯');
    expect(tooShort()).toEqual([]);
    await click('＋ 添加品种');
    expect(tooShort()).toEqual([]);
    await click('关闭品种选择器');
    await click('主题');
    await click('公司');
    expect(tooShort()).toEqual([]);
  });

  it('输入框里有字才出现的清空按钮，也是 40px 见方', async () => {
    wear(PHONE);
    await open('终端');
    fireEvent.change(screen.getByLabelText('搜索快讯'), { target: { value: '黄金' } });
    expect(tooShort()).toEqual([]);
    expect(style('.search .close').width).toBe('40px');
  });

  it('没有悬停，移除按钮和原文链接就一直显示', async () => {
    wear(TABLET);
    await open('终端');
    expect(style('.wl-del').opacity).toBe('1');
    expect(style('.flash-link').opacity).toBe('1');
  });

  it('选中的导航点过之后还是选中的样子，不会被赖着不走的悬停样式盖掉', async () => {
    wear(PHONE);
    await open('总览');
    const { color, background } = style('.rail-btn.on');
    all('.rail-btn.on')[0]!.dataset.hover = '';
    expect(style('.rail-btn.on')).toMatchObject({ color, background });
  });

  it.each([PHONE, TABLET])('总览和矩阵的面板不限高，底下的按钮不会被切掉（$width）', async (device) => {
    wear(device);
    const limits = (page: string) => all(`${page} .panel`).map((el) => getComputedStyle(el).maxHeight);
    await open('总览');
    expect(new Set(limits('.ov'))).toEqual(new Set(['none']));
    await click('矩阵');
    expect(new Set(limits('.matrix-page'))).toEqual(new Set(['none']));
  });

  it('放不下时换行，不挤成一团：额度的标签、主题页的报价条、品种选择的搜索框', async () => {
    wear(PHONE);
    await open('终端');
    expect(style('.quota-item label').whiteSpace).toBe('nowrap');
    await click('＋ 添加品种');
    expect(style('.modal-head').flexWrap).toBe('wrap');
    expect(style('.modal-head .search').flexBasis).toBe('100%');
    await click('关闭品种选择器');
    await click('主题');
    expect(style('.wb-quote').flexWrap).toBe('wrap');
  });
});

describe('电脑', () => {
  it('焦点走到自选的某一行，移除按钮就显出来', async () => {
    await open('终端');
    // 按 Tab 走过来的焦点才要画出来，鼠标点出来的不算
    fireEvent.keyDown(document.body, { key: 'Tab' });
    screen.getByRole('button', { name: /现货黄金 4,026\.47/ }).focus();
    // jsdom 会记住算过的样式，焦点动了也不重算，所以最后才穿
    wear(LAPTOP);
    const [here, ...others] = all('.wl-del').map((el) => getComputedStyle(el).opacity);
    expect(here).toBe('1');
    expect(new Set(others)).toEqual(new Set(['0']));
  });

  it('屏幕矮的时候图能压到 150px，不会把时间轴挤出面板', async () => {
    wear(LAPTOP);
    await open('终端');
    expect(parseFloat(style('.chart-wrap').minHeight)).toBeLessThanOrEqual(150);
  });
});

it('没有比 11px 更小的字', () => {
  const src = join(import.meta.dirname, '../src');
  const code = (readdirSync(src, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.tsx'))
    .map((file) => readFileSync(join(src, file), 'utf8'));
  const sizes = [
    ...stylesheet.matchAll(/font(?:-size)?:[^;}]*?([\d.]+)px/g),
    ...code.join('\n').matchAll(/fontSize:\s*([\d.]+)/g),
  ].map(([, px]) => Number(px));
  expect(sizes.length).toBeGreaterThan(100);
  expect(sizes.filter((px) => px < 11)).toEqual([]);
});
