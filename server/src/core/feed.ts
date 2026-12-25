import { parseTime } from './time.js';
import type { FlashItem } from '../types.js';

/**
 * 快讯去重键：线上不返回 id，退化用 url；url 也为空时用时间加正文。
 * 空字符串要当成“没有”，否则所有 url 为空的快讯会共用一个键，只剩一条。
 */
export function flashKey(item: FlashItem): string {
  return item.id || item.url || `${item.time}|${item.content}`;
}

/** 新条目并进缓冲区，按时间从新到旧排好，只留最近 max 条。时间认不出来的排在最后。 */
export function mergeLatest<T extends { time: string }>(buffer: T[], fresh: T[], max: number): void {
  const stamp = new Map([...fresh, ...buffer].map((item) => [item, parseTime(item.time) || 0]));
  const merged = [...stamp.keys()].sort((a, b) => stamp.get(b)! - stamp.get(a)!);
  buffer.splice(0, buffer.length, ...merged.slice(0, max));
}

/** 缓冲区里 `since` 之后连续的那一段。更早的可能隔着断档，接在一起给人看，就像中间什么都没发生。 */
export function unbroken<T extends { time: string }>(buffer: readonly T[], since: number): T[] {
  return buffer.filter((item) => !(parseTime(item.time) < since));
}

/**
 * 从缓冲区里翻出某个时间之前的一页，翻得到就不必花额度去问上游。
 *
 * `before` 是上一页最后一条的毫秒时间戳。同一秒可能有好几条，所以边界那一秒整秒重给一遍，
 * 由前端按编号去重，宁可重复也不漏。比 `since` 更早的内容可能缺了一段，不能拿来充数。
 * 翻不出新内容时返回 null。
 */
export function pageBefore<T extends { time: string }>(
  buffer: readonly T[],
  before: number,
  since: number,
  size: number,
): { items: T[]; next: number } | null {
  const stamps = buffer.map((item) => parseTime(item.time));
  const start = stamps.findIndex((at) => at <= before);
  if (start === -1) return null;
  let end = start;
  while (end < buffer.length && stamps[end]! >= since && (end - start < size || stamps[end]! >= before)) end++;
  const next = stamps[end - 1];
  return end > start && next! < before ? { items: buffer.slice(start, end), next: next! } : null;
}
