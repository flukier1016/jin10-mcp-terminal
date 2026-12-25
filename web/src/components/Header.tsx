import { memo } from 'react';
import type { ConnState } from '../types';
import type { QuotaState } from '../lib/useStream';
import { bjTime, countdown, fmtInterval } from '../lib/format';
import { TOOL_LABEL } from '../lib/notice';
import { ExportMenu } from './ExportMenu';

/** 左上角的连接标记：文字、颜色、鼠标停上去的说明。 */
const STATUS = {
  demo: ['DEMO', ' demo', '本地演示数据，不连接真实数据源'],
  live: ['LIVE', '', '实时数据连接状态'],
  paused: ['PAUSED', ' wait', '数据源暂停，恢复后自动继续'],
  connecting: ['CONNECTING', ' wait', '实时数据连接状态'],
  down: ['RECONNECTING', ' off', '实时数据连接状态'],
} as const;

interface Props {
  conn: ConnState;
  /** 页面连着服务端，但服务端取不到数据，这时不能还亮着绿色的 LIVE。 */
  paused?: boolean;
  quota: QuotaState | null;
  now: number;
  scheme: 'cn' | 'western';
  onScheme: () => void;
  theme: 'dark' | 'light';
  onTheme: () => void;
  onOpenCodes: () => void;
  /** 只有终端页需要"添加品种"。 */
  showCodes: boolean;
  wisburgOn: boolean;
  demo: boolean;
}

/** 顶栏：连接状态 + 额度水位 + 北京时间。额度直接摆出来，刷新节奏才是可信的。 */
function HeaderInner({
  conn,
  paused,
  quota,
  now,
  scheme,
  onScheme,
  theme,
  onTheme,
  onOpenCodes,
  showCodes,
  wisburgOn,
  demo,
}: Props) {
  const polled = (quota?.tools ?? []).filter((t) => TOOL_LABEL[t.tool]);
  const status = demo ? 'demo' : paused && conn === 'live' ? 'paused' : conn;
  const [label, tone, hint] = STATUS[status];

  return (
    <header className="header">
      <div className="brand">
        <div className="brand-mark">金</div>
        <div className="brand-text">
          <b>金十实时终端</b>
          <span>JIN10 · MCP TERMINAL</span>
        </div>
      </div>

      <div className={`live${tone}`} role="status" aria-live="polite" title={hint}>
        <i className="dot" aria-hidden="true" />
        {label}
        {status === 'paused' && <span className="sr-only">数据源暂停</span>}
      </div>

      {polled.length > 0 && (
        <div
          className="quota"
          role="group"
          title={
            demo
              ? '演示模式额度仅用于验证界面'
              : `今天还剩多少次。每类每天 ${polled[0]!.limit} 次，留一部分备用，北京时间零点重置`
          }
          aria-label="数据工具额度"
        >
          {polled.map((t) => {
            const pct = Math.max(0, Math.min(100, (t.remaining / t.limit) * 100));
            // 剩下的全是备用的，服务端就不再取了；还写“剩 150”，会和下面“次数用完了”对不上
            const stopped = t.spendable <= 0;
            return (
              <div className="quota-item" key={t.tool}>
                <label>
                  <span>{TOOL_LABEL[t.tool]}</span>
                  <span>{stopped ? '已停' : fmtInterval(t.intervalMs)}</span>
                </label>
                <div className="quota-bar">
                  <div className={`quota-fill${pct < 20 ? ' warn' : ''}`} style={{ width: `${pct}%` }} />
                </div>
                <label>
                  <span>
                    {stopped && t.remaining > 0 ? '备用' : '剩'} {t.remaining}
                  </span>
                </label>
              </div>
            );
          })}
          {quota && (
            <div className="quota-item" style={{ minWidth: 52 }}>
              <label>
                <span>重置</span>
              </label>
              <b className="num" style={{ fontSize: 11, color: 'var(--fg-dim)' }}>
                {countdown(quota.resetAt - now)}
              </b>
            </div>
          )}
        </div>
      )}

      <div className="header-end">
        <div className="header-actions" role="group" aria-label="终端操作">
          {showCodes && (
            <button type="button" className="chip" onClick={onOpenCodes}>
              ＋ 添加品种
            </button>
          )}
          <ExportMenu wisburgOn={wisburgOn} scheme={scheme} />
          <button
            type="button"
            className={`chip${scheme === 'cn' ? ' on' : ''}`}
            onClick={onScheme}
            title="切换涨跌配色"
          >
            {scheme === 'cn' ? '红涨绿跌' : '绿涨红跌'}
          </button>
          <button
            type="button"
            className="chip theme-btn"
            onClick={onTheme}
            title={theme === 'dark' ? '切换到日间模式' : '切换到夜间模式'}
            aria-label={theme === 'dark' ? '切换到日间模式' : '切换到夜间模式'}
          >
            {theme === 'dark' ? '☾ 夜间' : '☀ 日间'}
          </button>
        </div>

        <div className="clock">
          <b>{bjTime(now)}</b>
          <span>北京时间 UTC+8</span>
        </div>
      </div>
    </header>
  );
}

export const Header = memo(HeaderInner);
