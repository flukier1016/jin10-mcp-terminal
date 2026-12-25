import { parseTime } from './time.js';
import type { FlashItem } from '../types.js';

/**
 * 快讯去重键：线上不返回 id，退化用 url；url 也为空时用时间加正文。
 * 空字符串要当成“没有”，否则所有 url 为空的快讯会共用一个键，只剩一条。
 */
export function flashKey(item: FlashItem): string {
  return item.id || item.url || `${item.time}|${item.content.slice(0, 40)}`;
}

/** 新条目并进缓冲区，按时间从新到旧排好，只留最近 max 条。时间认不出来的排在最后。 */
export function mergeLatest<T extends { time: string }>(buffer: T[], fresh: T[], max: number): void {
  const stamp = new Map([...fresh, ...buffer].map((item) => [item, parseTime(item.time) || 0]));
  const merged = [...stamp.keys()].sort((a, b) => stamp.get(b)! - stamp.get(a)!);
  buffer.splice(0, buffer.length, ...merged.slice(0, max));
}
