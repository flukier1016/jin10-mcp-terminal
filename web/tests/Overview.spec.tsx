import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Overview } from '../src/components/Overview';
import type { QuoteTick } from '../src/lib/useStream';
import { LOOKS, contrast } from './contrast';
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

  describe('早就停更的旧价', () => {
    /** 每个品种给涨跌幅和几分钟前更新。 */
    const aged = (all: Record<string, [pct: string, minutes: number]>): Map<string, QuoteTick> =>
      new Map(
        Object.entries(all).map(([code, [ups_percent, minutes]]) => [
          code,
          tick(quote(code, '100', { name: '', ups_percent }), { at: NOW - minutes * 60_000 }),
        ]),
      );
    const legend = () => document.querySelector('.breadth-legend')!.textContent;

    it('不进涨跌家数、多头占比、榜单和分组平均，旁边写明有几个没算；格子照样显示', () => {
      const mixed = aged({ XAUUSD: ['0.4', 1], USOIL: ['-8', 120], DJI: ['-1.2', 1], N225: ['5', 120] });
      render(<Overview {...base} quotes={mixed} />);
      expect(legend()).toBe('▲ 1 涨— 0 平▼ 1 跌多头占比 50%');
      expect(movers()).toEqual({ top: '领涨黄金+0.40%', bottom: '领跌道指-1.20%' });
      expect(rows()).toEqual([
        ['全球大宗', '+0.40%'],
        ['美国', '-1.20%'],
        ['日本', '—'],
      ]);
      expect(screen.getByText('4/4 已覆盖')).toBeTruthy();
      expect(screen.getByText('2 个超时未计入')).toBeTruthy();
      expect(screen.getByTitle(/USOIL/).textContent).toContain('▼-8.00%');
    });

    it('全都超时就说都超时了，不摆出 0 涨 0 跌和 0% 这种假数字', () => {
      render(<Overview {...base} quotes={aged({ XAUUSD: ['0.4', 120], USOIL: ['-8', 120], DJI: ['-1.2', 120] })} />);
      expect(legend()).toBe('多头占比 —');
      expect(movers()).toEqual({ top: '领涨报价都已超时', bottom: '领跌报价都已超时' });
      expect(rows().map(([, avg]) => avg)).toEqual(['—', '—', '—']);
      expect(document.querySelector('.agg-list')!.textContent).not.toMatch(/\d/);
      expect(screen.getByText('3 个超时未计入')).toBeTruthy();
    });

    it('没有新推送，光是时间走过了门槛也会剔掉；一更新就算回来', () => {
      const view = render(<Overview {...base} quotes={aged({ XAUUSD: ['0.4', 14], DJI: ['-1.2', 14] })} />);
      expect(legend()).toContain('多头占比 50%');
      expect(screen.queryByText(/超时未计入/)).toBeNull();
      const quotes = aged({ XAUUSD: ['0.4', 14], DJI: ['-1.2', 14] });
      view.rerender(<Overview {...base} quotes={quotes} now={NOW + 2 * 60_000} />);
      expect(legend()).toBe('▲ 0 涨— 0 平▼ 1 跌多头占比 0%');
      expect(screen.getByText('1 个超时未计入')).toBeTruthy();

      view.rerender(<Overview {...base} quotes={aged({ XAUUSD: ['0.6', -2], DJI: ['-1.2', 14] })} now={NOW + 2 * 60_000} />);
      expect(legend()).toContain('多头占比 50%');
      expect(screen.queryByText(/超时未计入/)).toBeNull();
    });
  });

  it('点热力格选中品种，太久没更新的格子有标记', () => {
    const onPick = vi.fn();
    const old = new Map([['DJI', tick(quote('DJI', '45112', { ups_percent: '1' }), { at: NOW - 47 * 60_000 })]]);
    render(<Overview {...base} quotes={old} onPick={onPick} />);
    const cell = screen.getByTitle(/DJI/);
    expect(cell.className).toContain('stale');
    expect(cell.textContent).toContain('47分钟前');
    fireEvent.click(cell);
    expect(onPick).toHaveBeenCalledWith('DJI');
  });
});

