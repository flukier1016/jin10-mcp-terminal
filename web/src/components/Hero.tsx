import { memo } from 'react';
import type { QuoteTick } from '../lib/useStream';
import { ago, bjDate, bjHM, fmtDelta, fmtPct, fmtPrice, fmtVolume, parseTime, sign } from '../lib/format';

interface Props {
  code: string;
  /** 报价没到之前用的名称。 */
  name?: string;
  tick?: QuoteTick;
  now: number;
  /** 和下面的图表共用的小数位；不传就按价格量级定。 */
  digits?: number;
}

/** 报价自己的时间比核对的时刻早这么多，就是没有在交易。 */
const CLOSED_MS = 30 * 60_000;

function HeroInner({ code, name, tick, now, digits }: Props) {
  const q = tick?.quote;
  const s = sign(q?.ups_percent);
  // 休市时服务端照样隔一会儿核对一次，at 总是刚刚；写它会让人以为周六凌晨的价格是现在的
  const quotedAt = parseTime(q?.time);
  const closed = tick !== undefined && tick.at - quotedAt >= CLOSED_MS;

  return (
    <div className="hero">
      <div className="hero-id">
        <b>{q?.name || name || code}</b>
        <span>{code}</span>
      </div>

      <div
        key={tick?.seq}
        className={`hero-price ${s}${tick && tick.dir !== 'flat' ? ` tick-${tick.dir}` : ''}`}
        style={{ borderRadius: 8, padding: '0 4px', margin: '0 -4px' }}
      >
        {fmtPrice(q?.close, digits)}
      </div>

      <div className={`hero-chg ${s}`}>
        <span>{q ? fmtDelta(q.ups_price, q.close, digits) : '—'}</span>
        <span>{fmtPct(q?.ups_percent)}</span>
      </div>

      <div className="hero-stats">
        <div className="stat">
          <label>今开</label>
          <b>{fmtPrice(q?.open, digits)}</b>
        </div>
        <div className="stat">
          <label>最高</label>
          <b className="up">{fmtPrice(q?.high, digits)}</b>
        </div>
        <div className="stat">
          <label>最低</label>
          <b className="down">{fmtPrice(q?.low, digits)}</b>
        </div>
        <div className="stat">
          <label>成交量</label>
          <b>{fmtVolume(q?.volume)}</b>
        </div>
        <div className="stat">
          <label>{closed ? '最后报价' : '更新'}</label>
          <b style={{ color: 'var(--fg-dim)' }}>
            {closed ? `${bjDate(quotedAt)} ${bjHM(quotedAt)}` : tick ? ago(tick.at, now) : '—'}
          </b>
        </div>
      </div>
    </div>
  );
}

export const Hero = memo(HeroInner);
