import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it } from 'vitest';
import { Header } from '../src/components/Header';
import type { QuotaState } from '../src/lib/useStream';
import type { ToolQuota } from '../src/types';
import { NOW } from './support';

const noop = () => undefined;
const base: ComponentProps<typeof Header> = {
  conn: 'live',
  quota: null,
  now: NOW,
  scheme: 'cn',
  onScheme: noop,
  theme: 'dark',
  onTheme: noop,
  onOpenCodes: noop,
  showCodes: true,
  wisburgOn: false,
  demo: false,
};

const tool = (name: string, intervalMs: number, remaining = 1200): ToolQuota => ({
  tool: name,
  used: 1500 - remaining,
  limit: 1500,
  remaining,
  spendable: remaining,
  intervalMs,
});

const RESET_IN = 5 * 3_600_000 + 4 * 60_000;
const quota: QuotaState = {
  day: '2026-07-23',
  resetInMs: RESET_IN,
  resetAt: NOW + RESET_IN,
  tools: [tool('get_quote', 64_000)],
};

describe('顶栏', () => {
  it('刷新间隔如实显示：64 秒就写 64s，不四舍五入成 1 分钟', () => {
    render(<Header {...base} quota={quota} />);
    expect(screen.getByLabelText('数据工具额度').textContent).toContain('行情64s剩 1200');
  });

  it('写的是剩多少；只剩备用的就写备用、已停，不和“次数用完了”的横幅打架', () => {
    const tools = [
      { ...tool('get_quote', 1_800_000, 150), spendable: 0 },
      { ...tool('list_flash', 90_000, 0), spendable: 0 },
      { ...tool('list_news', 90_000, 151), spendable: 1 },
    ];
    render(<Header {...base} quota={{ ...quota, tools }} />);
    const shown = [...document.querySelectorAll('.quota-item')].map((el) => el.textContent);
    expect(shown.slice(0, 3)).toEqual(['行情已停备用 150', '快讯已停剩 0', '资讯90s剩 151']);
    expect(screen.getByLabelText('数据工具额度').title).toContain('每类每天 1500 次');
  });

  it('重置倒计时跟着时钟走，不用等下一次额度推送', () => {
    const view = render(<Header {...base} quota={quota} />);
    expect(screen.getByLabelText('数据工具额度').textContent).toContain('5h04m');
    view.rerender(<Header {...base} quota={quota} now={NOW + 65 * 60_000} />);
    expect(screen.getByLabelText('数据工具额度').textContent).toContain('3h59m');
  });

  it('时钟走北京时间，午夜显示 00:00:00', () => {
    const view = render(<Header {...base} />);
    expect(screen.getByText('12:00:00')).toBeTruthy();
    view.rerender(<Header {...base} now={Date.UTC(2026, 6, 22, 16, 0, 0)} />);
    expect(screen.getByText('00:00:00')).toBeTruthy();
  });

  it.each([
    ['live', false, 'LIVE'],
    ['connecting', false, 'CONNECTING'],
    ['down', false, 'RECONNECTING'],
    ['live', true, 'DEMO'],
  ] as const)('连接状态 %s（演示=%s）显示 %s', (conn, demo, label) => {
    render(<Header {...base} conn={conn} demo={demo} />);
    expect(screen.getByRole('status').textContent).toBe(label);
  });

  it('主题和配色按钮的名字会跟着状态变，不再另外标“已按下”，两样说法不会打架', () => {
    const view = render(<Header {...base} />);
    const names = () => ['切换到日间模式', '切换到夜间模式', '红涨绿跌', '绿涨红跌'].filter((name) => screen.queryByRole('button', { name }));
    expect(names()).toEqual(['切换到日间模式', '红涨绿跌']);
    view.rerender(<Header {...base} theme="light" scheme="western" />);
    expect(names()).toEqual(['切换到夜间模式', '绿涨红跌']);
    expect(document.querySelectorAll('[aria-pressed]')).toHaveLength(0);
  });

  it('页面连着但数据源断了：不再亮绿色的 LIVE，读屏听得出是数据源暂停', () => {
    const view = render(<Header {...base} paused />);
    const badge = screen.getByRole('status');
    expect(badge.textContent).toContain('PAUSED');
    expect(badge.textContent).toContain('数据源暂停');
    expect(badge.className).toBe('live wait');

    view.rerender(<Header {...base} paused={false} />);
    expect(badge.textContent).toBe('LIVE');
    expect(badge.className).toBe('live');
  });

  it('页面自己断线时写的是重连，演示模式一直是 DEMO', () => {
    const view = render(<Header {...base} conn="down" paused />);
    expect(screen.getByRole('status').textContent).toBe('RECONNECTING');
    view.rerender(<Header {...base} demo paused />);
    expect(screen.getByRole('status').textContent).toBe('DEMO');
  });
});
