import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ago,
  bjDate,
  bjDay,
  bjFull,
  bjHM,
  bjTime,
  countdown,
  dash,
  fmtDelta,
  fmtInterval,
  fmtPct,
  fmtPrice,
  fmtVolume,
  priceDigits,
  sign,
} from '../src/lib/format';
import { NOW, freezeTime } from './support';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe('价格和涨跌', () => {
  it.each([
    [45112.3, 2],
    [1000, 2],
    [999.9, 3],
    [163.569, 3],
    [99, 4],
    [7.1234, 4],
    [0.6543, 5],
    [-4026.47, 2],
  ])('%s 用 %s 位小数', (value, digits) => {
    expect(priceDigits(value)).toBe(digits);
  });

  it('报价带千分位，认不出的数一律显示占位符', () => {
    expect(fmtPrice('4026.47')).toBe('4,026.47');
    expect(fmtPrice(0)).toBe('0.00000');
    for (const bad of [null, undefined, 'N/A', NaN, Infinity]) expect(fmtPrice(bad)).toBe('—');
  });

  it('涨跌额的小数位跟着参考价走，不看涨跌额自己的大小', () => {
    expect(fmtDelta('8.05', '4026.47')).toBe('+8.05');
    expect(fmtDelta(-0.35, 4026.47)).toBe('-0.35');
    expect(fmtDelta('0.312', '163.569')).toBe('+0.312');
    expect(fmtDelta('-0.0021', '1.1399')).toBe('-0.0021');
    expect(fmtDelta('1250.5', '45112.3')).toBe('+1,250.50');
    expect(fmtDelta(0, 4026.47)).toBe('0.00');
    expect(fmtDelta(null, 4026.47)).toBe('—');
  });

  it('涨跌幅固定两位小数，正数带加号', () => {
    expect(fmtPct('0.523')).toBe('+0.52%');
    expect(fmtPct(-1.2)).toBe('-1.20%');
    expect(fmtPct(0)).toBe('0.00%');
    expect(fmtPct('--')).toBe('—');
  });

  it('服务端缺数时给的是空串，显示占位符，不当成 0', () => {
    for (const missing of ['', ' ']) {
      expect([fmtPrice(missing), fmtPct(missing), fmtDelta(missing, '4026.47'), sign(missing)]).toEqual(['—', '—', '—', 'flat']);
    }
  });

  it('取整后是零的，不带正负号', () => {
    expect([fmtPct('-0.004'), fmtPct('-0.00'), fmtPct(0.004), fmtPct(-0.006)]).toEqual(['0.00%', '0.00%', '0.00%', '-0.01%']);
    expect(fmtDelta('-0.00001', '1.1399')).toBe('0.0000');
  });

  it('指定了小数位就按指定的来，和 K 线坐标轴对得上', () => {
    expect(fmtPrice('1.1399', 5)).toBe('1.13990');
    expect(fmtDelta('-0.0021', '1.1399', 5)).toBe('-0.00210');
  });

  it('涨跌方向：零和认不出的数都算平', () => {
    expect([sign('0.1'), sign(-3), sign(0), sign('--'), sign(null), sign(undefined)]).toEqual([
      'up',
      'down',
      'flat',
      'flat',
      'flat',
      'flat',
    ]);
  });

  it('成交量按万、亿换算；没有成交量时服务端给 0，显示占位符', () => {
    expect([fmtVolume(9999), fmtVolume(10_000), fmtVolume(123_456_789), fmtVolume(0), fmtVolume(null)]).toEqual([
      '9999',
      '1.00万',
      '1.23亿',
      '—',
      '—',
    ]);
  });

  it('空值显示占位符，零和负数原样显示', () => {
    expect([dash(null), dash(undefined), dash(''), dash('0'), dash('-0.4')]).toEqual(['—', '—', '—', '0', '-0.4']);
  });
});

