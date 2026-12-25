import { useMemo, useState } from 'react';
import type { NewsItem } from '../types';
import { api } from '../lib/api';
import { nextCursor, timeCursor, uniqueBy } from '../lib/feed';
import { bjFull } from '../lib/format';
import { usePages } from '../lib/usePages';
import { Failure } from './Failure';

interface Props {
  live: NewsItem[];
  onOpen: (id: string) => void;
  /** 断过几次档。变了就是换了一条列表，翻出来的旧页和游标都作废。 */
  gaps?: number;
}

export function NewsPanel({ live, onOpen, gaps = 0 }: Props) {
  const [kw, setKw] = useState('');
  const [query, setQuery] = useState('');

  const search = usePages<NewsItem>(
    query,
    async (cursor, signal) => {
      const page = await api.searchNews(query, cursor, signal);
      // 搜索只认服务端给的游标，没给就是没有下一页
      const next = page.has_more === false || page.next_cursor == null ? null : String(page.next_cursor);
      return { items: page.items ?? [], next };
    },
    query !== '',
  );
  // 首屏由实时推送给出，这里只管更早的部分
  const older = usePages<NewsItem>(
    `live${gaps}`,
    async (cursor, signal) => {
      const page = await api.news(cursor, signal);
      return { items: page.items ?? [], next: nextCursor(page, cursor) };
    },
    false,
  );
  const { busy, error, next, stale, load, retry } = query ? search : older;
  const items = useMemo(
    () => uniqueBy(query ? search.items : [...live, ...older.items], (n) => n.id),
    [query, search.items, live, older.items],
  );

  const submit = () => {
    const word = kw.trim();
    setQuery(word);
    // 词没换，就是让它再搜一次
    if (word && word === query) search.reload();
  };

  return (
    <>
      <div className="kw-row" style={{ paddingTop: 9, paddingBottom: 9 }}>
        <div className="search" style={{ flex: 1 }}>
          <span style={{ color: 'var(--fg-mute)', fontSize: 12 }} aria-hidden="true">
            ⌕
          </span>
          <input
            value={kw}
            aria-label="搜索深度资讯"
            placeholder="搜索文章…"
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
            }}
          />
          {kw && (
            <button
              type="button"
              className="close"
              aria-label="清空资讯搜索"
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

      {error && <Failure text={error} busy={busy} onRetry={retry} />}

      <div className="panel-body" aria-busy={stale}>
        {busy && !items.length && (
          <div style={{ padding: 14, display: 'grid', gap: 10 }}>
            {[...Array(4)].map((_, i) => (
              <div key={i} style={{ display: 'grid', gap: 6 }}>
                <div className="skel" style={{ width: '82%', height: 13 }} />
                <div className="skel" style={{ width: '96%' }} />
              </div>
            ))}
          </div>
        )}

        {!busy && !error && !items.length && (
          <div className="empty">{query ? '没有匹配的文章' : '等待资讯…'}</div>
        )}

        {items.map((n) => (
          <article
            key={n.id}
            className="news-item"
            onClick={() => onOpen(n.id)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return;
              event.preventDefault();
              onOpen(n.id);
            }}
            role="button"
            tabIndex={0}
            aria-label={`打开资讯：${n.title}`}
          >
            <div className="news-title">{n.title}</div>
            {n.introduction && <div className="news-intro">{n.introduction}</div>}
            <div className="news-meta">{bjFull(n.time)}</div>
          </article>
        ))}

        {items.length > 0 &&
          (next === null ? (
            <div className="empty">没有更早的内容了</div>
          ) : (
            <button className="more" onClick={() => load(next ?? timeCursor(live))} disabled={busy}>
              {busy ? '加载中…' : '加载更多'}
            </button>
          ))}
      </div>
    </>
  );
}
