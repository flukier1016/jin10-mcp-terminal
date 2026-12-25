import { splitTop, stylesheet } from './styles';

/**
 * jsdom 不会真的上色，这里照 styles.css 自己算：读出规则和主题变量，
 * 把半透明的颜色一层层叠好，再按 WCAG 的公式求两种颜色的对比度。
 */
export interface Look {
  theme: 'dark' | 'light';
  scheme: 'cn' | 'western';
}

export const LOOKS: Look[] = [
  { theme: 'dark', scheme: 'cn' },
  { theme: 'dark', scheme: 'western' },
  { theme: 'light', scheme: 'cn' },
  { theme: 'light', scheme: 'western' },
];

type Rgba = [r: number, g: number, b: number, a: number];
type Declarations = Record<string, string>;

/** 选择器 → 声明，同一个选择器后写的盖掉先写的。@media 里的不算。 */
const rules = new Map<string, Declarations>();
const plain = stylesheet.replace(/@[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
for (const [, selectors, body] of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const declared = Object.fromEntries(
    body!.split(';').flatMap((line) => {
      const colon = line.indexOf(':');
      return colon < 0 ? [] : [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()]];
    }),
  ) as Declarations;
  for (const selector of splitTop(selectors!)) rules.set(selector, { ...rules.get(selector), ...declared });
}

function variables({ theme, scheme }: Look): Declarations {
  const light = theme === 'light' ? `[data-theme='light']` : '';
  const western = scheme === 'western' ? `[data-scheme='western']` : '';
  return {
    ...rules.get(':root'),
    ...rules.get(`:root${light}`),
    ...rules.get(`:root${western}`),
    ...rules.get(`:root${light}${western}`),
  };
}

function parse(value: string, vars: Declarations): Rgba {
  if (value === 'transparent') return [0, 0, 0, 0];
  const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
  if (name) {
    if (!vars[name]) throw new Error(`样式里没有 ${name}`);
    return parse(vars[name], vars);
  }
  const hex = /^#([\da-f]{6})([\da-f]{2})?$/i.exec(value);
  if (hex) {
    const rgb = [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16));
    return [...rgb, hex[2] ? parseInt(hex[2], 16) / 255 : 1] as Rgba;
  }
  const rgba = /^rgba?\(([^)]+)\)$/.exec(value);
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1]!.split(',').map(Number);
    return [r!, g!, b!, a];
  }
  const mix = /^color-mix\(in srgb,\s*(.+)\)$/.exec(value);
  if (mix) {
    const [first, second] = splitTop(mix[1]!);
    const [, color, percent] = /^(.+?)\s+([\d.]+)%$/.exec(first!)!;
    const p = Number(percent) / 100;
    const a = parse(color!, vars);
    const b = parse(second!, vars);
    const alpha = a[3] * p + b[3] * (1 - p);
    const channel = (i: number) => (alpha ? (a[i]! * a[3] * p + b[i]! * b[3] * (1 - p)) / alpha : 0);
    return [channel(0), channel(1), channel(2), alpha];
  }
  throw new Error(`认不出的颜色：${value}`);
}

const over = (top: Rgba, below: Rgba): Rgba =>
  [0, 1, 2].map((i) => top[i]! * top[3] + below[i]! * (1 - top[3])).concat(1) as Rgba;

function luminance(color: Rgba): number {
  const [r, g, b] = color.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** 渐变底色上某一处的颜色，share 是离起点那一头的占比；可以直接当一层底色用。 */
export function along(selector: string, share: number): string {
  const [, from, to] = splitTop(/^linear-gradient\((.+)\)$/.exec(rules.get(selector)!.background!)![1]!);
  return `color-mix(in srgb, ${from} ${share}%, ${to})`;
}

/**
 * 某种颜色画在一层层底色上之后，和最上面那层底色的对比度。
 * 颜色可以写成 CSS 值，也可以写“选择器 属性”，从样式表里取。
 */
export function contrast(look: Look, ink: string, ...layers: string[]): number {
  const vars = variables(look);
  const read = (source: string): Rgba => {
    const [, selector, property] = /^(.*\S)\s+(color|background|border|border-color)$/.exec(source) ?? [];
    if (!selector || !property) return parse(source, vars);
    const rule = rules.get(selector);
    const value = rule?.[property];
    if (!value) throw new Error(`样式里没有 ${source}`);
    const color = parse(property === 'border' ? value.replace(/^\S+\s+\S+\s+/, '') : value, vars);
    // 用整体透明度压暗的字，算的时候也要跟着压暗
    return [color[0], color[1], color[2], color[3] * Number(rule.opacity ?? 1)];
  };
  const ground = ['var(--bg)', ...layers].map(read).reduce((below, layer) => over(layer, below));
  const [a, b] = [luminance(over(read(ink), ground)), luminance(ground)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