describe('热力格', () => {
  it.each(LOOKS)('从最弱到最强的每一档，字和边都看得清（$theme / $scheme）', (look) => {
    // 每档颜色各取一个；涨跌相反的两个放在一起，两种颜色都量到
    const html = ['0', '0.1', '0.5', '1', '2', '4']
      .map((v) => renderToStaticMarkup(<Overview {...base} quotes={quotes({ XAUUSD: v, USOIL: `-${v}` })} />))
      .join('');
    const cells = [
      ...html.matchAll(/class="heat-cell" style="background:([^;]+);border-color:([^"]+)".*?class="heat-pct num (\w+)"/g),
    ];
    expect(new Set(cells.map((m) => m[1])).size).toBe(11);
    for (const [, background, border, change] of cells) {
      expect(contrast(look, border!, 'var(--panel)')).toBeGreaterThanOrEqual(3);
      expect(contrast(look, `.heat-pct.${change} color`, 'var(--panel)', background!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(look, '.heat-name color', 'var(--panel)', background!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(look, '.heat-age color', 'var(--panel)', background!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  const at = (code: string, close: string, ups_percent: string, age: number) =>
    new Map([[code, tick(quote(code, close, { name: '', ups_percent }), { at: NOW - age })]]);
  const cell = (label: string) => screen.getByRole('button', { name: new RegExp(`^${label}，`) });

  it('多久算旧看它该多久刷新一次：核心十来分钟一遍，长尾半小时一遍', () => {
    const at = NOW - 30 * 60_000;
    const both = new Map(['XAUUSD', 'DJI'].map((code) => [code, tick(quote(code, '100', { name: '' }), { at })]));
    const view = render(<Overview {...base} quotes={both} coverage={coverage({ coreCycleMs: 600_000, cycleMs: 1_860_000 })} />);
    const stale = () => [...document.querySelectorAll('.heat-cell.stale .heat-name')].map((el) => el.textContent);
    expect(stale()).toEqual(['黄金']);
    // 有人在看图表，整体慢了一倍，核心半小时没动也不算晚
    view.rerender(<Overview {...base} quotes={both} coverage={coverage({ coreCycleMs: 1_210_000, cycleMs: 3_630_000 })} />);
    expect(stale()).toEqual([]);
  });

  it.each([
    ['涨', '3.42', 3 * 60_000, '黄金，4,026.47，涨 3.42%，3分钟前更新'],
    ['跌', '-1.72', 3 * 60_000, '黄金，4,026.47，跌 1.72%，3分钟前更新'],
    ['平', '0.00', 3 * 60_000, '黄金，4,026.47，平盘，3分钟前更新'],
    ['旧', '0.52', 47 * 60_000, '黄金，4,026.47，涨 0.52%，47分钟前更新，数据较旧'],
    ['涨跌未知', '', 3 * 60_000, '黄金，4,026.47，涨跌未知，3分钟前更新'],
  ])('读屏能一句话听到名称、价格、涨跌和更新时间（%s）', (_name, change, age, spoken) => {
    render(<Overview {...base} quotes={at('XAUUSD', '4026.47', change, age)} />);
    expect(cell('黄金').getAttribute('aria-label')).toBe(spoken);
  });

  it('不到一分钟的不报秒数，念的内容不会每秒变一次', () => {
    const quotes = at('XAUUSD', '4026.47', '0.52', 5_000);
    const view = render(<Overview {...base} quotes={quotes} />);
    const before = cell('黄金').getAttribute('aria-label');
    view.rerender(<Overview {...base} quotes={quotes} now={NOW + 1_000} />);
    expect(cell('黄金').getAttribute('aria-label')).toBe(before);
    expect(before).toContain('1分钟内更新');
  });

  it('涨跌除了颜色还有箭头和正负号', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4', USOIL: '0', DJI: '-1.2' })} />);
    expect(cell('黄金').textContent).toContain('▲+0.40%');
    expect(cell('道指').textContent).toContain('▼-1.20%');
    expect(cell('原油').textContent).toContain('0.00%');
    expect(cell('原油').textContent).not.toMatch(/[▲▼]/);
  });

  it('还没有报价的格子写明在等数据', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4' })} />);
    expect(cell('日经').getAttribute('aria-label')).toBe('日经，等待数据');
    expect(cell('日经').textContent).toBe('日经—等待数据');
    expect(cell('日经').className).toContain('pending');
  });

  it('今开缺失、涨跌未知的品种显示占位符，不进涨跌家数和平均，但算已覆盖', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '1.00', USOIL: '', DJI: '' })} />);
    expect(cell('原油').querySelector('.heat-pct')!.textContent).toBe('—');
    expect(cell('原油').querySelector('.heat-pct')!.className).toContain('flat');
    expect(cell('原油').className).not.toContain('pending');
    expect(document.querySelector('.breadth-legend')!.textContent).toBe('▲ 1 涨— 0 平▼ 0 跌多头占比 100%');
    expect(rows().slice(0, 2)).toEqual([
      ['全球大宗', '+1.00%'],
      ['美国', '—'],
    ]);
    expect(screen.getByText('3/4 已覆盖')).toBeTruthy();
  });

  it('涨跌全都未知时不说“无上涨品种”', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '', DJI: '' })} />);
    expect(movers()).toEqual({ top: '领涨等待行情数据', bottom: '领跌等待行情数据' });
  });

  it('键盘能依次走到每一格，回车打开', async () => {
    const onPick = vi.fn();
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4' })} onPick={onPick} />);
    const cells = [...document.querySelectorAll<HTMLElement>('.heat-cell')];
    cells[0]!.focus();
    for (const next of cells.slice(1)) {
      await userEvent.tab();
      expect(document.activeElement).toBe(next);
    }
    await userEvent.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('方向键在格子之间走：左右按顺序，上下按画出来的位置，两头停住', () => {
    render(<Overview {...base} quotes={quotes({ XAUUSD: '0.4', DJI: '0.2', N225: '0.1' })} />);
    // 全球大宗两格在左上，美国在它右边，日本在左下
    const at: Record<string, [number, number]> = { 黄金: [0, 0], 原油: [100, 0], 道指: [300, 0], 日经: [0, 200] };
    const name = (el: Element | null) => el!.querySelector('.heat-name')!.textContent!;
    for (const cell of document.querySelectorAll<HTMLElement>('.heat-cell')) {
      const [left, top] = at[name(cell)]!;
      cell.getBoundingClientRect = () => ({ left, top, right: left + 90 }) as DOMRect;
    }
    const press = (key: string, extra = {}) => {
      const goesOn = fireEvent.keyDown(document.activeElement!, { key, ...extra });
      return [name(document.activeElement), goesOn ? '页面照常处理' : '不滚页面'];
    };
    document.querySelector<HTMLElement>('.heat-cell')!.focus();
    expect(press('ArrowLeft')).toEqual(['黄金', '不滚页面']);
    expect(press('ArrowRight')).toEqual(['原油', '不滚页面']);
    expect(press('ArrowRight')).toEqual(['道指', '不滚页面']);
    expect(press('ArrowDown')).toEqual(['日经', '不滚页面']);
    expect(press('ArrowRight')).toEqual(['日经', '不滚页面']);
    expect(press('ArrowUp')).toEqual(['黄金', '不滚页面']);
    // Alt+→ 是浏览器的前进，不能拦
    expect(press('ArrowRight', { altKey: true })).toEqual(['黄金', '页面照常处理']);
  });

  it('分组开关标明现在选的是哪个', () => {
    render(<Overview {...base} />);
    const pressed = () =>
      within(screen.getByRole('group', { name: '汇总方式' }))
        .getAllByRole('button')
        .map((b) => [b.textContent, b.getAttribute('aria-pressed')]);
    expect(pressed()).toEqual([['地区', 'true'], ['品种', 'false']]);
    fireEvent.click(screen.getByRole('button', { name: '品种' }));
    expect(pressed()).toEqual([['地区', 'false'], ['品种', 'true']]);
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

  it('切换失败时保持原状并说明原因，按钮还能再点；再点成功就撤掉提示', async () => {
    let attempt = 0;
    stubApi(() => (attempt++ === 0 ? apiError(500, '服务端内部错误') : coverage({ scope: 'core', codes: 9 })));
    render(<Overview {...base} />);
    const flip = () => settle(() => void fireEvent.click(panel().getByRole('button', { name: '全部 33 品种' })));
    await flip();
    expect(panel().getByRole<HTMLButtonElement>('button', { name: '全部 33 品种' }).disabled).toBe(false);
    expect(screen.getByRole('alert').textContent).toBe('没有切换成功：服务端内部错误');
    await flip();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(shown()).toContain('覆盖品种9');
  });

  it('按钮提示里的刷新节奏用实际的数；有人在看图表时说明会慢一些', () => {
    const view = render(<Overview {...base} coverage={coverage({ scope: 'core', coreCycleMs: 640_000 })} />);
    const hint = () => panel().getByRole('button').title;
    expect(hint()).toBe('只轮询核心 9 个品种，约 11min 刷新一遍');
    view.rerender(<Overview {...base} coverage={coverage({ coreCycleMs: 276_000, cycleMs: 1_860_000, charts: 2 })} />);
    expect(hint()).toBe('覆盖全部 33 个品种，核心约 4.6min 一遍，长尾约 31min 一遍；现在有 2 个品种正被看图表，会慢一些');
  });
});
