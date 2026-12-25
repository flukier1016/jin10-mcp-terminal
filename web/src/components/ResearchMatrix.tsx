import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  ApiError,
  matrix,
  type MatrixDocument,
  type MatrixFacet,
  type MatrixGrid,
  type MatrixStats,
} from '../lib/api';
import { uniqueBy } from '../lib/feed';
import { bjFull } from '../lib/format';
import { usePages } from '../lib/usePages';
import { Modal } from './Modal';

const CATEGORY_LABEL: Record<string, string> = {
  ib: '投行研报',
  company: '企业研究',
  am: '资管报告',
  archive: '公开文献',
  ec: '电话会纪要',
  article: '深度文章',
  feed: '资讯流',
  daily: '市场日报',
  image: '数据图表',
};

const STANCE_ORDER = ['偏多', '偏空', '分歧', '中性'];

/** 最近一次同步的结果。 */
const RUN_TEXT: Record<string, string> = {
  running: '正在同步',
  complete: '上次同步完成',
  partial: '上次只同步了一部分',
  failed: '上次同步失败',
  interrupted: '上次同步中断',
};

/** 某一类缓存到哪一步了。 */
const syncText = ({ failed, completed, pages }: MatrixStats['sync'][number]) =>
  failed ? '上次没取到' : completed ? '完成' : pages ? `已取 ${pages} 页` : '待同步';

/** 筛选条件，字段名和检索接口的参数名一致；空串表示不限。 */
const NO_FILTERS = { q: '', category: '', topic: '', stance: '', company: '', horizon: '', region: '' };
type Filters = typeof NO_FILTERS;

const FILTER_LABEL: Record<keyof Filters, string> = {
  q: '关键词',
  category: '类别',
  topic: '主题',
  stance: '观点',
  company: '公司',
  horizon: '期限',
  region: '地区',
};

/** 卡片上可以点的标签，点了就按对应字段筛选。 */
const TAG_FILTERS = ['topic', 'company', 'stance', 'horizon', 'region'] as const;

/** 给人看的标签。不能筛选的是内部分组代号，例如 commodity，不露出来。 */
const namedTags = (item: MatrixDocument) =>
  item.tags.flatMap((tag) => {
    const name = TAG_FILTERS.find((filter) => filter === tag.dimension);
    return name ? [{ name, value: tag.value }] : [];
  });

