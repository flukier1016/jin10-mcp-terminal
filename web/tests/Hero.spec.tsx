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

  it('还没有报价时全部显示占位符', () => {
    render(<Hero code="XAUUSD" now={NOW} />);
    expect(screen.getAllByText('XAUUSD')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/NaN|undefined|Invalid/);
  });
});
