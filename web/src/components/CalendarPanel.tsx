import { useEffect, useMemo, useRef } from 'react';
import type { CalendarEvent } from '../types';
import { bjDate, bjHM, bjWeekday, dash, parseTime } from '../lib/format';

interface Props {
  /** null 是还没推来。 */
  events: CalendarEvent[] | null;
  now: number;
}

export function CalendarPanel({ events, now }: Props) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLDivElement>(null);
  const scrolled = useRef(false);

  const rows = useMemo(
    () =>
      (events ?? [])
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
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    bodyRef.current.scrollTo({ top: Math.max(0, top), behavior: calm ? 'auto' : 'smooth' });
  }, [nextIdx]);

  let lastDay = '';

  return (
    <>
      <div className="panel-body" ref={bodyRef} tabIndex={0} role="region" aria-label="财经日历">
        <div className="cal-row head">
          <span>时间</span>
          <span>重要性</span>
          <span>指标</span>
          <span style={{ textAlign: 'right' }}>前值</span>
          <span style={{ textAlign: 'right' }}>预期</span>
          <span style={{ textAlign: 'right' }}>公布</span>
        </div>

        {!rows.length && <div className="empty">{events ? '暂无日历数据' : '日历还没到，取到后自动显示'}</div>}

        {rows.map(({ event: e, at }, i) => {
          const day = Number.isNaN(at) ? '时间待定' : `${bjDate(at).replace('/', '月')}日 · ${bjWeekday(at)}`;
          const showDay = day !== lastDay;
          lastDay = day;
          // 只有日期没有钟点的，既不能写成 00:00 公布，也不能一过零点就当成已经公布
          const timed = !!e.pub_time?.includes(':');
          const past = timed && at <= now;
          const stars = Math.max(0, Math.min(5, e.star));
          const bull = e.affect_txt === '利多';
          const bear = e.affect_txt === '利空';

          return (
            <div key={`${e.pub_time}-${e.title}-${i}`}>
              {showDay && <div className="cal-day">{day}</div>}
              <div
                ref={i === nextIdx ? nextRef : undefined}
                className={`cal-row${past ? ' done' : ''}${i === nextIdx ? ' next' : ''}`}
              >
                <span className="cal-time">{timed ? bjHM(at) : '—'}</span>
                <span className="stars" role="img" aria-label={`重要性 ${stars}/5`} title={`重要性 ${stars}/5`}>
                  {'★'.repeat(stars)}
                  <i>{'☆'.repeat(5 - stars)}</i>
                </span>
                <span className="cal-title" title={e.title}>
                  {e.title}
                  {bull && <i className="tag bull">利多</i>}
                  {bear && <i className="tag bear">利空</i>}
                </span>
                <span className="cal-val">{dash(e.revised ?? e.previous)}</span>
                <span className="cal-val">{dash(e.consensus)}</span>
                <span className="cal-val actual">{dash(e.actual)}</span>
                {/* 窄屏把前值、预期和利多利空藏进这一行下面，不然只剩一个公布值 */}
                <span className="cal-extra">
                  前值 {dash(e.revised ?? e.previous)} · 预期 {dash(e.consensus)}
                  {bull ? ' · 利多' : ''}
                  {bear ? ' · 利空' : ''}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