describe('刷新间隔', () => {
  it.each([
    [0, '按需'],
    [NaN, '按需'],
    [800, '800ms'],
    [3_500, '3.5s'],
    [64 * SECOND, '64s'],
    [119 * SECOND, '119s'],
    [2 * MINUTE, '2.0min'],
    [276 * SECOND, '4.6min'],
    [10 * MINUTE, '10min'],
    [31 * MINUTE, '31min'],
  ])('%s 毫秒显示成 %s', (ms, text) => {
    expect(fmtInterval(ms)).toBe(text);
  });

  it('倒计时不会变成负数', () => {
    expect(countdown(5 * 3600 * SECOND + 4 * MINUTE + 59 * SECOND)).toBe('5h04m');
    expect(countdown(-1)).toBe('0h00m');
  });
});

describe('时间', () => {
  beforeEach(freezeTime);

  // 每个时区各跑一遍：页面只认北京时间，结果不该跟着访客的电脑变
  it.each(['America/New_York', 'UTC', 'Asia/Shanghai'])('本机时区是 %s 时，没写时区的时间仍按北京时间理解', (zone) => {
    vi.stubEnv('TZ', zone);
    expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
    expect(bjFull('2026-07-23 12:34:56')).toBe('07/23 12:34:56');
    expect(bjFull('2026-07-23T12:34:56')).toBe('07/23 12:34:56');
    expect(bjHM('2026-07-23 09:05')).toBe('09:05');
  });

  it('带时区的时间换算成北京时间', () => {
    expect(bjFull('2026-07-23T04:34:56Z')).toBe('07/23 12:34:56');
    expect(bjFull('2026-07-23T12:34:56+08:00')).toBe('07/23 12:34:56');
    expect(bjDate('2026-07-22T16:00:00Z')).toBe('07/23');
    expect(bjTime(NOW)).toBe('12:00:00');
  });

  it('不是今年的写上年份；哪天算今年，按北京时间', () => {
    expect([bjFull('2025-07-23 12:34:56'), bjDay('2027-01-02')]).toEqual(['2025/07/23 12:34:56', '2027/01/02']);
    // 北京已经跨年，纽约还是上一年
    const newYear = Date.parse('2027-01-01T00:30:00+08:00');
    expect(bjFull('2026-12-31 23:50:00', newYear)).toBe('2026/12/31 23:50:00');
    expect(bjFull('2027-01-01 00:10:00', newYear)).toBe('01/01 00:10:00');
  });

  it('只给了日期、没有钟点的，不编一个零点出来；真在零点的照写', () => {
    expect([bjFull('2026-07-20'), bjFull('2026/7/2'), bjFull('2024-12-24')]).toEqual(['07/20', '07/02', '2024/12/24']);
    expect(bjFull('2026-07-20 00:00:00')).toBe('07/20 00:00:00');
  });

  it('午夜是 00:00:00，不是 24:00:00', () => {
    expect(bjTime('2026-07-22T16:00:00Z')).toBe('00:00:00');
    expect(bjHM('2026-07-22T16:00:00Z')).toBe('00:00');
  });

  it('认不出的时间显示占位符，不抛错也不显示 Invalid Date', () => {
    for (const bad of ['', '刚刚', '2026-13-45 99:99', NaN]) {
      expect([bjTime(bad), bjHM(bad), bjDate(bad), bjDay(bad), bjFull(bad)]).toEqual(['—', '—', '—', '—', '—']);
    }
    expect(ago(NaN, NOW)).toBe('—');
  });

  it.each([
    [0, '0秒前'],
    [59 * SECOND, '59秒前'],
    [60 * SECOND, '1分钟前'],
    [59 * MINUTE, '59分钟前'],
    [3 * 60 * MINUTE, '3小时前'],
    [50 * 60 * MINUTE, '2天前'],
    // 服务端时钟比本机快一点时，不显示负数
    [-5 * SECOND, '0秒前'],
  ])('%s 毫秒之前显示成 %s', (elapsed, text) => {
    expect(ago(NOW - elapsed, NOW)).toBe(text);
  });
});
