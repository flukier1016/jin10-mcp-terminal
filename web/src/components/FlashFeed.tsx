import { useMemo, useRef, useState } from 'react';
import type { FlashItem } from '../types';
import { api } from '../lib/api';
import { flashKey, splitMatches, uniqueBy } from '../lib/feed';
import { ago, bjDay, bjHM, parseTime } from '../lib/format';
import { safeUrl } from '../lib/links';
import { useFeed, usePages } from '../lib/usePages';
import { Failure } from './Failure';
import { More } from './More';

const HOT = ['黄金', '原油', '美联储', '日元', '通胀', '非农', '日本央行', '欧佩克'];
const DAY = 86_400_000;

interface Props {
  live: FlashItem[];
  fresh: Set<string>;
  now: number;
  /** 断过几次档。变了就是换了一条列表，翻出来的旧页和游标都作废。 */
  gaps?: number;
}

/** 高亮命中的关键词，让搜索结果一眼能看出为什么被匹配。 */
const highlight = (text: string, kw: string) =>
  splitMatches(text, kw).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));

/** 钟点下面写的：一天以内是多久以前，再早就写日期。这一列很窄，去年以前的把年份单放一行。 */
const since = (at: number, now: number): string[] =>
  now - at < DAY ? [ago(at, now)] : bjDay(at, now).split(/(?=\d\d\/\d\d$)/);

export function FlashFeed({ live, fresh, now, gaps = 0 }: Props) {
  const [kw, setKw] = useState('');
  const [query, setQuery] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLInputElement>(null);

  // 搜索：search_flash 一次最多 150 条且不支持翻页
  const search = usePages<FlashItem>(
    query,
    async (_, signal) => ({ items: (await api.searchFlash(query, signal)).items ?? [], next: null }),
    query !== '',
  );
  const feed = useFeed(live, gaps, flashKey, api.flash);
  const { busy, error, stale, turning, retry } = query ? search : feed;
  const found = useMemo(() => uniqueBy(search.items, flashKey), [search.items]);
  const items = query ? found : feed.items;

  const submit = (v: string) => {
    const word = v.trim();
    setKw(v);
    setQuery(word);
    // 词没换，就是让它再搜一次
    if (word && word === query) search.reload();
    bodyRef.current?.scrollTo({ top: 0 });
  };

  return (
    <section className="panel" style={{ flex: 1 }}>
      <div className="panel-head">
        <span className="panel-title">7×24 快讯</span>
        <div className="search" style={{ flex: 1, marginLeft: 8 }}>
          <span style={{ color: 'var(--fg-mute)', fontSize: 12 }} aria-hidden="true">
            ⌕
          </span>
          <input
            ref={boxRef}
            value={kw}
            aria-label="搜索快讯"
            placeholder="搜索快讯…"
            onChange={(e) => {
              setKw(e.target.value);
              // 手动删空和点 × 一样，回到实时列表；不然 × 没了，结果还停在上一次搜索
              if (!e.target.value.trim() && query) setQuery('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit(kw);
            }}
          />
          {kw && (
            <button
              type="button"
              className="close"
              onClick={() => {
                submit('');
                boxRef.current?.focus();
              }}
              aria-label="清空快讯搜索"
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div className="kw-row" role="group" aria-label="热词">
        {HOT.map((h) => (
          <button
            key={h}
            type="button"
            className={`kw${query === h ? ' on' : ''}`}
            aria-pressed={query === h}
            onClick={() => submit(query === h ? '' : h)}
          >
            {h}
          </button>
        ))}
      </div>

      {error && !turning && <Failure text={error} busy={busy} onRetry={retry} />}

      <div className="panel-body" ref={bodyRef} aria-busy={stale}>
        {query && !busy && !error && (
          <div style={{ padding: '7px 13px', fontSize: 11, color: 'var(--fg-mute)', fontFamily: 'var(--mono)' }}>
            “{query}”命中 {items.length} 条{items.length >= 150 ? '（上限 150）' : ''}
          </div>
        )}

        {busy && !items.length && (
          <div style={{ padding: 13, display: 'grid', gap: 9 }}>
            {[...Array(6)].map((_, i) => (
              <div key={i} className="skel" style={{ width: `${92 - i * 6}%` }} />
            ))}
          </div>
        )}

        {!busy && !error && !items.length && (
          <div className="empty">{query ? '没有匹配的快讯' : '等待快讯推送…'}</div>
        )}

        {items.map((it) => {
          const k = flashKey(it);
          const url = safeUrl(it.url);
          return (
            <article key={k} className={`flash-item${!query && fresh.has(k) ? ' fresh' : ''}`}>
              <div className="flash-time">
                {bjHM(it.time)}
                {since(parseTime(it.time), now).map((line) => (
                  <div key={line} className="flash-ago">
                    {line}
                  </div>
                ))}
              </div>
              <div>
                <div className="flash-text">{highlight(it.content, query)}</div>
                {url && (
                  <a className="flash-link" href={url} target="_blank" rel="noreferrer noopener">
                    原文 ↗
                  </a>
                )}
              </div>
            </article>
          );
        })}

        {!query && items.length > 0 && (
          <More pages={feed} label="加载更早快讯" end="没有更早的内容了" />
        )}
      </div>
    </section>
  );
}
