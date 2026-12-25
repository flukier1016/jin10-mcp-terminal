import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { all, click, open, style } from './pages';
import { LAPTOP, PHONE, TABLET, stylesheet, wear } from './styles';
import { freezeTime } from './support';

vi.mock('lightweight-charts', () => import('./fakeCharts'));

/** 一整块的卡片，里面好几行字，本来就比 40px 高得多。 */
const CARDS = '.heat-cell, .news-item, .tl-item, .res-card, .matrix-card-open, .wb-quote, .wl-main, .wl-del';
/** 画得小，靠 ::after 上下多接住几个像素或铺满整条，jsdom 量不到。 */
const CAPSULES = '.tl-chip, .tl-open, .matrix-tags button, .flash-link';
/** 图表库自带的标志，大小由它定。压在图的角上，再放大，拖着看图时容易误点出去。 */
const LOGO = '#tv-attr-logo';

const tooShort = () => {
  const controls = all('button, a[href], input, [role="button"]');
  // 页面没画出来的话，后面怎么查都是“没有问题”
  expect(controls.length).toBeGreaterThan(12);
  return controls
    .filter((el) => !el.matches(`${CARDS}, ${CAPSULES}, ${LOGO}`))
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

  it('内容比屏幕短时，导航不会被拉高', async () => {
    await open('矩阵');
    wear(LAPTOP);
    expect(style('.shell').alignContent).not.toBe('start');
    wear(TABLET);
    expect(style('.shell').alignContent).toBe('start');
  });

  it('矩阵的四列观点在手机上放得下，不用横着滚才看得到后两列', async () => {
    wear(PHONE);
    await open('矩阵');
    expect(parseFloat(style('.matrix-grid').minWidth)).toBe(0);
  });

  it('矩阵页搜索框的提示，360px 宽的手机也放得下', async () => {
    wear(PHONE);
    await open('矩阵');
    const { placeholder } = screen.getByLabelText<HTMLInputElement>('搜索研究矩阵');
    // 一个字 13px，那么宽的屏幕上输入框里只剩 225px
    expect(placeholder.length * 13).toBeLessThanOrEqual(225);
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

  it('窗口窄了，按钮和时钟一起折到第二行，还靠右：导出菜单往左展开，靠左就伸出屏幕了', async () => {
    await open('终端');
    const end = screen.getByRole('group', { name: '终端操作' }).parentElement!;
    expect(end.contains(all('.clock')[0]!)).toBe(true);
    wear({ width: 1100, touch: false });
    expect(getComputedStyle(end).marginLeft).toBe('auto');
    // 手机上拆开：时钟留在第一行，按钮占满第二行
    wear(PHONE);
    expect(getComputedStyle(end).display).toBe('contents');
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
