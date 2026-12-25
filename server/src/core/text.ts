const GRAPHEMES = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/** 前 max 个字。按长度硬切会把 emoji 切成两半，留下一个乱码，所以退到这个字的开头再切。 */
export function firstChars(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, GRAPHEMES.segment(text).containing(max)!.index || max);
}

/** 太长的截到 max 个字以内，末尾加省略号，让人看得出后面还有。 */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${firstChars(text, max).trimEnd()}…`;
}
