import { useMemo, useState } from 'react';
import { research, type WisburgItem, type WisburgPage } from '../lib/api';
import { uniqueBy } from '../lib/feed';
import { bjFull } from '../lib/format';
import { safeUrl } from '../lib/links';
import { plainText } from '../lib/markdown';
import { useOne, usePages } from '../lib/usePages';
import { Failure } from './Failure';
import { Markdown } from './Markdown';
import { Modal } from './Modal';
import { More } from './More';

type Source =
  | { kind: 'feed'; label: string }
  | { kind: 'daily'; label: string }
  | { kind: 'articles'; label: string }
  | { kind: 'images'; label: string }
  | { kind: 'report'; label: string; category: string };

const SOURCES: Source[] = [
  { kind: 'feed', label: '资讯流' },
  { kind: 'daily', label: '市场日报' },
  { kind: 'articles', label: '深度文章' },
  { kind: 'report', label: '投行研报', category: 'ib' },
  { kind: 'report', label: '企业研究', category: 'company' },
  { kind: 'report', label: '资管报告', category: 'am' },
  { kind: 'report', label: '公开文献', category: 'archive' },
  { kind: 'report', label: '电话会纪要', category: 'ec' },
  { kind: 'images', label: '图表' },
];

const HOT = ['美联储', '通胀', '原油', '黄金', '日本央行', '人民币', '美债', 'AI'];

const fetchPage = (s: Source, o: { after?: string; query?: string }, signal?: AbortSignal): Promise<WisburgPage> => {
  const args = { first: 20, ...o };
  switch (s.kind) {
    case 'feed':
      return research.feed(args, signal);
    case 'daily':
      return research.daily(args, signal);
    case 'articles':
      return research.articles(args, signal);
    case 'images':
      return research.images(args, signal);
    case 'report':
      return research.reports(s.category, args, signal);
  }
};

interface Props {
  onOpen: (d: { kind: 'article' | 'report'; id: string; category?: string }) => void;
}

