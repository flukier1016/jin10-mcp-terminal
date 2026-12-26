import { memo, useEffect } from 'react';
import type { Coverage, UniverseMeta } from '../lib/api';
import type { Decimals } from '../lib/decimals';
import type { QuoteTick } from '../lib/useStream';
import { ago, fmtPct, fmtPrice, sign, toNumber } from '../lib/format';
import { staleAfter } from '../lib/freshness';

interface Props {
  codes: string[];
  /** 品种代码到名称，报价没到之前用。 */
  names?: Map<string, string>;
  quotes: Map<string, QuoteTick>;
  /** 每个品种写几位小数；不传就按价格量级定。 */
  decimals?: Decimals;
  /** 品种清单和刷新节奏，用来定多久没更新算旧。 */
  meta?: UniverseMeta | null;
  coverage?: Coverage;
  active: string;
  now: number;
  onPick: (code: string) => void;
  onRemove: (code: string) => void;
}

function WatchlistInner(props: Props) {
  const { codes, names, quotes, decimals, meta = null, coverage, active, now, onPick, onRemove } = props;
  // 只看自选里的，写最旧的那个：拿全部品种里最新的一笔来写，别的停了一小时也看不出来
  const times = codes.flatMap((code) => quotes.get(code)?.at ?? []);
  // 手机上自选是横着排的。从总览点进来的品种加在末尾，不滚过去就在屏幕外
  useEffect(() => {
    document.querySelector('.wl-row.on')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  /** 移除后按钮就没了，焦点交给旁边那一行的同一个按钮，键盘才能接着往下删。 */
  const remove = (code: string, button: HTMLElement) => {
    const row = button.closest('.wl-row');
    const beside = row?.nextElementSibling ?? row?.previousElementSibling;
    const body = button.closest('.panel-body');
    onRemove(code);
    // 删掉最后一行时旁边没有按钮，焦点留在列表上，不要掉回页面开头
    if (beside) beside.querySelector<HTMLElement>('.wl-del')?.focus();
    else (body as HTMLElement | null)?.focus();
  };

  return (
    <section className="panel watchlist-panel" style={{ flex: '0 1 auto' }}>
      <div className="panel-head">
        <span className="panel-title">自选行情</span>
        <span className="panel-sub">
          {times.length ? `最旧 ${ago(Math.min(...times), now)}` : codes.length > 0 && '等待数据'}
        </span>
      </div>
      <div className="panel-body" tabIndex={-1}>
        {codes.length === 0 && <div className="empty">暂无自选，点顶栏的“添加品种”</div>}
        {codes.map((code) => {
          const tick = quotes.get(code);
          const q = tick?.quote;
          const name = q?.name || names?.get(code) || code;
          const s = sign(q?.ups_percent);
          const late = tick && now - tick.at > staleAfter(code, meta, coverage) ? ago(tick.at, now) : '';
          const price = fmtPrice(q?.close, decimals?.get(code));
          const spoken = !q
            ? '等待数据'
            : `${price} ${toNumber(q.ups_percent) === null ? '涨跌未知' : fmtPct(q.ups_percent)}`;
          return (
            <div key={code} className={`wl-row${code === active ? ' on' : ''}`}>
              <button
                type="button"
                className="wl-main"
                onClick={() => onPick(code)}
                aria-current={code === active ? 'true' : undefined}
                aria-label={`${name} ${spoken}${late && `，${late}更新，数据较旧`}`}
              >
                <span>
                  <span className="wl-name">{name}</span>
                  <span className="wl-code">
                    {code}
                    {late && <em className="wl-age">{late}</em>}
                  </span>
                </span>
                <span>
                  <span className={`wl-price ${s}`}>
                    {q ? price : <span className="skel" style={{ display: 'block', width: 54 }} />}
                  </span>
                  <span className={`wl-chg ${s}`}>{q ? fmtPct(q.ups_percent) : ''}</span>
                </span>
              </button>
              <button
                type="button"
                className="wl-del"
                title="移除"
                aria-label={`从自选移除 ${name}`}
                onClick={(e) => remove(code, e.currentTarget)}
              >
                ×
              </button>
              {/* 动画只在节点新建时播放，所以拿 seq 当 key 每次换一个新的；不能换整行，否则键盘焦点会丢 */}
              {tick && tick.dir !== 'flat' && (
                <i key={tick.seq} className={`wl-flash tick-${tick.dir}`} aria-hidden="true" />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export const Watchlist = memo(WatchlistInner);
