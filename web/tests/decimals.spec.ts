import { describe, expect, it } from 'vitest';
import { widen } from '../src/lib/decimals';
import { NOW, bars, quote, tick } from './support';

const quotes = (...closes: Array<[code: string, close: string]>) =>
  new Map(closes.map(([code, close]) => [code, tick(quote(code, close))]));

describe('价格写几位小数', () => {
  it('报价和 K 线里谁写得长就跟谁，品种之间互不影响', () => {
    const euro = { code: 'EURUSD', at: NOW, bars: bars('1.13980', '1.13991') };
    const seen = widen(new Map(), quotes(['EURUSD', '1.1399'], ['XAGUSD', '57.504'], ['DJI', '45112']), [euro, null]);
    expect(Object.fromEntries(seen)).toEqual({ EURUSD: 5, XAGUSD: 3, DJI: 2 });
  });

  it('上游省掉末尾的 0、K 线换成别的品种，都不会变回去；没有变化就还是原来那一份', () => {
    const seen = widen(new Map(), quotes(['EURUSD', '1.13995'], ['XAUUSD', '4026.47']), []);
    const gold = { code: 'XAUUSD', at: NOW, bars: bars('4026.5') };
    expect(widen(seen, quotes(['EURUSD', '1.14']), [gold, null])).toBe(seen);
    expect(widen(seen, new Map(), [{ ...gold, bars: [] }])).toBe(seen);
  });
});
