import { describe, expect, it, vi } from 'vitest';
import { parseTime } from '../src/lib/format';
import { safeUrl } from '../src/lib/links';
import { readStored, writeStored } from '../src/lib/storage';
import { openCode, toggleCode } from '../src/lib/watchlist';

describe('外部链接', () => {
  it.each([
    ['https://flash.example.com/detail/1?a=1#b', 'https://flash.example.com/detail/1?a=1#b'],
    ['http://example.com/x', 'http://example.com/x'],
    ['  https://example.com/x  ', 'https://example.com/x'],
    ['HTTPS://example.com/x', 'https://example.com/x'],
  ])('放行 %s', (raw, href) => {
    expect(safeUrl(raw)).toBe(href);
  });

  it.each(['javascript:alert(1)', ' JavaScript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'file:///etc/hosts', '/detail/1', '', null, undefined])(
    '拦下 %s',
    (raw) => {
      expect(safeUrl(raw)).toBeUndefined();
    },
  );
});

describe('时间解析', () => {
  const noon = Date.UTC(2026, 6, 23, 4, 0, 0);

  it.each([
    '2026-07-23 12:00:00',
    '2026-07-23 12:00',
    '2026-07-23T12:00:00',
    '2026/7/23 12:00:00',
    '2026-07-23T12:00:00.123456',
    '2026-07-23T12:00:00+08:00',
    '2026-07-23T12:00:00+0800',
    '2026-07-23 04:00:00Z',
    '2026-07-23T00:00:00-04:00',
  ])('%s 都是同一个时刻', (raw) => {
    expect(parseTime(raw)).toBe(noon);
  });

  it('只有日期时算北京时间零点，数字原样返回', () => {
    expect(parseTime('2026-07-23')).toBe(noon - 12 * 3_600_000);
    expect(parseTime(noon)).toBe(noon);
  });

  it.each(['', '待定', '12:00', '2026-13-45 99:99', '1753243200000', null, undefined])('%s 认不出来，返回 NaN', (raw) => {
    expect(parseTime(raw)).toBeNaN();
  });
});

describe('本地存储', () => {
  it('能用时照常读写', () => {
    writeStored('k', 'v');
    expect(readStored('k')).toBe('v');
    expect(readStored('没存过')).toBeNull();
  });

  it('连 localStorage 本身都不让碰时，不抛错', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => writeStored('k', 'v')).not.toThrow();
    expect(readStored('k')).toBeNull();
  });
});

describe('自选', () => {
  const state = { codes: ['A', 'B', 'C'], active: 'B' };

  it('移除当前品种后换到剩下的第一个，移除别的不受影响', () => {
    expect(toggleCode(state, 'B')).toEqual({ codes: ['A', 'C'], active: 'A' });
    expect(toggleCode(state, 'C')).toEqual({ codes: ['A', 'B'], active: 'B' });
    expect(toggleCode({ codes: ['B'], active: 'B' }, 'B')).toEqual({ codes: [], active: '' });
  });

  it('加品种排在最后；原来是空的就直接选中它', () => {
    expect(toggleCode(state, 'D')).toEqual({ codes: ['A', 'B', 'C', 'D'], active: 'B' });
    expect(toggleCode({ codes: [], active: '' }, 'D')).toEqual({ codes: ['D'], active: 'D' });
  });

  it('打开品种一定选中，不在自选里就加上，不会重复加', () => {
    expect(openCode(state, 'D')).toEqual({ codes: ['A', 'B', 'C', 'D'], active: 'D' });
    expect(openCode(state, 'C')).toEqual({ codes: ['A', 'B', 'C'], active: 'C' });
  });
});
