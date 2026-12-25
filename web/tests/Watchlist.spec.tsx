import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Watchlist } from '../src/components/Watchlist';
import type { QuoteTick } from '../src/lib/useStream';
import { NOW, quote, tick } from './support';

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

  it('还没有报价时显示代码和等待提示，列表清空时给出引导', () => {
    const view = render(<Watchlist {...base} quotes={new Map()} />);
    expect(screen.getByRole('button', { name: 'XAUUSD 等待数据' })).toBeTruthy();
    view.rerender(<Watchlist {...base} codes={[]} quotes={new Map()} />);
    expect(screen.getByText(/暂无自选/)).toBeTruthy();
  });
});
