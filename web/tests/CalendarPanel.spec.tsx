import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CalendarPanel } from '../src/components/CalendarPanel';
import { NOW, calendarEvent as event } from './support';

/** 某条指标所在的整行。 */
const rowOf = (title: string) => screen.getByText(title).closest('.cal-row')!;
const titles = () => [...document.querySelectorAll('.cal-title')].map((el) => el.textContent);

describe('财经日历', () => {
  it('当天第一条在早上八点以前时，日期标题的星期仍按北京时间算', () => {
    render(<CalendarPanel now={NOW} events={[event('新西兰二季度 CPI', '2026-07-20 06:45')]} />);
    expect(screen.getByText('07月20日 · 周一')).toBeTruthy();
  });

  it('跨天时每天只出一个日期标题', () => {
    render(
      <CalendarPanel
        now={NOW}
        events={[
          event('乙', '2026-07-21 09:30'),
          event('甲', '2026-07-20 20:30'),
          event('丙', '2026-07-21 20:30'),
        ]}
      />,
    );
    expect(titles()).toEqual(['甲', '乙', '丙']);
    expect(screen.getAllByText(/周[一二]/).map((el) => el.textContent)).toEqual(['07月20日 · 周一', '07月21日 · 周二']);
  });

  it('时间写坏的事件排在最后，不打乱其他事件的先后', () => {
    render(
      <CalendarPanel
        now={NOW}
        events={[
          event('晚', '2026-07-24 20:30'),
          event('时间待定', '待定'),
          event('早', '2026-07-20 09:30'),
          event('中', '2026-07-22 09:30'),
        ]}
      />,
    );
    expect(titles()).toEqual(['早', '中', '晚', '时间待定']);
  });

  it('缺少时间的事件照样显示，不会让整块日历崩掉', () => {
    render(
      <CalendarPanel
        now={NOW}
        events={[event('没有时间', null as unknown as string), event('正常', '2026-07-23 20:30')]}
      />,
    );
    expect(titles()).toEqual(['正常', '没有时间']);
    expect(document.body.textContent).not.toMatch(/Invalid|NaN|undefined/);
  });

  it('只有日期没有钟点的，不写成 00:00，也不当成已经公布', () => {
    render(<CalendarPanel now={NOW} events={[event('时间未定的数据', '2026-07-23')]} />);
    expect(screen.getByText('07月23日 · 周四')).toBeTruthy();
    expect(rowOf('时间未定的数据').querySelector('.cal-time')!.textContent).toBe('—');
    expect(rowOf('时间未定的数据').className).not.toContain('done');
  });

  it('标出下一个待公布的事件，并把已经过去的变灰', () => {
    render(
      <CalendarPanel
        now={NOW}
        events={[
          event('已公布', '2026-07-23 11:59'),
          event('下一个', '2026-07-23 12:01'),
          event('更晚', '2026-07-23 20:30'),
        ]}
      />,
    );
    expect(rowOf('已公布').className).toContain('done');
    expect(rowOf('下一个').className).toContain('next');
    expect(rowOf('更晚').className).not.toMatch(/done|next/);
  });

  it('修正值优先于前值，缺的数用占位符，利多利空有标签', () => {
    render(
      <CalendarPanel
        now={NOW}
        events={[
          event('美国核心 PCE', '2026-07-23 20:30', {
            previous: '2.7',
            revised: '2.8',
            consensus: '2.6',
            affect_txt: '利空',
          }),
        ]}
      />,
    );
    const cells = [...rowOf('美国核心 PCE').querySelectorAll('.cal-val')].map((el) => el.textContent);
    expect(cells).toEqual(['2.8', '2.6', '—']);
    expect(screen.getAllByText('利空').length).toBeGreaterThan(0);
    expect(rowOf('美国核心 PCE').querySelector('.cal-extra')?.textContent).toContain('前值 2.8');
    expect(rowOf('美国核心 PCE').querySelector('.cal-extra')?.textContent).toContain('预期 2.6');
  });

  it('没有事件时给出空状态；还没推来时说还没到，不说没有', () => {
    const view = render(<CalendarPanel now={NOW} events={null} />);
    expect(screen.getByText('日历还没到，取到后自动显示')).toBeTruthy();
    view.rerender(<CalendarPanel now={NOW} events={[]} />);
    expect(screen.getByText('暂无日历数据')).toBeTruthy();
  });

  it('重要性不只靠颜色深浅：读屏能听到几颗星，空的一颗是空心', () => {
    render(<CalendarPanel now={NOW} events={[event('非农', '2026-07-23 20:30', { star: 3 })]} />);
    const stars = screen.getByRole('img', { name: '重要性 3/5' });
    expect(stars.textContent).toBe('★★★☆☆');
  });
});
