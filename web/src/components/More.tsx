import type { usePages } from '../lib/usePages';
import { Failure } from './Failure';

interface Props {
  pages: Pick<ReturnType<typeof usePages>, 'busy' | 'error' | 'turning' | 'next' | 'load' | 'retry'>;
  /** 一页都没翻过时从哪里往下翻，首屏由实时推送给出的列表才用得上。 */
  from?: string;
  label?: string;
  /** 翻到底时说什么。 */
  end?: string;
}

/** 列表最底下那一截。没取到就在按钮旁边说，不放到顶上：翻了几页以后，那里早在屏幕外了。 */
export function More({ pages, from, label = '加载更多', end = '没有更多了' }: Props) {
  const { busy, error, turning, next, load, retry } = pages;
  if (next === null) return <div className="empty">{end}</div>;
  return (
    <>
      {error && turning && <Failure text={error} busy={busy} onRetry={retry} />}
      <button type="button" className="more" onClick={() => load(next ?? from)} disabled={busy}>
        {busy && turning ? '加载中…' : label}
      </button>
    </>
  );
}
