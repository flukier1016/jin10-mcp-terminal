import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Overview } from '../src/components/Overview';
import type { QuoteTick } from '../src/lib/useStream';
import { NOW, apiError, coverage, deferred, quote, settle, stubApi, tick, universe } from './support';

const META = universe({
  instruments: [
    { code: 'XAUUSD', label: '黄金', region: 'global', asset: 'metal' },
    { code: 'USOIL', label: '原油', region: 'global', asset: 'energy' },
    { code: 'DJI', label: '道指', region: 'us', asset: 'index' },
    { code: 'N225', label: '日经', region: 'jp', asset: 'index' },
  ],
  regions: { global: '全球大宗', us: '美国', jp: '日本' },
  assets: { metal: '贵金属', energy: '能源', index: '股指' },
});

const quotes = (changes: Record<string, string>): Map<string, QuoteTick> =>
  new Map(Object.entries(changes).map(([code, ups_percent]) => [code, tick(quote(code, '100', { name: '', ups_percent }))]));

const base: ComponentProps<typeof Overview> = { meta: META, quotes: new Map(), now: NOW, onPick: () => undefined };

const movers = () => {
  const [top, bottom] = [...document.querySelectorAll('.mover-col')].map((col) => col.textContent);
  return { top, bottom };
};
const rows = () =>
  [...document.querySelectorAll('.agg-row')].map((row) => [
    row.querySelector('.agg-label')!.textContent,
    row.querySelector('.agg-val')!.textContent,
  ]);

describe('总览', () => {
  it('一条行情都没到时说在等数据，不同时宣称全线上涨和全线下跌', () => {
    render(<Overview {...base} />);
    expect(document.body.textContent).not.toMatch(/全线/);
    expect(screen.getAllByText(/等待行情/).length).toBeGreaterThan(0);
    expect(document.querySelector('.breadth-legend')!.textContent).toContain('多头占比 —');
  });

  it('单边行情里，空着的那一栏直接说没有', () => {
    const view = render(<Overview {...base} quotes={quotes({ XAUUSD: '-0.5', DJI: '-1.2' })} />);
    expect(movers().top).toBe('领涨无上涨品种');
    expect(movers().bottom).toBe('领跌道指-1.20%黄金-0.50%');

    view.rerender(<Overview {...base} quotes={quotes({ XAUUSD: '0.5' })} />);
    expect(movers().bottom).toBe('领跌无下跌品种');
  });

  it('没有覆盖到的分组显示占位符并排在最后，不冒充平盘', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4', DJI: '-1.2' })} />);
    expect(rows()).toEqual([
      ['全球大宗', '+0.40%'],
      ['美国', '-1.20%'],
      ['日本', '—'],
    ]);
    expect(document.querySelectorAll('.agg-row')[2]!.querySelector('.dbar-fill')).toBeNull();
  });

  it('平盘和待更新的格子用主题变量上色，日间模式下也看得见', () => {
    const html = renderToStaticMarkup(<Overview {...base} quotes={quotes({ XAUUSD: '0' })} />);
    const styles = [...html.matchAll(/class="heat-cell[^"]*" style="([^"]*)"/g)].map((m) => m[1]!);
    expect(styles).toHaveLength(4);
    for (const style of styles) {
      expect(style).not.toContain('255');
      expect(style).toMatch(/background:[^;]*var\(--/);
      expect(style).toMatch(/border-color:[^;]*var\(--/);
    }
  });

  it('涨跌分布、覆盖数和分组切换都按实际数据算', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4', USOIL: '0', DJI: '-1.2' })} />);
    expect(screen.getByText('3/4 已覆盖')).toBeTruthy();
    expect(document.querySelector('.breadth-legend')!.textContent).toBe('▲ 1 涨— 1 平▼ 1 跌多头占比 33%');

    fireEvent.click(screen.getByRole('button', { name: '品种' }));
    expect(rows()).toEqual([
      ['贵金属', '+0.40%'],
      ['能源', '0.00%'],
      ['股指', '-1.20%'],
    ]);
  });

  it('点热力格选中品种，太久没更新的格子有标记', () => {
    const onPick = vi.fn();
    const old = new Map([['DJI', tick(quote('DJI', '45112', { ups_percent: '1' }), { at: NOW - 16 * 60_000 })]]);
    render(<Overview {...base} quotes={old} onPick={onPick} />);
    const cell = screen.getByTitle(/DJI/);
    expect(cell.className).toContain('stale');
    expect(cell.textContent).toContain('16分钟前');
    fireEvent.click(cell);
    expect(onPick).toHaveBeenCalledWith('DJI');
  });
});

describe('覆盖度', () => {
  const panel = () => within(document.querySelector<HTMLElement>('.ov-cov')!);
  const shown = () => document.querySelector('.ov-cov')!.textContent;

  it('刷新节奏按实际快慢显示', () => {
    render(<Overview {...base} meta={universe({ coverage: coverage({ coreCycleMs: 276_000, cycleMs: 1_860_000 }) })} />);
    expect(shown()).toContain('核心刷新4.6min');
    expect(shown()).toContain('长尾刷新31min');
  });

  it('推送里带了覆盖度就用推送的，没有才用接口那份', () => {
    const view = render(<Overview {...base} />);
    expect(shown()).toContain('覆盖品种33');
    view.rerender(<Overview {...base} coverage={coverage({ codes: 21 })} />);
    expect(shown()).toContain('覆盖品种21');
  });

  it('切换范围后马上显示新范围，之后继续跟着推送走', async () => {
    const answer = deferred();
    stubApi(() => answer.promise);
    const view = render(<Overview {...base} coverage={coverage()} />);
    fireEvent.click(panel().getByRole('button', { name: '全部 33 品种' }));
    expect(panel().getByRole<HTMLButtonElement>('button', { name: '切换中…' }).disabled).toBe(true);

    await settle(() => answer.resolve(coverage({ scope: 'core', codes: 9 })));
    expect(shown()).toContain('覆盖品种9');
    view.rerender(<Overview {...base} coverage={coverage({ scope: 'core', codes: 10 })} />);
    expect(shown()).toContain('覆盖品种10');
  });

  it('切换失败时保持原状，按钮还能再点', async () => {
    stubApi(() => apiError(500, '服务端内部错误'));
    render(<Overview {...base} />);
    await settle(() => void fireEvent.click(panel().getByRole('button', { name: '全部 33 品种' })));
    expect(panel().getByRole<HTMLButtonElement>('button', { name: '全部 33 品种' }).disabled).toBe(false);
  });
});
