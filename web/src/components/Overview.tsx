import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import type { Decimals } from '../lib/decimals';
import type { QuoteTick } from '../lib/useStream';
import { ApiError, setScope, type Coverage, type UniverseMeta } from '../lib/api';
import { ago, fmtInterval, fmtPct, fmtPrice, sign, toNumber } from '../lib/format';
import { staleAfter } from '../lib/freshness';
import { stepRow } from '../lib/grid';

interface Props {
  meta: UniverseMeta | null;
  /** 实时推送里的覆盖度；旧版服务端没有，那就用 meta 里的。 */
  coverage?: Coverage;
  quotes: Map<string, QuoteTick>;
  /** 每个品种写几位小数；不传就按价格量级定。 */
  decimals?: Decimals;
  now: number;
  onPick: (code: string) => void;
}

type GroupBy = 'region' | 'asset';

interface Cell {
  code: string;
  label: string;
  region: string;
  asset: string;
  /** 还没有报价，或者今开缺失、涨跌算不出来时为 null。 */
  pct: number | null;
  /** 已经按小数位写好。 */
  price: string;
  /** 0 表示还没有报价。 */
  at: number;
  /** 该更新却一直没更新。 */
  stale: boolean;
}

interface Group {
  key: string;
  label: string;
  cells: Cell[];
  /** 一个能算的品种都没有时为 null，和真的平盘（0）分开。 */
  avg: number | null;
  up: number;
  down: number;
  covered: number;
}

/** 平盘和待更新的格子。颜色取自主题变量，写死的半透明白在日间模式下看不见。 */
const NEUTRAL = {
  bg: 'color-mix(in srgb, var(--fg-mute) 8%, transparent)',
  border: 'color-mix(in srgb, var(--fg-mute) 76%, transparent)',
  cls: 'flat',
};

/** 涨跌幅 → 色阶。用 |pct| 分五档，比线性插值更容易一眼分出强弱。 */
function heat(pct: number | null): { bg: string; border: string; cls: string } {
  if (!pct) return NEUTRAL;
  const a = Math.abs(pct);
  const step = a >= 3 ? 1 : a >= 1.5 ? 0.78 : a >= 0.7 ? 0.56 : a >= 0.25 ? 0.36 : 0.18;
  const dir = pct > 0 ? 'up' : 'down';
  return {
    bg: `color-mix(in srgb, var(--${dir}) ${Math.round(step * 26)}%, transparent)`,
    // 边从 72% 起，最弱的一档对面板也有 3:1；强弱主要看底色
    border: `color-mix(in srgb, var(--${dir}) ${Math.round(66 + step * 34)}%, transparent)`,
    cls: dir,
  };
}

/** 一格热力：名称、涨跌幅、价格、更新时间各占一行，窄格子里也不会互相压住。 */
function HeatCell({ cell, now, onPick }: { cell: Cell; now: number; onPick: (code: string) => void }) {
  const { label, code, pct, at, stale } = cell;
  const h = heat(pct);
  const change = pct === null ? '涨跌未知' : pct === 0 ? '平盘' : `${pct > 0 ? '涨' : '跌'} ${Math.abs(pct).toFixed(2)}%`;
  // 读屏念的一整句。不到一分钟的不报秒数，否则每秒都在变，念不完
  const spoken = at
    ? [label, cell.price, change, `${now - at < 60_000 ? '1分钟内' : ago(at, now)}更新`, stale && '数据较旧']
    : [label, '等待数据'];

  return (
    <button
      type="button"
      className={`heat-cell${!at ? ' pending' : stale ? ' stale' : ''}`}
      style={{ background: h.bg, borderColor: h.border }}
      onClick={() => onPick(code)}
      title={`${label} (${code})`}
      aria-label={spoken.filter(Boolean).join('，')}
    >
      <span className="heat-name">{label}</span>
      <span className={`heat-pct num ${h.cls}`}>
        {h.cls !== 'flat' && <i>{h.cls === 'up' ? '▲' : '▼'}</i>}
        {fmtPct(pct)}
      </span>
      {at > 0 && <span className="heat-price num">{cell.price}</span>}
      <span className="heat-age num">{at ? ago(at, now) : '等待数据'}</span>
    </button>
  );
}

