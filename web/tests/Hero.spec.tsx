import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Hero } from '../src/components/Hero';
import { NOW, quote, tick } from './support';

describe('主行情区', () => {
  it.each([
    ['XAUUSD', '4026.47', '8.05', '4,026.47', '+8.05'],
    ['XAUUSD', '4026.47', '-0.35', '4,026.47', '-0.35'],
    ['USDJPY', '163.569', '0.312', '163.569', '+0.312'],
    ['EURUSD', '1.1399', '-0.0021', '1.1399', '-0.0021'],
  ])('%s 的涨跌额和报价用同样的小数位', (code, close, delta, price, change) => {
    render(<Hero code={code} now={NOW} tick={tick(quote(code, close, { ups_price: delta, ups_percent: '0.2' }))} />);
    // 报价和今开、最高、最低都用同一套位数
    expect(screen.getAllByText(price).length).toBeGreaterThan(0);
    expect(screen.getByText(change)).toBeTruthy();
  });

  it('只有现价、别的还没到，价格照常显示，今开、高低、成交量和涨跌留占位符', () => {
    const reopened = quote('XAUUSD', '4026.47', { open: '', high: '', low: '', ups_price: '', ups_percent: '' });
    render(<Hero code="XAUUSD" now={NOW} tick={tick(reopened)} />);
    expect(document.querySelector('.hero-price')!.textContent).toBe('4,026.47');
    expect(document.querySelector('.hero-price')!.className).toContain('flat');
    expect(document.querySelector('.hero-chg')!.textContent).toBe('——');
    const stats = [...document.querySelectorAll('.stat')].map((el) => el.textContent);
    expect(stats.slice(0, 4)).toEqual(['今开—', '最高—', '最低—', '成交量—']);
  });

  it.each([
    ['周六凌晨收的盘，刚核对过', '2026-07-18T05:00:00+08:00', '最后报价07/18 05:00'],
    ['没写时区的按北京时间', '2026-07-23 11:29:59', '最后报价07/23 11:29'],
    ['隔了不到半小时，照旧写更新', '2026-07-23T11:31:00+08:00', '更新40秒前'],
    ['没带时间', '', '更新40秒前'],
    ['时间读不懂', '收盘', '更新40秒前'],
    ['时间跑到了未来', '2026-07-24T12:00:00+08:00', '更新40秒前'],
  ])('休市时写最后一次报价的时间，不说成刚更新（%s）', (_, time, shown) => {
    const closed = tick(quote('XAUUSD', '4026.47', { time }), { at: NOW });
    render(<Hero code="XAUUSD" now={NOW + 40_000} tick={closed} />);
    expect([...document.querySelectorAll('.stat')].at(-1)!.textContent).toBe(shown);
  });

  it('还没有报价时全部显示占位符', () => {
    render(<Hero code="XAUUSD" now={NOW} />);
    expect(screen.getAllByText('XAUUSD')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/NaN|undefined|Invalid/);
  });
});
