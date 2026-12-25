import { safeUrl } from './links';

export type Inline = string | { tag: 'strong' | 'em' | 'code'; body: Inline[] } | { href: string; body: Inline[] };

export interface ListItem {
  /** 原文写的编号，没有就是圆点。 */
  number?: number;
  text: string;
  /** 缩进在这一条下面的内容。 */
  blocks: Block[];
}

export type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'text'; text: string }
  | { type: 'list'; items: ListItem[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; head?: string[]; rows: string[][] };

/**
 * 研报里“-0.3% 环比”“2.5% 是预期”“+0.2%”“>3.5%”常常打头，丢一个字意思就反了。
 * 所以符号后面有空格才算标记，判断和去掉用同一条正则；认不准的一律当普通文字，原样留着。
 */
const ITEM = /^(\s*)(?:[-*]\s+|•\s*|(\d{1,3})[.)]\s+)(\S.*)$/;
/** 两个以上的井号后面没空格也算标题，“#1 供应商”不算。 */
const HEADING = /^\s*(#{2,}|#(?=\s))\s*(\S.*)$/;
/** “>3.5%”“>=2 次”“> -0.5%”是大于号；进了引用以后每行打头的第一个 > 都是标记。 */
const QUOTE = /^\s*>(?!=|[-+−]?\d|\s*[-+−]?[\d.]+\s*%)/;
const QUOTE_MARK = /^\s*>\s?(?:>(?!=|[-+−]?\d|\s*[-+−]?[\d.]+\s*%)\s?)*/;
/** 空行、分隔线和只剩符号的行都只用来分段。 */
const BREAK = /^[-*_=#>•\s]*$|^\s*[`~]{3,}\w*$/;

const isRuler = (line = '') => /^[\s|:-]+$/.test(line) && line.includes('|') && line.includes('-');

function kindOf(line: string, next?: string): Block['type'] | 'break' {
  if (BREAK.test(line)) return 'break';
  if (HEADING.test(line)) return 'heading';
  if (ITEM.test(line)) return 'list';
  if (QUOTE.test(line)) return 'quote';
  return /^\s*\|.*\|$/.test(line) || (line.includes('|') && isRuler(next)) ? 'table' : 'text';
}

const cells = (row: string) =>
  row
    .trim()
    .replaceAll('\\|', '\0')
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.replaceAll('\0', '|').trim());

/** 逐行认，不按空行切块：上游常常标题下一行就是正文，列表和段落也混在一起。 */
export function parseMarkdown(raw: string): Block[] {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .replaceAll('\t', '    ')
    .replace(/(\S)[^\S\n]{2,}/g, '$1 ')
    .split('\n')
    .map((line) => line.trimEnd());
  // 连着几个空行只留一个
  return blocksOf(lines.filter((line, i) => line || lines[i - 1]));
}

function blocksOf(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let at = 0;
  /** 拿走这一行，和后面连着的、符合条件的几行。 */
  const take = (fits: (line: string, next?: string) => boolean) => {
    const from = at++;
    while (at < lines.length && fits(lines[at]!, lines[at + 1])) at++;
    return lines.slice(from, at);
  };

  while (at < lines.length) {
    const line = lines[at]!;
    switch (kindOf(line, lines[at + 1])) {
      case 'break':
        at++;
        break;
      case 'heading': {
        const [, marks, text] = HEADING.exec(line)!;
        blocks.push({ type: 'heading', level: marks!.length, text: text!.replace(/ #+$/, '') });
        at++;
        break;
      }
      case 'list': {
        const [, indent, number, text] = ITEM.exec(line)!;
        const deeper = (l = '') => l.search(/\S/) > indent!.length;
        const inner = blocksOf(take((l, next) => deeper(l) || (!l && deeper(next))).slice(1));
        // 紧跟着的文字是同一条里没写完的话
        const more = inner[0]?.type === 'text' ? inner.shift() : undefined;
        const item: ListItem = {
          number: number === undefined ? undefined : Number(number),
          text: more?.type === 'text' ? `${text}\n${more.text}` : text!,
          blocks: inner,
        };
        const last = blocks.at(-1);
        const same = last?.type === 'list' && (last.items[0]!.number === undefined) === (number === undefined);
        if (same) last.items.push(item);
        else blocks.push({ type: 'list', items: [item] });
        break;
      }
      case 'quote':
        blocks.push({
          type: 'quote',
          blocks: blocksOf(take((l) => QUOTE_MARK.test(l)).map((l) => l.replace(QUOTE_MARK, ''))),
        });
        break;
      case 'table': {
        const rows = take((l) => l.includes('|'));
        // 表头下面那行横线只在头两行里找，后面的“| - | - |”是没有数据
        const ruler = rows.slice(0, 2).findIndex(isRuler);
        const body = rows.filter((_, i) => i !== ruler).map(cells);
        const head = ruler === 1 ? body.shift() : undefined;
        if (head || body.length) blocks.push({ type: 'table', head, rows: body });
        break;
      }
      default:
        blocks.push({
          type: 'text',
          text: take((l, next) => kindOf(l, next) === 'text')
            .map((l) => l.trim())
            .join('\n'),
        });
    }
  }
  return blocks;
}

const MARK = new RegExp(
  [
    /\\(?<raw>[!-/:-@[-`{-~])/,
    /(?<tick>`+)(?<code>[^`]+)\k<tick>/,
    /!?\[(?<label>(?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?(?<url>(?:[^\s()<>]|\([^\s()]*\))+)>?(?:\s+"[^"]*")?\s*\)/,
    /<(?<auto>https?:\/\/[^\s<>]+)>/,
    /(?<bare>https?:\/\/[!-;=?-~]+)/,
    /(?<br><br\s*\/?>)/,
    // 夹在数字中间的星号是乘方（10**6），夹在字母中间的下划线是名字（net_income），都不是标记
    /(?<plain>\d\*{2,}(?=\d)|\w_+(?=\w)|`+)/,
    /(?<mark>\*{2,}(?!\*)|__)(?<strong>[^]*?(?:\D|\d(?!\k<mark>\d)))\k<mark>/,
    /(?<star>[*_])(?<em>[^\s*_](?:[^*_\n]*[^\s*_])?)\k<star>(?![\w*])/,
    // 落单的多半是摘要在半截被截断，去掉
    /\*{2,}/,
  ]
    .map((r) => r.source)
    .join('|'),
  'gi',
);

/** 单个星号和下划线只有前面是空白或这些标点才当强调，“5*3*2”不算。 */
const BEFORE_EM = /[\s(（“‘"'「『【《：:，,。；;、]/;

/** 认出行内的几种标记。认错会改掉数字的，宁可把标记原样露出来。 */
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  const mark = new RegExp(MARK);
  for (let m = mark.exec(text); m; m = mark.exec(text)) {
    out.push(text.slice(at, m.index));
    const g = m.groups!;
    const [before, after] = [text[m.index - 1] ?? '', text[mark.lastIndex] ?? ''];
    /** 只越过开头这几个字，后面的重新认。 */
    const skip = (literal: string) => {
      out.push(literal);
      mark.lastIndex = m.index + literal.length;
    };
    if (g.raw || g.plain) out.push(g.raw ?? g.plain!);
    else if (g.code) out.push({ tag: 'code', body: [g.code.trim()] });
    else if (g.url) {
      const href = safeUrl(g.url);
      const label = inline(g.label || (m[0].startsWith('!') ? '图片' : g.url));
      // 链接里不能再套链接，只留文字
      out.push(...(href ? [{ href, body: [textOf(label)] }] : label));
    } else if (g.auto || g.bare) {
      const url = g.auto ?? trimUrl(g.bare!);
      const href = safeUrl(url);
      out.push(href ? { href, body: [url] } : url);
      if (g.bare) mark.lastIndex = m.index + url.length;
    } else if (g.br) out.push('\n');
    else if (g.strong) {
      if (g.mark === '__' && /\w/.test(before + after)) skip(g.mark);
      else out.push({ tag: 'strong', body: inline(g.strong) });
    } else if (g.em) {
      if (before && !BEFORE_EM.test(before)) skip(g.star!);
      else out.push({ tag: 'em', body: inline(g.em) });
    }
    at = mark.lastIndex;
  }
  out.push(text.slice(at));
  return out.filter(Boolean);
}

/** 网址后面跟着的标点不算网址；括号要看是不是网址自己的，像 /wiki/Gold_(metal)。 */
function trimUrl(url: string): string {
  let extra = url.split(')').length - url.split('(').length;
  let end = url.length;
  for (; end; end--) {
    if (url[end - 1] === ')' && extra > 0) extra--;
    else if (!/[.,;:!?'"*_~|\]}]/.test(url[end - 1]!)) break;
  }
  return url.slice(0, end);
}

const bare = (text: string): string => textOf(inline(text));
const textOf = (parts: Inline[]): string =>
  parts.map((part) => (typeof part === 'string' ? part : textOf(part.body))).join('');

/** 卡片上只有几行字，去掉标记，内容和数字照原样。 */
export function plainText(raw: string): string {
  return flat(parseMarkdown(raw));
}

function flat(blocks: Block[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case 'list':
          return block.items
            .map(({ number, text, blocks: inner }) => {
              const line = `${number === undefined ? '•' : `${number}.`} ${bare(text)}`;
              return inner.length ? `${line}\n${flat(inner)}` : line;
            })
            .join('\n');
        case 'quote':
          return flat(block.blocks);
        case 'table':
          return [block.head ?? [], ...block.rows].map((row) => row.map(bare).join(' ')).join('\n');
        default:
          return bare(block.text);
      }
    })
    .join('\n\n');
}