/** 方向键在热力格之间走：左右按顺序，上下按画出来的位置。Tab 照样一格一格走。 */
function walkHeat(e: KeyboardEvent<HTMLElement>) {
  const cells = [...e.currentTarget.querySelectorAll<HTMLElement>('.heat-cell')];
  const at = cells.indexOf(document.activeElement as HTMLElement);
  const row = (dir: 1 | -1) => stepRow(cells.map((c) => c.getBoundingClientRect()), at, dir);
  const to: Record<string, () => number> = {
    ArrowLeft: () => Math.max(0, at - 1),
    ArrowRight: () => at + 1,
    ArrowUp: () => row(-1),
    ArrowDown: () => row(1),
  };
  const next = to[e.key];
  // 带修饰键的是浏览器的快捷键，例如 Alt+← 是后退
  if (at < 0 || !next || e.altKey || e.ctrlKey || e.metaKey) return;
  // 不拦下来的话，页面会跟着滚
  e.preventDefault();
  cells[next()]?.focus();
}

/** 覆盖范围按钮的提示：刷新多快照实际的数说，不写死。 */
function scopeHint(cov: Coverage): string {
  const core = fmtInterval(cov.coreCycleMs);
  const pace =
    cov.scope === 'core'
      ? `只轮询核心 ${cov.coreCodes} 个品种，约 ${core} 刷新一遍`
      : `覆盖全部 ${cov.codes} 个品种，核心约 ${core} 一遍，长尾约 ${fmtInterval(cov.cycleMs)} 一遍`;
  return cov.charts ? `${pace}；现在有 ${cov.charts} 个品种正被看图表，会慢一些` : pace;
}

/** 中心发散条：正负从中线向两侧生长。 */
function DivergingBar({ value, max }: { value: number | null; max: number }) {
  const w = value !== null && max > 0 ? Math.min(50, (Math.abs(value) / max) * 50) : 0;
  const up = value !== null && value >= 0;
  return (
    <div className="dbar" aria-hidden="true">
      <div className="dbar-axis" />
      {value !== null && (
        <div
          className={`dbar-fill ${up ? 'up' : 'down'}`}
          style={up ? { left: '50%', width: `${w}%` } : { right: '50%', width: `${w}%` }}
        />
      )}
    </div>
  );
}