export function ResearchMatrix() {
  const [stats, setStats] = useState<MatrixStats | null>(null);
  const [facets, setFacets] = useState<MatrixFacet[]>([]);
  const [grid, setGrid] = useState<MatrixGrid | null>(null);
  const [kw, setKw] = useState('');
  const [filters, setFilters] = useState(NO_FILTERS);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  /** 概览里没取到的几块。 */
  const [missing, setMissing] = useState<string[]>([]);
  const [reason, setReason] = useState('');

  const { topic, stance, category } = filters;
  const setFilter = (name: keyof Filters, value: string) => {
    if (name === 'q') setKw(value);
    setFilters((current) => ({ ...current, [name]: value }));
  };
  const active = (Object.keys(filters) as Array<keyof Filters>).filter((name) => filters[name]);

  useEffect(() => {
    const ac = new AbortController();
    // 三块各取各的，一块失败不拖累另外两块
    const take = <T,>(part: string, request: Promise<T>, show: (value: T) => void) =>
      request.then(show).catch((error) => {
        if (ac.signal.aborted) return;
        setMissing((parts) => [...parts, part]);
        setReason(error instanceof ApiError ? error.message : '加载失败');
      });
    void take('缓存概况', matrix.stats(ac.signal), setStats);
    void take('主题列表', matrix.facets('topic', ac.signal), setFacets);
    void take('主题矩阵', matrix.grid('topic', 'stance', ac.signal), setGrid);
    return () => ac.abort();
  }, []);

  const {
    items: loaded,
    total,
    busy,
    error,
    next,
    load,
  } = usePages<MatrixDocument>(JSON.stringify(filters), async (cursor, signal) => {
    const offset = Number(cursor ?? 0);
    const page = await matrix.search({ ...filters, limit: 30, offset: offset || undefined }, signal);
    const end = offset + page.items.length;
    return { ...page, next: page.items.length && end < page.total ? String(end) : null };
  });
  const items = uniqueBy(loaded, (item) => item.docKey);

  const topics = useMemo(
    () => facets.filter((facet) => facet.dimension === 'topic').slice(0, 14),
    [facets],
  );
  const categories = stats?.byCategory ?? [];
  const rows = useMemo(() => [...new Set(grid?.cells.map((cell) => cell.row) ?? [])], [grid]);
  const columns = useMemo(() => {
    const found = new Set(grid?.cells.map((cell) => cell.column) ?? []);
    return STANCE_ORDER.filter((value) => found.has(value));
  }, [grid]);
  const maxCell = Math.max(1, ...(grid?.cells.map((cell) => cell.count) ?? [1]));

  return (
    <div className="matrix-page">
      <section className="panel matrix-hero">
        <div>
          <span className="matrix-kicker">ARCHIVED RESEARCH · LOCAL SQLITE</span>
          <h1>历史研究结论矩阵</h1>
          <p>这里只查本机缓存的研究快照，结论从原文段落里抽取。</p>
        </div>
        <div className="matrix-metrics">
          <Metric label="文档" value={stats ? number(stats.documents) : '—'} />
          <Metric label="完整详情" value={stats ? number(stats.complete) : '—'} />
          <Metric label="正文字符" value={stats ? compact(stats.characters) : '—'} />
          <Metric label="数据库" value={bytes(stats?.databaseBytes)} />
        </div>
      </section>

      {/* 检索也因为同一个原因失败时，下面那一行已经说了 */}
      {missing.length > 0 && reason !== error && (
        <div className="err">
          {missing.join('、')}没取到：{reason}
        </div>
      )}
      {error && <div className="err">{error}</div>}

      <div className="matrix-layout">
        <section className="panel matrix-grid-panel">
          <div className="panel-head">
            <span className="panel-title">主题 × 观点</span>
            <span className="panel-sub">点击格子筛选</span>
          </div>
          {rows.length ? (
            <div className="matrix-grid-wrap">
              <div className="matrix-grid" style={{ gridTemplateColumns: `minmax(88px,1.2fr) repeat(${columns.length},1fr)` }}>
                <span />
                {columns.map((column) => (
                  <b key={column}>{column}</b>
                ))}
                {rows.slice(0, 12).flatMap((row) => [
                  <strong key={`${row}:label`}>{row}</strong>,
                  ...columns.map((column) => {
                    const count = grid?.cells.find((cell) => cell.row === row && cell.column === column)?.count ?? 0;
                    const intensity = count / maxCell;
                    return (
                      <button
                        type="button"
                        key={`${row}:${column}`}
                        className={`matrix-cell${topic === row && stance === column ? ' on' : ''}`}
                        style={{ '--matrix-alpha': `${8 + intensity * 52}%` } as CSSProperties}
                        disabled={!count}
                        onClick={() => {
                          const same = topic === row && stance === column;
                          setFilters((current) => ({ ...current, topic: same ? '' : row, stance: same ? '' : column }));
                        }}
                        aria-label={`${row}，${column}，${count} 篇`}
                        aria-pressed={topic === row && stance === column}
                      >
                        {count || '·'}
                      </button>
                    );
                  }),
                ])}
              </div>
            </div>
          ) : (
            <div className="empty">
              {grid ? '等待同步数据后生成矩阵' : missing.includes('主题矩阵') ? '这块暂时没取到' : '加载中…'}
            </div>
          )}
        </section>

        <section className="panel matrix-sync">
          <div className="panel-head">
            <span className="panel-title">缓存状态</span>
            {/* 随包带的快照没有同步记录，不写，免得和下面各类的进度对不上 */}
            {stats?.lastRun && (
              <span className="panel-sub">
                <i className={`sync-dot${stats.lastRun.status === 'running' ? ' active' : ''}`} aria-hidden="true" />
                {RUN_TEXT[stats.lastRun.status] ?? stats.lastRun.status}
              </span>
            )}
          </div>
          <div className="matrix-range">
            <span>最新</span>
            <b>{stats?.newest ? bjFull(stats.newest) : '—'}</b>
            <span>最早</span>
            <b>{stats?.oldest ? bjFull(stats.oldest) : '—'}</b>
          </div>
          <div className="matrix-sources">
            {(stats?.sync ?? []).slice(0, 9).map((state) => {
              const key = state.source.replace('report:', '');
              return (
                <div key={state.source}>
                  <span>{CATEGORY_LABEL[key] ?? key}</span>
                  {/* 库里现有几篇，和下面筛选按钮上的一致；同步记录只数它自己新取到的 */}
                  <b>{number(categories.find((item) => item.key === key)?.count)}</b>
                  <em className={state.failed ? 'failed' : undefined}>{syncText(state)}</em>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <section className="panel matrix-filter">
        <form
          className="search matrix-search"
          onSubmit={(event) => {
            event.preventDefault();
            setFilter('q', kw.trim());
          }}
        >
          <span aria-hidden="true">⌕</span>
          <input
            value={kw}
            aria-label="搜索研究矩阵"
            placeholder="搜索公司、资产、主题或结论…"
            onChange={(event) => setKw(event.target.value)}
          />
          {kw && (
            <button
              type="button"
              className="close"
              aria-label="清空矩阵搜索"
              onClick={() => setFilter('q', '')}
            >
              ×
            </button>
          )}
          <button type="submit" className="matrix-submit">
            搜索
          </button>
        </form>
        <div className="matrix-chips" role="group" aria-label="按类别筛选">
          <button
            type="button"
            className={!category ? 'on' : ''}
            aria-pressed={!category}
            onClick={() => setFilter('category', '')}
          >
            全部 {stats && number(stats.documents)}
          </button>
          {categories.slice(0, 8).map((item) => (
            <button
              type="button"
              key={item.key}
              className={category === item.key ? 'on' : ''}
              aria-pressed={category === item.key}
              onClick={() => setFilter('category', category === item.key ? '' : item.key)}
            >
              {CATEGORY_LABEL[item.key] ?? item.key} {number(item.count)}
            </button>
          ))}
        </div>
        <div className="matrix-chips compact" role="group" aria-label="按主题筛选">
          {topics.map((item) => (
            <button
              type="button"
              key={item.value}
              className={topic === item.value ? 'on' : ''}
              aria-pressed={topic === item.value}
              onClick={() => setFilter('topic', topic === item.value ? '' : item.value)}
            >
              {item.value} {number(item.count)}
            </button>
          ))}
        </div>
        {active.length > 0 && (
          <div className="matrix-chips compact" role="group" aria-label="已选条件">
            {active.map((name) => (
              <button type="button" key={name} className="on" title="取消这个条件" onClick={() => setFilter(name, '')}>
                {FILTER_LABEL[name]} · {(name === 'category' && CATEGORY_LABEL[category]) || filters[name]} ×
              </button>
            ))}
          </div>
        )}
      </section>

      <div className="matrix-result-head">
        <b>{!items.length && busy ? '检索中…' : !items.length && error ? '检索失败' : `${number(total)} 篇命中`}</b>
        {active.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setKw('');
              setFilters(NO_FILTERS);
            }}
          >
            清除筛选
          </button>
        )}
      </div>

      <div className="matrix-results" aria-busy={busy}>
        {busy && !items.length && [...Array(6)].map((_, index) => <div key={index} className="skel matrix-skeleton" />)}
        {!busy && !error && !items.length && (
          <div className="empty">
            {stats?.documents === 0 ? '还没有缓存任何研究，先同步一次才有内容' : '没有符合当前条件的研究'}
          </div>
        )}
        {items.map((item) => (
          <article className="matrix-card panel" key={item.docKey}>
            <button
              type="button"
              className="matrix-card-open"
              aria-haspopup="dialog"
              aria-label={`查看缓存详情：${item.title}`}
              onClick={() => setDetailKey(item.docKey)}
            >
              <div className="matrix-card-meta">
                <span>{CATEGORY_LABEL[item.category] ?? item.category}</span>
                <time>{item.publishedAt ? bjFull(item.publishedAt) : '时间未知'}</time>
                <em>{item.detailStatus === 'complete' ? `${compact(item.charCount)} 字` : '基本信息'}</em>
              </div>
              <h2>{item.title}</h2>
              <p>{plainMatrixText(item.conclusion || item.summary) || '等待详情同步与结论抽取。'}</p>
              <span className="matrix-card-action">
                {item.detailStatus === 'complete' ? '查看缓存详情' : '查看基本信息'} <span aria-hidden="true">→</span>
              </span>
            </button>
            <div className="matrix-tags">
              {namedTags(item)
                .slice(0, 10)
                .map(({ name, value }) => (
                  <button type="button" key={`${name}:${value}`} onClick={() => setFilter(name, value)}>
                    {value}
                  </button>
                ))}
            </div>
          </article>
        ))}
      </div>

      {next && (
        <button type="button" className="more" onClick={() => load(next)} disabled={busy}>
          {busy ? '加载中…' : `加载更多（${number(items.length)}/${number(total)}）`}
        </button>
      )}

      {detailKey && <MatrixDetailModal docKey={detailKey} onClose={() => setDetailKey(null)} />}
    </div>
  );
}

function MatrixDetailModal({ docKey, onClose }: { docKey: string; onClose: () => void }) {
  const [data, setData] = useState<MatrixDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const conclusion = plainMatrixText(data?.conclusion ?? '');
  const summary = plainMatrixText(data?.summary ?? '');

  useEffect(() => {
    const ac = new AbortController();
    matrix
      .document(docKey, ac.signal)
      .then(setData)
      .catch((nextError) => {
        if (!ac.signal.aborted) setError(nextError instanceof ApiError ? nextError.message : '缓存详情加载失败');
      });
    return () => ac.abort();
  }, [docKey]);

  return (
    <Modal
      title="缓存研究详情"
      closeLabel="关闭缓存研究详情"
      onClose={onClose}
      className="matrix-detail-modal"
      bodyClass="matrix-detail-body"
      head={
        <>
          <div className="spacer" />
          {data && (
            <span className={`matrix-detail-state${data.detailStatus === 'complete' ? ' complete' : ''}`}>
              {data.detailStatus === 'complete' ? '详情已缓存' : '仅有基本信息'}
            </span>
          )}
        </>
      }
    >
      {error && <div className="err">{error}</div>}
      {!data && !error && (
        <div className="matrix-detail-loading">
          <div className="skel" style={{ width: '76%', height: 22 }} />
          <div className="skel" style={{ width: '42%' }} />
          {[...Array(5)].map((_, index) => (
            <div key={index} className="skel" style={{ width: `${98 - (index % 3) * 9}%` }} />
          ))}
        </div>
      )}

      {data && (
        <>
          <h2>{data.title}</h2>
          <div className="meta matrix-detail-meta">
            <span>{CATEGORY_LABEL[data.category] ?? data.category}</span>
            <span>{data.publishedAt ? bjFull(data.publishedAt) : '时间未知'}</span>
            {data.externalId && <span>ID {data.externalId}</span>}
          </div>

          {conclusion && (
            <section className="matrix-detail-section">
              <h3>原文结论抽取</h3>
              <p>{conclusion}</p>
            </section>
          )}
          {summary && summary !== conclusion && (
            <section className="matrix-detail-section">
              <h3>缓存摘要</h3>
              <p>{summary}</p>
            </section>
          )}

          <div className="matrix-detail-note">
            {data.detailStatus === 'complete'
              ? `已缓存 ${number(data.charCount)} 个正文字符；公网部署只展示结构化结论和摘要，完整正文仍受访问保护。`
              : '这一篇目前只缓存了基本信息，还没有正文。'}
          </div>

          <div className="matrix-detail-tags" role="group" aria-label="研究标签">
            {namedTags(data).map(({ name, value }) => (
              <span key={`${name}:${value}`}>{value}</span>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}

/** 缓存摘要偶尔含少量 Markdown 标记；卡片与只读弹层仅需呈现干净文本。 */
function plainMatrixText(text: string): string {
  return text
    .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .trim();
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <span>{label}</span>
      <b className="num">{value}</b>
    </div>
  );
}

function number(value: number | null | undefined): string {
  return Math.max(0, Number(value ?? 0)).toLocaleString('zh-CN');
}

function compact(value: number | null | undefined): string {
  return new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(value ?? 0));
}

function bytes(value: number | null | undefined): string {
  const n = Number(value ?? 0);
  // 还没取到；或者是演示用的库，在内存里，没有文件
  if (!n) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}
