import { describe, expect, it } from 'vitest';
import { newestKline, priceDecimals, toSnapshot, type KlineSnapshot } from '../src/lib/kline';
import { NOW, bars } from './support';

const snapshot = (code: string, at: number, ...closes: string[]): KlineSnapshot => ({ code, at, bars: bars(...closes) });

describe('K 线快照', () => {
  it('只看当前品种里取得最晚的一份，空的不算', () => {
    const older = snapshot('XAUUSD', NOW - 1000, '1');
    const newer = snapshot('XAUUSD', NOW, '2');
    const other = snapshot('EURUSD', NOW + 1000, '3');
    const empty = snapshot('XAUUSD', NOW + 2000);
    expect(newestKline('XAUUSD', [older, newer, other, empty, null])).toBe(newer);
    expect(newestKline('USOIL', [older, newer])).toBeNull();
  });

  it('旧版服务端不带取数时刻，用最后一根线的时间顶替', () => {
    const series = { code: 'XAUUSD', name: '', klines: bars('1', '2') };
    expect(toSnapshot({ ...series, _at: 5 }).at).toBe(5);
    expect(toSnapshot(series).at).toBe(NOW);
    expect(toSnapshot({ code: 'XAUUSD', name: '', klines: [] }).bars).toEqual([]);
  });

  it('坐标轴小数位取报价里最长的，至少两位，至多六位', () => {
    expect(priceDecimals(bars('1.1', '1.13990'))).toBe(5);
    expect(priceDecimals(bars('45112'))).toBe(2);
    expect(priceDecimals(bars('0.123456789'))).toBe(6);
    expect(priceDecimals([])).toBe(2);
  });
});