export function Overview({ meta, coverage, quotes, decimals, now, onPick }: Props) {
  const [groupBy, setGroupBy] = useState<GroupBy>('region');
  const [switched, setSwitched] = useState<Coverage | null>(null);
  const [switching, setSwitching] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);

  // 刚切换完先用接口的答复，下一次推送一到就以推送为准
  useEffect(() => setSwitched(null), [coverage]);
  const cov = switched ?? coverage ?? meta?.coverage;

  const flipScope = async () => {
    if (!cov || switching) return;
    setSwitching(true);
    setScopeError(null);
    try {
      setSwitched(await setScope(cov.scope === 'core' ? 'full' : 'core'));
    } catch (e) {
      setScopeError(e instanceof ApiError ? e.message : '请稍后再试');
    } finally {
      setSwitching(false);
    }
  };

  // 时间每秒在走，几十个格子只在名单变了时才重算，所以拼成一个字符串当依赖
  const late = (meta?.instruments ?? [])
    .map((i) => i.code)
    .filter((code) => now - (quotes.get(code)?.at ?? now) > staleAfter(code, meta, cov))
    .join();

  const { groups, movers, breadth, maxAbsAvg, counted, lateAll, coveredAll, totalAll } = useMemo(() => {
    const instruments = meta?.instruments ?? [];
    const lateCodes = new Set(late.split(','));
    const cells: Cell[] = instruments.map((i) => {
      const tick = quotes.get(i.code);
      return {
        code: i.code,
        label: tick?.quote.name || i.label,
        region: i.region,
        asset: i.asset,
        pct: toNumber(tick?.quote.ups_percent),
        price: fmtPrice(tick?.quote.close, decimals?.get(i.code)),
        at: tick?.at ?? 0,
        stale: lateCodes.has(i.code),
      };
    });
    /** 能进汇总的。早就停更的不算：两小时前的涨跌掺进来，家数和平均就不是现在的盘面。 */
    const counts = (c: Cell) => c.pct !== null && !c.stale;

    const labels = groupBy === 'region' ? (meta?.regions ?? {}) : (meta?.assets ?? {});
    const byKey = new Map<string, Cell[]>();
    for (const c of cells) {
      const k = groupBy === 'region' ? c.region : c.asset;
      const arr = byKey.get(k);
      if (arr) arr.push(c);
      else byKey.set(k, [c]);
    }

    const gs: Group[] = [...byKey.entries()].map(([key, list]) => {
      const known = list.filter(counts);
      const avg = known.length ? known.reduce((s, c) => s + (c.pct ?? 0), 0) / known.length : null;
      return {
        key,
        label: labels[key] ?? key,
        cells: [...list].sort((a, b) => (b.pct ?? -99) - (a.pct ?? -99)),
        avg,
        up: known.filter((c) => (c.pct ?? 0) > 0).length,
        down: known.filter((c) => (c.pct ?? 0) < 0).length,
        covered: list.filter((c) => c.at > 0).length,
      };
    });
    gs.sort((a, b) => (b.avg ?? -Infinity) - (a.avg ?? -Infinity) || 0);

    const known = cells.filter(counts);
    const sorted = [...known].sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));

    return {
      groups: gs,
      // 只收真正同向的品种：覆盖品种少或单边行情时，末尾 5 个可能全是上涨的
      movers: {
        top: sorted.filter((c) => (c.pct ?? 0) > 0).slice(0, 5),
        bottom: sorted
          .filter((c) => (c.pct ?? 0) < 0)
          .slice(-5)
          .reverse(),
      },
      breadth: {
        up: known.filter((c) => (c.pct ?? 0) > 0).length,
        down: known.filter((c) => (c.pct ?? 0) < 0).length,
        flat: known.filter((c) => (c.pct ?? 0) === 0).length,
      },
      maxAbsAvg: Math.max(0.1, ...gs.map((g) => Math.abs(g.avg ?? 0))),
      counted: known.length,
      lateAll: cells.filter((c) => c.stale).length,
      coveredAll: cells.filter((c) => c.at > 0).length,
      totalAll: cells.length,
    };
  }, [meta, quotes, decimals, groupBy, late]);

  const breadthTotal = Math.max(1, counted);
  const bullPct = counted ? (breadth.up / breadthTotal) * 100 : null;
  /** 榜单空着时说原因：有报价而这一边没有，还没等到，或者全都超时了。 */
  const none = (side: string) => (counted ? `无${side}品种` : lateAll ? '报价都已超时' : '等待行情数据');

  return (
    <div className="ov">
      <h1 className="sr-only">总览</h1>
      {/* ── 顶部：市场宽度 + 覆盖度 ─────────────────────────── */}
      <section className="panel ov-top">
        <div className="ov-breadth">
          <div className="ov-breadth-head">
            <span className="panel-title">市场宽度</span>
            {totalAll > 0 && (
              <span className="num" style={{ fontSize: 11, color: 'var(--fg-mute)' }}>
                {coveredAll}/{totalAll} 已覆盖
              </span>
            )}
            {lateAll > 0 && (
              <span className="num" style={{ fontSize: 11, color: 'var(--gold-ink)' }}>
                {lateAll} 个超时未计入
              </span>
            )}
          </div>
          <div className="breadth-bar">
            <div className="breadth-seg up" style={{ width: `${(breadth.up / breadthTotal) * 100}%` }} />
            <div className="breadth-seg flat" style={{ width: `${(breadth.flat / breadthTotal) * 100}%` }} />
            <div className="breadth-seg down" style={{ width: `${(breadth.down / breadthTotal) * 100}%` }} />
          </div>
          <div className="breadth-legend">
            {counted > 0 && (
              <>
                <span className="up num">▲ {breadth.up} 涨</span>
                <span className="flat num">— {breadth.flat} 平</span>
                <span className="down num">▼ {breadth.down} 跌</span>
              </>
            )}
            <span
              className="num"
              style={{
                marginLeft: 'auto',
                color: bullPct === null ? 'var(--fg-mute)' : bullPct >= 50 ? 'var(--up)' : 'var(--down)',
              }}
            >
              多头占比 {bullPct === null ? '—' : `${bullPct.toFixed(0)}%`}
            </span>
          </div>
        </div>

        <div className="ov-movers">
          <div className="mover-col">
            <label>领涨</label>
            {movers.top.map((c) => (
              <button key={c.code} className="mover" onClick={() => onPick(c.code)}>
                <span className="mover-name">{c.label}</span>
                <span className="num up">{fmtPct(c.pct)}</span>
              </button>
            ))}
            {!movers.top.length && <span className="mover-none">{none('上涨')}</span>}
          </div>
          <div className="mover-col">
            <label>领跌</label>
            {movers.bottom.map((c) => (
              <button key={c.code} className="mover" onClick={() => onPick(c.code)}>
                <span className="mover-name">{c.label}</span>
                <span className="num down">{fmtPct(c.pct)}</span>
              </button>
            ))}
            {!movers.bottom.length && <span className="mover-none">{none('下跌')}</span>}
          </div>
        </div>

        {cov && (
          <div className="ov-cov">
            <div className="stat">
              <label>覆盖品种</label>
              <b>{cov.codes}</b>
            </div>
            <div className="stat">
              <label>核心刷新</label>
              <b style={{ color: 'var(--gold-ink)' }}>{fmtInterval(cov.coreCycleMs)}</b>
            </div>
            <div className="stat">
              <label>长尾刷新</label>
              <b>{fmtInterval(cov.cycleMs)}</b>
            </div>
            <div className="stat">
              <label>日调用预算</label>
              <b>{cov.dailyCalls}</b>
            </div>
            <div className="stat" style={{ alignSelf: 'center' }}>
              <button
                className={`chip${cov.scope === 'core' ? ' on' : ''}`}
                onClick={flipScope}
                disabled={switching}
                title={scopeHint(cov)}
              >
                {switching ? '切换中…' : cov.scope === 'core' ? `核心 ${cov.coreCodes} 品种` : `全部 ${cov.codes} 品种`}
              </button>
              {scopeError && (
                <div className="err" role="alert">
                  没有切换成功：{scopeError}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ── 分组汇总条 ──────────────────────────────────────── */}
      <section className="panel">
        <div className="panel-head">
          <span className="panel-title">{groupBy === 'region' ? '按地区汇总' : '按品种汇总'}</span>
          <div className="tabs" style={{ marginLeft: 8 }} role="group" aria-label="汇总方式">
            {(['region', 'asset'] as const).map((by) => (
              <button
                key={by}
                type="button"
                className={`tab${groupBy === by ? ' on' : ''}`}
                aria-pressed={groupBy === by}
                onClick={() => setGroupBy(by)}
              >
                {by === 'region' ? '地区' : '品种'}
              </button>
            ))}
          </div>
          <span className="panel-sub">平均涨跌幅</span>
        </div>
        <div className="agg-list">
          {groups.map((g) => (
            <div className="agg-row" key={g.key}>
              <span className="agg-label">{g.label}</span>
              <DivergingBar value={g.avg} max={maxAbsAvg} />
              <span className={`num agg-val ${sign(g.avg)}`}>{fmtPct(g.avg)}</span>
              {g.avg !== null && (
                <span className="agg-breadth num" role="img" aria-label={`${g.up} 涨 ${g.down} 跌`}>
                  <i className="up">▲{g.up}</i> <i className="down">▼{g.down}</i>
                </span>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* ── 热力矩阵 ────────────────────────────────────────── */}
      <div className="ov-heat" role="group" aria-label="热力图，可以用方向键走" onKeyDown={walkHeat}>
        {groups.map((g) => (
          <section className="panel" key={g.key}>
            <div className="panel-head">
              <span className="panel-title">{g.label}</span>
              <span className={`num ${sign(g.avg)}`} style={{ fontSize: 12, fontWeight: 650 }}>
                {fmtPct(g.avg)}
              </span>
              <span className="panel-sub">{g.covered}/{g.cells.length}</span>
            </div>
            <div className="heat-grid">
              {g.cells.map((c) => (
                <HeatCell key={c.code} cell={c} now={now} onPick={onPick} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
