import { useEffect, useMemo, useRef } from 'react';
import type { CalendarEvent } from '../types';
import { bjDate, bjHM, bjWeekday, dash, parseTime } from '../lib/format';

interface Props {
  events: CalendarEvent[];
  now: number;
}

export function CalendarPanel({ events, now }: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);

  const rows = useMemo(
    () =>
      events
        .map((event) => ({ event, at: parseTime(event.pub_time) }))
        // 时间认不出来的排最后。NaN 不能进比较函数，否则整张表的顺序都会乱
        .sort((a, b) => (a.at || Infinity) - (b.at || Infinity) || 0),
    [events],
  );
  const nextIdx = rows.findIndex((row) => row.at > now);

  // 本周数据从周一开始，但用户真正关心的是"下一个待公布"，首次渲染时滚过去
  useEffect(() => {
    if (scrolled.current || !nextRef.current || !bodyRef.current) return;
    scrolled.current = true;
    const top = nextRef.current.offsetTop - bodyRef.current.offsetTop - 60;
    bodyRef.current.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }, [nextIdx]);

  let lastDay = '';

  return (
    <>
      <div className="panel-body" ref={bodyRef}>
        <div className="cal-row head">
          <span>时间</span>
          <span>重要性</span>
          <span>指标</span>
          <span style={{ textAlign: 'right' }}>前值</span>
          <span style={{ textAlign: 'right' }}>预期</span>
          <span style={{ textAlign: 'right' }}>公布</span>
        </div>

        {!rows.length && <div className="empty">暂无日历数据</div>}

        {rows.map(({ event: e, at }, i) => {
          const day = Number.isNaN(at) ? '时间待定' : `${bjDate(at).replace('/', '月')}日 · ${bjWeekday(at)}`;
          const showDay = day !== lastDay;
          lastDay = day;
          // 只有日期没有钟点的，既不能写成 00:00 公布，也不能一过零点就当成已经公布
          const timed = !!e.pub_time?.includes(':');
          const past = timed && at <= now;
          const bull = e.affect_txt === '利多';
          const bear = e.affect_txt === '利空';

          return (
            <div key={`${e.pub_time}-${e.title}-${i}`}>
              {showDay && (
                <div
                  style={{
                    padding: '7px 13px 4px',
                    fontSize: 10.5,
                    letterSpacing: '0.08em',
                    color: 'var(--fg-mute)',
                    fontFamily: 'var(--mono)',
                    background: 'rgba(0,0,0,0.22)',
                  }}
                >
                  {day}
                </div>
              )}
              <div
                ref={i === nextIdx ? nextRef : undefined}
                className={`cal-row${past ? ' done' : ''}${i === nextIdx ? ' next' : ''}`}
              >
                <span className="cal-time">{timed ? bjHM(at) : '—'}</span>
                <span className="stars" title={`重要性 ${e.star}/5`}>
                  {'★'.repeat(Math.max(0, Math.min(5, e.star)))}
                  <span style={{ color: 'var(--fg-mute)', opacity: 0.4 }}>
                    {'★'.repeat(Math.max(0, 5 - e.star))}
                  </span>
                </span>
                <span className="cal-title" title={e.title}>
                  {e.title}
                  {bull && <i className="tag bull">利多</i>}
                  {bear && <i className="tag bear">利空</i>}
                </span>
                <span className="cal-val">{dash(e.revised ?? e.previous)}</span>
                <span className="cal-val">{dash(e.consensus)}</span>
                <span className="cal-val actual">{dash(e.actual)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
