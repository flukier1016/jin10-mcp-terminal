import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, topics, type CompanyFacet, type TimelineItem, type TopicDef, type TopicFeed } from '../lib/api';
import { ago, bjFull, bjHM, fmtPct, fmtPrice, parseTime, sign } from '../lib/format';
import { safeUrl } from '../lib/links';
import { plainText } from '../lib/markdown';
import type { QuoteTick } from '../lib/useStream';

type Lens = 'all' | 'research' | 'market';

const LENS: Array<{ key: Lens; label: string; kinds: TimelineItem['kind'][] }> = [
  { key: 'all', label: '全部', kinds: [] },
  { key: 'research', label: '研究观点', kinds: ['report', 'company', 'feed', 'article'] },
  { key: 'market', label: '盘面消息', kinds: ['flash', 'news'] },
];

interface Props {
  now: number;
  quotes: Map<string, QuoteTick>;
  onOpenWisburg: (t: { kind: 'article' | 'report'; id: string; category?: string }) => void;
  onOpenJin10News: (id: string) => void;
  onPickCode: (code: string) => void;
}

/**
 * 主题工作台。
 *
 * 左侧按“品种 / 主题”和“公司”两个维度分面。缓存模式只显示金十盘面；
 * 智堡实时研究开启后才合并研究观点。主题若对应可交易品种，顶部直接给出实时报价。
 */
