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

  it('还没有报价时全部显示占位符', () => {
    render(<Hero code="XAUUSD" now={NOW} />);
    expect(screen.getAllByText('XAUUSD')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/NaN|undefined|Invalid/);
  });
});
