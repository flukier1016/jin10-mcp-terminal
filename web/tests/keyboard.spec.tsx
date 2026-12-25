import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { all, click, open, style } from './pages';
import { LAPTOP, TABLET, wear } from './styles';
import { NOW, settle } from './support';

vi.mock('lightweight-charts', () => import('./fakeCharts'));

// 只停住日期。user-event 每按一个键都要等一次真的 setTimeout
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));

const PAGES = ['终端', '总览', '主题', '研究', '矩阵'];
const CONTROL = 'button, a[href], input, [role="button"]';
const focused = () => document.activeElement as HTMLElement;

describe('读屏听到的和看到的一致', () => {
  it.each(PAGES)('%s：按钮里不套按钮，各点各的', async (page) => {
    await open(page);
    expect(all(`:is(${CONTROL}) :is(${CONTROL})`).map((el) => el.textContent)).toEqual([]);
  });

  it.each(PAGES)('%s：画成选中的，也标明选中', async (page) => {
    await open(page);
    // 顶栏的配色按钮不算：它的名字“红涨绿跌”本身就在说现在是哪一种
    const drawn = all('.shell button.on');
    expect(drawn.length).toBeGreaterThan(0);
    const silent = drawn.filter((el) => !el.matches('[aria-pressed="true"], [aria-current="true"], [aria-current="page"]'));
    expect(silent.map((el) => el.textContent)).toEqual([]);
  });

  it.each(PAGES)('%s：标出哪一块是主要内容，读屏能一步跳过顶栏和导航', async (page) => {
    await open(page);
    const main = screen.getByRole('main');
    expect(main.querySelector('.panel')).toBeTruthy();
    expect(within(main).queryByRole('navigation')).toBeNull();
  });

  it('切换之后，选中的标注跟着走', async () => {
    await open('终端');
    const pressed = () =>
      within(screen.getByRole('group', { name: '切换日历和资讯' }))
        .getAllByRole('button')
        .map((b) => [b.textContent, b.getAttribute('aria-pressed')]);
    expect(pressed()).toEqual([['财经日历', 'true'], ['深度资讯', 'false']]);
    await click('深度资讯');
    expect(pressed()).toEqual([['财经日历', 'false'], ['深度资讯', 'true']]);
  });

  it('图表有名字，日历能把焦点放上去用键盘滚', async () => {
    await open('终端');
    expect(screen.getByRole('img', { name: 'XAUUSD 分钟 K 线图' })).toBeTruthy();
    expect(screen.getByRole('region', { name: '财经日历' }).tabIndex).toBe(0);
  });
});

describe('弹窗', () => {
  /** 名称，在哪一页，先点什么，用哪个按钮打开，打开后焦点落在哪。 */
  const dialogs: Array<[string, string, string | null, RegExp, string]> = [
    ['添加品种', '终端', null, /添加品种/, 'INPUT'],
    ['资讯详情', '终端', '深度资讯', /打开资讯/, 'DIV'],
    ['智堡 · 研报', '研究', null, /打开资讯流/, 'DIV'],
    ['缓存研究详情', '矩阵', null, /查看缓存详情/, 'DIV'],
  ];

  it.each(dialogs)('%s：打开后焦点进来，Tab 只在里面转，Esc 关掉后回到原来的按钮', async (title, page, first, by, lands) => {
    await open(page);
    if (first) await click(first);
    const opener = screen.getByRole('button', { name: by });
    opener.focus();
    await userEvent.keyboard('{Enter}');
    await settle();

    const dialog = screen.getByRole('dialog', { name: title });
    expect(dialog.contains(focused())).toBe(true);
    expect(focused().tagName).toBe(lands);
    for (const shift of [false, true]) {
      const stops = new Set<Element>();
      for (let i = 0; i < 6; i++) {
        await userEvent.tab({ shift });
        expect(dialog.contains(focused())).toBe(true);
        stops.add(focused());
      }
      // 不是卡在一处不动
      expect(stops.size).toBeGreaterThan(1);
    }

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(focused()).toBe(opener);
  });

  it('下一站由弹窗自己定：Safari 按 Tab 默认只停输入框，交给它就会跑到底下的搜索框去', async () => {
    await open('终端');
    await click(/添加品种/);
    expect(focused()).toBe(screen.getByRole('textbox', { name: '搜索品种代码或名称' }));
    // 返回 false 就是没有交给浏览器
    expect(fireEvent.keyDown(focused(), { key: 'Tab' })).toBe(false);
    expect(focused()).toBe(screen.getByRole('button', { name: '关闭品种选择器' }));
    expect(fireEvent.keyDown(focused(), { key: 'Tab', shiftKey: true })).toBe(false);
    expect(focused().tagName).toBe('INPUT');
  });

  it('开着的时候，平板上底下的整页不跟着滚', async () => {
    await open('终端');
    wear(TABLET);
    expect(getComputedStyle(document.body).overflow).not.toBe('hidden');
    await click(/添加品种/);
    wear(TABLET);
    expect(getComputedStyle(document.body).overflow).toBe('hidden');
  });
});

describe('焦点看得见', () => {
  it('键盘走到的整个露出来，鼠标点的不动页面', async () => {
    await open('终端');
    const moved = vi.spyOn(Element.prototype, 'scrollIntoView');
    await userEvent.click(screen.getByRole('button', { name: '深度资讯' }));
    expect(moved).not.toHaveBeenCalled();
    await userEvent.tab();
    expect(moved.mock.contexts).toEqual([focused()]);
    expect(moved).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
  });

  it('快讯的“原文”平时藏着，焦点走到就显出来', async () => {
    await open('终端');
    fireEvent.keyDown(document.body, { key: 'Tab' });
    all('.flash-link')[0]!.focus();
    wear(LAPTOP);
    expect(style('.flash-link').opacity).toBe('1');
  });

  it('搜索框自己不画框，外面那层会', async () => {
    await open('终端');
    const box = screen.getByRole('textbox', { name: '搜索快讯' }).closest<HTMLElement>('.search')!;
    wear(LAPTOP);
    expect(getComputedStyle(box).boxShadow).toMatch(/^(none)?$/);
    within(box).getByRole('textbox').focus();
    wear(LAPTOP);
    expect(getComputedStyle(box).boxShadow).toContain('1px');
  });
});

it('系统里开了“减少动态效果”，循环播放的动画也停下来，而不是变成狂闪', async () => {
  await open('终端');
  wear({ ...LAPTOP, calm: true });
  const moving = ['.live .dot', '.skel', '.rail-btn'].flatMap(all);
  expect(moving.length).toBeGreaterThan(2);
  for (const el of moving) expect(getComputedStyle(el).getPropertyValue('animation-iteration-count')).toBe('1');
});
