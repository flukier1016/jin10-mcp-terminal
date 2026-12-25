import type { FlashItem, Paged } from '../types';
import { parseTime } from './format';

/** 线上的快讯不带 id，退而用原文链接，再退到时间加正文。空串要当成没有，否则所有无链接的快讯会共用一个键。 */
export const flashKey = (item: FlashItem): string => item.id || item.url || `${item.time}|${item.content}`;

/** 按键去重，保留先出现的那条。 */
export function uniqueBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

/**
 * 把推来的一批接到手上的列表前面。
 *
 * mayMiss 表示这一批和手上的可能接不上：服务端说上游断过，或者是刚连上时的回填。真的一条都不重叠，
 * 就是中间漏了一段，整个换掉；拼在一起看上去会像什么都没漏。只要有重叠就照常合并。
 */
export function joinFeed<T>(held: T[], batch: T[], keyOf: (item: T) => string, mayMiss: boolean) {
  const seen = new Set(held.map(keyOf));
  const fresh = batch.filter((item) => !seen.has(keyOf(item)));
  const broken = mayMiss && held.length > 0 && fresh.length > 0 && fresh.length === batch.length;
  return { items: broken ? fresh : [...fresh, ...held], fresh, broken };
}

/** 拿最后一条的时间（毫秒）当翻页游标。时间认不出来就往前找，都认不出来就不带，不能把 NaN 发出去。 */
export function timeCursor(items: Array<{ time: string }>): string | undefined {
  const last = items.map((item) => parseTime(item.time)).filter(Number.isFinite).at(-1);
  return last === undefined ? undefined : String(last);
}

/**
 * 下一页从哪里接着翻；null 表示到底了。
 * 服务端可能说还有更多却不给游标，这时用最后一条的时间接着翻；算出来和这次用的一样，说明没有更早的了。
 */
export function nextCursor(page: Paged<{ time: string }>, current?: string): string | null {
  if (page.has_more === false) return null;
  const next = page.next_cursor == null ? timeCursor(page.items ?? []) : String(page.next_cursor);
  return next === undefined || next === current ? null : next;
}

/** 按关键词切开正文，奇数位是命中的片段。不分大小写，命中的部分保留原文写法。 */
export function splitMatches(text: string, keyword: string): string[] {
  if (!keyword) return [text];
  const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${literal})`, 'gi'));
}