export function Workbench({ now, quotes, onOpenWisburg, onOpenJin10News, onPickCode }: Props) {
  const [defs, setDefs] = useState<TopicDef[]>([]);
  const [groups, setGroups] = useState<Record<string, string>>({});
  const [wisburgOn, setWisburgOn] = useState(false);
  const [dim, setDim] = useState<'topic' | 'company'>('topic');
  const [active, setActive] = useState<string>('gold');
  /** 公司维度用自由关键词走同一条接口 */
  const [company, setCompany] = useState<string | null>(null);
  const [lens, setLens] = useState<Lens>('all');

  const [feed, setFeed] = useState<TopicFeed | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [facets, setFacets] = useState<CompanyFacet[] | null>(null);
  const [facetsMissing, setFacetsMissing] = useState<string[]>([]);
  const [facetBusy, setFacetBusy] = useState(false);
  const [kw, setKw] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ac = new AbortController();
    topics
      .list(ac.signal)
      .then((d) => {
        setDefs(d.topics);
        setGroups(d.groups);
        setWisburgOn(d.wisburg);
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, []);

  // 公司分面只在切到公司维度时才拉，省掉两次智堡调用。再切回来会重取，服务端有缓存，不多花额度
  useEffect(() => {
    if (dim !== 'company') return;
    const ac = new AbortController();
    setFacetBusy(true);
    topics
      .companies(ac.signal)
      .then((d) => {
        setFacets(d.facets);
        setFacetsMissing(d.missing ?? []);
      })
      // 没取到就留着手上的，下次切回来再取
      .catch(() => undefined)
      .finally(() => !ac.signal.aborted && setFacetBusy(false));
    return () => ac.abort();
  }, [dim]);

  const load = useCallback((key: string, custom?: string) => {
    const ac = new AbortController();
    setBusy(true);
    setErr(null);
    // 上一个主题的内容马上撤掉，不挂在新标题下面等
    setFeed(null);
    topics
      .feed(key, custom, ac.signal)
      .then(setFeed)
      .catch((e) => !ac.signal.aborted && setErr(e instanceof ApiError ? e.message : '加载失败'))
      .finally(() => !ac.signal.aborted && setBusy(false));
    return () => ac.abort();
  }, []);

  useEffect(() => {
    const key = company ? 'custom' : active;
    const cleanup = load(key, company ?? undefined);
    bodyRef.current?.scrollTo({ top: 0 });
    return cleanup;
  }, [active, company, load]);

  const grouped = useMemo(() => {
    const m = new Map<string, TopicDef[]>();
    for (const t of defs) {
      const arr = m.get(t.group);
      if (arr) arr.push(t);
      else m.set(t.group, [t]);
    }
    return [...m.entries()];
  }, [defs]);

  const shown = useMemo(() => {
    const kinds = LENS.find((l) => l.key === lens)?.kinds ?? [];
    return (feed?.items ?? [])
      .filter((i) => !kinds.length || kinds.includes(i.kind))
      .map((i) => ({ ...i, summary: plainText(i.summary ?? '') }));
  }, [feed, lens]);

  const filteredFacets = useMemo(() => {
    if (!facets) return [];
    const q = kw.trim().toLowerCase();
    return q ? facets.filter((f) => f.name.toLowerCase().includes(q)) : facets;
  }, [facets, kw]);

  /** 点开一条要做什么。没有可去的地方就返回 undefined，那一条只显示成文字，不做成按钮。 */
  const openerOf = (it: TimelineItem): (() => void) | undefined => {
    if (it.source === 'wisburg') {
      const kind = it.kind === 'article' ? 'article' : 'report';
      return () => onOpenWisburg({ kind, id: it.id, category: it.category ?? 'ib' });
    }
    if (it.kind === 'news') return () => onOpenJin10News(it.id);
    const url = safeUrl(it.url);
    return url ? () => void window.open(url, '_blank', 'noopener,noreferrer') : undefined;
  };

  /** 标题和报价条按左侧选中的主题来，不等内容到；看公司时没有选中的主题，用接口返回的。 */
  const topic = (company ? undefined : defs.find((t) => t.key === active)) ?? feed;
  // 接口里的报价停在打开主题那一刻，实时推送一有更新的就换过去
  const live = topic?.code ? quotes.get(topic.code) : undefined;
  const q = live && live.at > (feed?.quote?._at ?? 0) ? { ...live.quote, _at: live.at } : feed?.quote;
  const s = sign(q?.ups_percent);

  return (
    <div className="wb">
      {/* ── 左侧分面 ─────────────────────────────────────── */}
      <aside className="panel wb-side">
        <div className="panel-head">
          <div className="tabs" role="group" aria-label="按什么挑选">
            {(['topic', 'company'] as const).map((by) => (
              <button
                key={by}
                type="button"
                className={`tab${dim === by ? ' on' : ''}`}
                aria-pressed={dim === by}
                onClick={() => setDim(by)}
              >
                {by === 'topic' ? '品种 / 主题' : '公司'}
              </button>
            ))}
          </div>
        </div>

        <div className="panel-body">
          {dim === 'topic' &&
            grouped.map(([g, list]) => (
              <div className="wb-group" key={g}>
                <div className="wb-group-label">{groups[g] ?? g}</div>
                {list.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`wb-facet${!company && active === t.key ? ' on' : ''}`}
                    aria-current={!company && active === t.key ? 'true' : undefined}
                    onClick={() => {
                      setCompany(null);
                      setActive(t.key);
                    }}
                  >
                    <span>{t.label}</span>
                    {t.code && <em>{t.code}</em>}
                  </button>
                ))}
              </div>
            ))}

          {dim === 'company' && (
            <>
              <div className="wb-group" style={{ paddingBottom: 0 }}>
                <div className="search" style={{ margin: '2px 0 8px' }}>
                  <span style={{ color: 'var(--fg-mute)', fontSize: 12 }} aria-hidden="true">
                    ⌕
                  </span>
                  <input
                    value={kw}
                    aria-label="筛选或搜索公司"
                    placeholder="筛选公司…"
                    onChange={(e) => setKw(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && kw.trim()) setCompany(kw.trim());
                    }}
                  />
                </div>
              </div>

              {facetBusy && !facets && (
                <div className="wb-group">
                  {[...Array(10)].map((_, i) => (
                    <div key={i} className="skel" style={{ margin: '7px 0', width: `${88 - i * 4}%` }} />
                  ))}
                </div>
              )}

              {!facetBusy && !filteredFacets.length && (
                <div className="empty">
                  {kw
                    ? '无匹配公司，回车可直接搜索'
                    : wisburgOn
                      ? '暂无公司数据'
                      : '实时公司分面已关闭；输入公司名并回车可搜索金十消息'}
                </div>
              )}

              {facetsMissing.length > 0 && (
                <div className="wb-missing">{facetsMissing.join('、')}暂时没取到，名单不全。</div>
              )}

              <div className="wb-group">
                {filteredFacets.map((f) => (
                  <button
                    key={f.name}
                    type="button"
                    className={`wb-facet${company === f.name ? ' on' : ''}`}
                    aria-current={company === f.name ? 'true' : undefined}
                    onClick={() => setCompany(f.name)}
                    title={f.refs
                      .slice(0, 4)
                      .map((r) => r.title)
                      .join('\n')}
                  >
                    <span>{f.name}</span>
                    <em>{f.count}</em>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="wb-side-foot">
          {dim === 'topic'
            ? wisburgOn
              ? '主题聚合：智堡研究 + 金十盘面'
              : '缓存模式：仅显示金十盘面；历史研究请到矩阵'
            : wisburgOn
              ? '从最近 100 份企业研究 / 电话会中抽取'
              : '实时公司分面已关闭'}
        </div>
      </aside>

      {/* ── 右侧时间线 ───────────────────────────────────── */}
      <section className="panel wb-main">
        <div className="panel-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <span className="panel-title">{company ? `公司 · ${company}` : topic?.label || '…'}</span>
          {topic?.keyword && <span className="wb-kw">关键词“{topic.keyword}”</span>}
          <div className="spacer" />
          <div className="tabs" role="group" aria-label="只看哪一类">
            {LENS.map((l) => (
              <button
                key={l.key}
                type="button"
                className={`tab${lens === l.key ? ' on' : ''}`}
                aria-pressed={lens === l.key}
                onClick={() => setLens(l.key)}
                disabled={l.key === 'research' && !wisburgOn}
                title={l.key === 'research' && !wisburgOn ? '智堡实时连接已关闭；历史内容请使用矩阵' : undefined}
              >
                {l.label}
                {feed && l.kinds.length > 0 && (
                  <em className="tab-n">{feed.items.filter((i) => l.kinds.includes(i.kind)).length}</em>
                )}
                {feed && l.key === 'all' && <em className="tab-n">{feed.items.length}</em>}
              </button>
            ))}
          </div>
        </div>

        {/* 主题对应可交易品种时，把实时报价摆在最上面 */}
        {q && topic?.code && (
          <button type="button" className="wb-quote" onClick={() => onPickCode(topic.code!)} title="在终端页打开这个品种">
            <div>
              <b>{q.name}</b>
              <span>{topic.code}</span>
            </div>
            <div className={`wb-quote-price ${s}`}>{fmtPrice(q.close)}</div>
            <div className={`wb-quote-chg ${s}`}>
              <span>{fmtPct(q.ups_percent)}</span>
              <em>
                今开 {fmtPrice(q.open)} · 高 {fmtPrice(q.high)} · 低 {fmtPrice(q.low)}
              </em>
            </div>
            <div className="wb-quote-age">{ago(q._at, now)}</div>
          </button>
        )}

        {err && <div className="err">{err}</div>}
        {!!feed?.missing?.length && (
          <div className="wb-missing">{feed.missing.join('、')}暂时没取到，其余照常显示。</div>
        )}

        <div className="panel-body" ref={bodyRef}>
          {busy && (
            <div style={{ padding: 16, display: 'grid', gap: 14 }}>
              {[...Array(6)].map((_, i) => (
                <div key={i} style={{ display: 'grid', gap: 6 }}>
                  <div className="skel" style={{ width: '30%', height: 10 }} />
                  <div className="skel" style={{ width: `${92 - i * 5}%`, height: 13 }} />
                </div>
              ))}
            </div>
          )}

          {!busy && !err && !shown.length && (
            <div className="empty">
              {lens === 'research' && !wisburgOn ? '实时研究连接已关闭；历史内容请到矩阵' : '该视角下暂无内容'}
            </div>
          )}

          {!busy &&
            shown.map((it) => {
              const open = openerOf(it);
              return (
                <article
                  key={`${it.source}-${it.kind}-${it.id || `${it.time}|${it.title}`}`}
                  className={`tl-item ${it.source}`}
                >
                  <div className="tl-time">
                    <b>{bjHM(it.time)}</b>
                    <em>{ago(parseTime(it.time), now)}</em>
                  </div>
                  <div className="tl-body">
                    <div className="tl-meta">
                      <span className={`tl-badge ${it.source}`}>{it.kindLabel}</span>
                      {it.companies?.slice(0, 3).map((c) => (
                        <button
                          type="button"
                          key={c}
                          className="tl-chip"
                          onClick={() => {
                            setDim('company');
                            setCompany(c);
                          }}
                        >
                          {c}
                        </button>
                      ))}
                      <time>{bjFull(it.time)}</time>
                    </div>
                    {/* 点击范围用 ::after 铺满整条，上面的公司名浮在它前面，各点各的 */}
                    {open ? (
                      <button
                        type="button"
                        className="tl-title tl-open"
                        aria-label={`打开${it.kindLabel}：${it.title}`}
                        onClick={open}
                      >
                        {it.title}
                      </button>
                    ) : (
                      <div className="tl-title">{it.title}</div>
                    )}
                    {it.summary && <p className="tl-sum">{it.summary}</p>}
                  </div>
                </article>
              );
            })}
        </div>
      </section>
    </div>
  );
}
