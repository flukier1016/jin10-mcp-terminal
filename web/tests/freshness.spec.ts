import { describe, expect, it } from 'vitest';
import { staleAfter } from '../src/lib/freshness';
import { coverage, universe } from './support';

const META = universe({
  instruments: [
    { code: 'XAUUSD', label: '现货黄金', region: 'global', asset: 'metal', weight: 3 },
    { code: 'XAGUSD', label: '现货白银', region: 'global', asset: 'metal', weight: 2 },
    { code: 'COPPER', label: '现货铜', region: 'global', asset: 'metal', weight: 2 },
    { code: 'NGAS', label: '天然气', region: 'global', asset: 'energy' },
  ],
  core: ['XAUUSD', 'XAGUSD'],
});
const minutes = (code: string, coreCycleMs: number, cycleMs: number) =>
  staleAfter(code, META, coverage({ coreCycleMs, cycleMs })) / 60_000;

describe('多久没更新算旧', () => {
  it.each([
    // 没人看图表：核心 10 分钟、长尾 30 分钟一遍
    ['XAUUSD', 600_000, 1_800_000, 15],
    ['XAGUSD', 600_000, 1_800_000, 22.5],
    ['COPPER', 600_000, 1_800_000, 45],
    ['NGAS', 600_000, 1_800_000, 45],
    // 有人在看图表，整体慢一倍；最长到 90 分钟为止
    ['XAUUSD', 1_212_000, 3_636_000, 30.3],
    ['XAGUSD', 1_212_000, 3_636_000, 45.45],
    ['NGAS', 1_212_000, 3_636_000, 90],
    // 次数用完，服务端说要等上一天，也不能一整天都不标旧
    ['XAUUSD', 28_800_000, 86_400_000, 90],
    // 只盯核心时刷得很勤，至少也给 15 分钟
    ['XAUUSD', 264_000, 792_000, 15],
    ['NGAS', 264_000, 792_000, 19.8],
  ])('%s，核心 %i 毫秒、长尾 %i 毫秒一遍：%f 分钟', (code, core, tail, expected) => {
    expect(minutes(code, core, tail)).toBeCloseTo(expected, 5);
  });

  it('自选里清单之外的品种按长尾算；还不知道刷新节奏时按最宽的算', () => {
    expect(minutes('BTCUSD', 600_000, 1_800_000)).toBe(45);
    expect(staleAfter('XAUUSD', null, coverage({ cycleMs: 1_800_000 })) / 60_000).toBe(45);
    expect(staleAfter('XAUUSD', META, undefined) / 60_000).toBe(90);
  });
});