export function Research({ onOpen }: Props) {
  const [idx, setIdx] = useState(0);
  const [kw, setKw] = useState('');
  const [opened, setOpened] = useState<WisburgItem | null>(null);
  const [query, setQuery] = useState('');

  const source = SOURCES[idx]!;
  const pages = usePages<WisburgItem>(`${idx}|${query}`, async (after, signal) => {
    const page = await fetchPage(source, { after, query }, signal);
    return { items: page.items ?? [], next: page.has_more ? page.next_cursor : null };
  });
  const { items: loaded, busy, error, stale, turning, retry } = pages;
  const items = useMemo(
    () => uniqueBy(loaded, (it) => it.id).map((it) => ({ ...it, summary: plainText(it.summary ?? '') })),
    [loaded],
  );

  /** 词没换、栏目没换再点一次，就是让它重新取。 */
  const submit = (word: string) => (word === query ? pages.reload() : setQuery(word));

  const open = (it: WisburgItem) => {
    if (source.kind === 'images') return;
    if (source.kind === 'articles') onOpen({ kind: 'article', id: it.id });
    // feed / daily 的 id 与研报 id 同源，按投行研报分类取详情
    else if (source.kind === 'report') onOpen({ kind: 'report', id: it.id, category: source.category });
    else onOpen({ kind: 'report', id: it.id, category: 'ib' });
  };

  return (
    <div className="res">
      <h1 className="sr-only">研究</h1>
      <section className="panel res-head">
        <div className="panel-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="brand-mark wisburg">智</div>
          <div className="brand-text">
            <b>智堡 Wisburg 研究</b>
            <span>WISBURG · MCP</span>
          </div>
          <div className="search" style={{ flex: 1, minWidth: 200 }}>
            <span style={{ color: 'var(--fg-mute)', fontSize: 12 }} aria-hidden="true">
              ⌕
            </span>
            <input
              value={kw}
              aria-label="搜索智堡研究"
              placeholder="搜索研报、文章、纪要…"
              onChange={(e) => setKw(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit(kw.trim())}
            />
            {kw && (
              <button
                type="button"
                className="close"
                aria-label="清空研究搜索"
                onClick={() => {
                  setKw('');
                  setQuery('');
                }}
              >
                ×
              </button>
            )}
          </div>
        </div>

        <div className="kw-row" role="group" aria-label="研究栏目">
          {SOURCES.map((s, i) => (
            <button
              key={s.label}
              type="button"
              className={`kw${i === idx ? ' on' : ''}`}
              aria-pressed={i === idx}
              onClick={() => (i === idx ? pages.reload() : setIdx(i))}
            >
              {s.label}
            </button>
          ))}
        </div>

        <div className="kw-row" style={{ borderBottom: 'none' }} role="group" aria-label="热词">
          <span style={{ fontSize: 11, color: 'var(--fg-mute)', fontFamily: 'var(--mono)', alignSelf: 'center' }}>
            热词
          </span>
          {HOT.map((h) => (
            <button
              key={h}
              type="button"
              className={`kw${query === h ? ' on' : ''}`}
              aria-pressed={query === h}
              onClick={() => {
                const next = query === h ? '' : h;
                setKw(next);
                setQuery(next);
              }}
            >
              {h}
            </button>
          ))}
        </div>
      </section>

      {error && !turning && <Failure text={error} busy={busy} onRetry={retry} />}

      {source.kind === 'images' ? (
        <div className="img-grid" aria-busy={stale}>
          {busy && !items.length && [...Array(6)].map((_, i) => <div key={i} className="skel" style={{ height: 190, borderRadius: 12 }} />)}
          {!busy && !error && !items.length && <div className="empty">{query ? `“${query}”没有图表` : '暂无图表'}</div>}
          {items.map((it) => {
            const src = safeUrl(it.image);
            return (
              <figure className="img-card" key={it.id}>
                {src && (
                  <button type="button" className="img-open" onClick={() => setOpened({ ...it, image: src })} aria-label={`查看大图：${it.title}`}>
                    <img src={src} alt="" loading="lazy" />
                  </button>
                )}
                <figcaption>
                  <b>{it.title}</b>
                  <time>{it.time ? bjFull(it.time) : ''}</time>
                  {it.summary && <p>{it.summary}</p>}
                </figcaption>
              </figure>
            );
          })}
        </div>
      ) : (
        <div className="res-list" aria-busy={stale}>
          {busy && !items.length && (
            <div style={{ display: 'grid', gap: 12 }}>
              {[...Array(5)].map((_, i) => (
                <div key={i} className="panel" style={{ padding: 14, gap: 8 }}>
                  <div className="skel" style={{ width: '70%', height: 14 }} />
                  <div className="skel" style={{ width: '94%' }} />
                  <div className="skel" style={{ width: '84%' }} />
                </div>
              ))}
            </div>
          )}

          {!busy && !error && !items.length && (
            <div className="empty">{query ? `“${query}”没有结果` : '暂无内容'}</div>
          )}

          {items.map((it) => (
            <article
              className="res-card"
              key={it.id}
              onClick={() => open(it)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                open(it);
              }}
              role="button"
              tabIndex={0}
              aria-label={`打开${source.label}：${it.title}`}
            >
              <div className="res-card-head">
                <span className="res-badge">{source.label}</span>
                <time className="num">{it.time ? bjFull(it.time) : ''}</time>
                <span className="res-id num">#{it.id}</span>
              </div>
              <h3>{it.title}</h3>
              {it.summary && <p>{it.summary}</p>}
            </article>
          ))}
        </div>
      )}

      {items.length > 0 && <More pages={pages} />}
      {opened?.image && (
        <Modal title={opened.title} closeLabel="关闭大图" onClose={() => setOpened(null)} className="img-modal">
          <img className="img-large" src={opened.image} alt={opened.title} />
          {opened.summary && <p>{opened.summary}</p>}
        </Modal>
      )}
    </div>
  );
}

/** 智堡详情弹层。正文是 Markdown。 */
export function ResearchModal({
  target,
  onClose,
}: {
  target: { kind: 'article' | 'report'; id: string; category?: string };
  onClose: () => void;
}) {
  const { kind, id, category = 'ib' } = target;
  const { data, busy, error, retry } = useOne(`${kind}/${category}/${id}`, (signal) =>
    kind === 'article' ? research.article(id, signal) : research.report(category, id, signal),
  );
  const url = safeUrl(data?.url);

  return (
    <Modal
      title={`智堡 · ${kind === 'article' ? '文章' : '研报'}`}
      closeLabel="关闭智堡详情"
      onClose={onClose}
      bodyClass="article"
      head={
        <>
          <div className="spacer" />
          {url && (
            <a className="chip" href={url} target="_blank" rel="noreferrer noopener">
              原文 ↗
            </a>
          )}
        </>
      }
    >
      {error && <Failure text={error} busy={busy} onRetry={retry} />}
      {!data && busy && (
        <div style={{ display: 'grid', gap: 11 }}>
          <div className="skel" style={{ width: '74%', height: 20 }} />
          {[...Array(8)].map((_, i) => (
            <div key={i} className="skel" style={{ width: `${97 - (i % 3) * 9}%` }} />
          ))}
        </div>
      )}
      {data && (
        <>
          <h2>{data.title}</h2>
          <div className="meta">
            <span>{data.time ? bjFull(data.time) : ''}</span>
            <span>ID {data.id}</span>
          </div>
          <Markdown text={data.content ?? ''} />
        </>
      )}
    </Modal>
  );
}
