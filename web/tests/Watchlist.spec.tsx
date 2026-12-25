import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Watchlist } from '../src/components/Watchlist';
import type { QuoteTick } from '../src/lib/useStream';
import { NOW, coverage, quote, tick, universe } from './support';

const gold = (close: string, extra: Partial<QuoteTick> = {}) =>
  new Map([['XAUUSD', tick(quote('XAUUSD', close, { name: '现货黄金', ups_percent: '0.52' }), extra)]]);

const base = { codes: ['XAUUSD'], active: 'XAUUSD', now: NOW, onPick: () => undefined, onRemove: () => undefined };

/** CSS 动画只在节点新插入时从头播放，所以“重新闪一次”等价于换了一个闪烁节点。 */
const flashNode = () => document.querySelector('.tick-up, .tick-down');

describe('自选列表', () => {
  it('连续两次上涨要闪两次，键盘焦点始终留在原来那一行', () => {
    const view = render(<Watchlist {...base} quotes={gold('4026.47', { dir: 'up', seq: 1 })} />);
    const row = screen.getByRole('button', { name: /现货黄金.*4,026\.47/ });
    row.focus();
    const first = flashNode();
    expect(first?.className).toContain('tick-up');

    view.rerender(<Watchlist {...base} quotes={gold('4027.10', { dir: 'up', seq: 2 })} />);
    expect(flashNode()).not.toBeNull();
    expect(flashNode()).not.toBe(first);
    expect(document.activeElement).toBe(row);
    expect(row.textContent).toContain('4,027.10');
  });

  it('价格没动时不闪，下跌闪的是另一种颜色', () => {
    const view = render(<Watchlist {...base} quotes={gold('4026.47')} />);
    expect(flashNode()).toBeNull();
    view.rerender(<Watchlist {...base} quotes={gold('4020.00', { dir: 'down', seq: 2 })} />);
    expect(flashNode()?.className).toContain('tick-down');
  });

  it('点击或回车选中品种，点叉只移除不选中', async () => {
    const onPick = vi.fn();
    const onRemove = vi.fn();
    const user = userEvent.setup();
    render(<Watchlist {...base} quotes={gold('4026.47')} onPick={onPick} onRemove={onRemove} />);

    await user.click(screen.getByText('现货黄金'));
    screen.getByRole('button', { name: /现货黄金 4,026/ }).focus();
    await user.keyboard('{Enter}');
    expect(onPick.mock.calls).toEqual([['XAUUSD'], ['XAUUSD']]);

    await user.click(screen.getByRole('button', { name: '从自选移除 现货黄金' }));
    expect(onRemove).toHaveBeenCalledWith('XAUUSD');
    expect(onPick).toHaveBeenCalledTimes(2);
  });

  it('选中和移除是并排的两个按钮，不是一个套着另一个', () => {
    render(<Watchlist {...base} quotes={gold('4026.47')} />);
    const pick = screen.getByRole('button', { name: /现货黄金 4,026/ });
    const remove = screen.getByRole('button', { name: '从自选移除 现货黄金' });
    expect(pick.contains(remove)).toBe(false);
    expect(pick.getAttribute('aria-current')).toBe('true');
  });

  it('移除之后焦点落到旁边一行的移除按钮，键盘可以接着删', async () => {
    const Editable = () => {
      const [codes, setCodes] = useState(['XAUUSD', 'USOIL', 'EURUSD']);
      const drop = (code: string) => setCodes((all) => all.filter((c) => c !== code));
      return <Watchlist {...base} codes={codes} quotes={new Map()} onRemove={drop} />;
    };
    const user = userEvent.setup();
    render(<Editable />);
    const remaining = () => [...document.querySelectorAll('.wl-code')].map((el) => el.textContent);
    const focused = () => document.activeElement?.getAttribute('aria-label');

    screen.getByRole('button', { name: '从自选移除 USOIL' }).focus();
    await user.keyboard('{Enter}');
    expect(remaining()).toEqual(['XAUUSD', 'EURUSD']);
    expect(focused()).toBe('从自选移除 EURUSD');

    // 删的是最后一行，就往上找
    await user.keyboard('{Enter}');
    expect(remaining()).toEqual(['XAUUSD']);
    expect(focused()).toBe('从自选移除 XAUUSD');
  });

  it('右上角写自选里最旧的那一笔，自选以外的品种刚更新过不算数', () => {
    const at = (minutes: number) => ({ at: NOW - minutes * 60_000 });
    const quotes = new Map([
      ['XAUUSD', tick(quote('XAUUSD', '4026.47'), at(2))],
      ['EURUSD', tick(quote('EURUSD', '1.1399'), at(9))],
      ['DJI', tick(quote('DJI', '45112'), at(0))],
    ]);
    const corner = () => document.querySelector('.panel-sub')!.textContent;
    const view = render(<Watchlist {...base} codes={['XAUUSD', 'EURUSD', 'USOIL']} quotes={quotes} />);
    expect(corner()).toBe('最旧 9分钟前');
    view.rerender(<Watchlist {...base} codes={['XAUUSD']} quotes={quotes} />);
    expect(corner()).toBe('最旧 2分钟前');
    view.rerender(<Watchlist {...base} codes={['USOIL']} quotes={quotes} />);
    expect(corner()).toBe('等待数据');
    view.rerender(<Watchlist {...base} codes={[]} quotes={quotes} />);
    expect(corner()).toBe('');
  });

  it('太久没更新的那一行带着自己的时间，读屏也听得到；没超时的不写', () => {
    const old = { at: NOW - 40 * 60_000 };
    const quotes = new Map([
      ['XAUUSD', tick(quote('XAUUSD', '4026.47', { name: '现货黄金', ups_percent: '0.52' }), old)],
      // 长尾半小时才轮到一次，四十分钟不算晚
      ['EURUSD', tick(quote('EURUSD', '1.1399', { name: '欧元/美元', ups_percent: '0.1' }), old)],
    ]);
    const shown = { ...base, codes: ['XAUUSD', 'EURUSD'], quotes, meta: universe() };
    const view = render(<Watchlist {...shown} coverage={coverage()} />);
    const rows = () => [...document.querySelectorAll('.wl-main')].map((el) => el.getAttribute('aria-label'));
    expect(rows()).toEqual(['现货黄金 4,026.47 +0.52%，40分钟前更新，数据较旧', '欧元/美元 1.1399 +0.10%']);
    expect([...document.querySelectorAll('.wl-age')].map((el) => el.textContent)).toEqual(['40分钟前']);

    view.rerender(<Watchlist {...shown} coverage={coverage()} now={NOW + 10 * 60_000} />);
    expect(document.querySelectorAll('.wl-age')).toHaveLength(2);
    // 有人在看图表，整体慢了一倍
    view.rerender(<Watchlist {...shown} coverage={coverage({ coreCycleMs: 1_800_000, cycleMs: 5_400_000 })} />);
    expect(document.querySelectorAll('.wl-age')).toHaveLength(0);
  });

  it('涨跌还没有的品种，读屏听到的是“涨跌未知”，不是一个横杠', () => {
    const reopened = quote('XAUUSD', '4026.47', { name: '现货黄金', ups_price: '', ups_percent: '' });
    render(<Watchlist {...base} quotes={new Map([['XAUUSD', tick(reopened)]])} />);
    expect(screen.getByRole('button', { name: '现货黄金 4,026.47 涨跌未知' })).toBeTruthy();
  });

  it('还没有报价时显示代码和等待提示，列表清空时给出引导', () => {
    const view = render(<Watchlist {...base} quotes={new Map()} />);
    expect(screen.getByRole('button', { name: 'XAUUSD 等待数据' })).toBeTruthy();
    view.rerender(<Watchlist {...base} codes={[]} quotes={new Map()} />);
    // 手机上那个按钮在左边，不能说“右上角”
    expect(screen.getByText('暂无自选，点顶栏的“添加品种”')).toBeTruthy();
  });
});
