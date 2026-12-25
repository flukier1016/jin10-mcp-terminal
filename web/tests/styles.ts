import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 去掉注释的 styles.css。vitest 把引入的样式文件当空文件，所以直接从磁盘读。 */
export const stylesheet = readFileSync(join(import.meta.dirname, '../src/styles.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

interface Device {
  width: number;
  /** 手指点的屏幕，没有悬停。 */
  touch: boolean;
  /** 系统里开了“减少动态效果”。 */
  calm?: boolean;
}

export const PHONE: Device = { width: 390, touch: true };
export const TABLET: Device = { width: 820, touch: true };
export const LAPTOP: Device = { width: 1366, touch: false };

/** 这段 @media 在这台设备上生不生效。只认样式表里用到的几种条件。 */
const applies = (query: string, { width, touch, calm }: Device) =>
  query.split(',').some((part) => {
    const max = /max-width:\s*(\d+)px/.exec(part)?.[1];
    if (max) return width <= Number(max);
    return (touch && part.includes('pointer: coarse')) || (!!calm && part.includes('prefers-reduced-motion: reduce'));
  });

/** 按逗号拆，括号里的不拆。 */
export const splitTop = (text: string) => text.split(/,(?![^(]*\))/).map((part) => part.trim());

/** 选择器的优先级，折成一个能直接比大小的数。:is、:not、:has 按里面最高的算，:where 不算。 */
function weight(selector: string): number {
  let inside = 0;
  const own = selector.replace(/:(is|not|has|where)\(((?:[^()]|\([^()]*\))*)\)/g, (_, name: string, args: string) => {
    if (name !== 'where') inside += Math.max(...splitTop(args).map(weight));
    return '';
  });
  const count = (pattern: RegExp) => own.match(pattern)?.length ?? 0;
  const [ids, classes, tags] = [/#[\w-]+/g, /\.[\w-]+|\[[^\]]*\]|:[\w-]+/g, /(?:^|[\s>+~])[a-z][\w-]*/gi].map(count);
  return inside + ids! * 10_000 + classes! * 100 + tags!;
}

/**
 * 给页面穿上某台设备看到的样式，之后 getComputedStyle 读到的就是层叠之后的结果。
 *
 * jsdom 不理会 @media，没有鼠标，叠规则时只看先后、不看优先级，还会因为一组选择器里有伪元素
 * 就作废整条。所以先替它做完：生效的几段原地拆开，:hover 换成 [data-hover]（用例自己标），
 * 成组的选择器拆成单个，再按优先级排好。
 */
export function wear(device: Device): void {
  document.getElementById('worn')?.remove();
  const style = document.createElement('style');
  style.id = 'worn';
  const flat = stylesheet
    .replace(/@media([^{]+)\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g, (_, query: string, body: string) =>
      applies(query, device) ? body : '',
    )
    .replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
    .replaceAll(':hover', '[data-hover]');
  style.textContent = [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .flatMap(([, selectors, body]) => splitTop(selectors!).map((selector) => ({ selector, body })))
    .filter(({ selector }) => !selector.includes('::'))
    .sort((a, b) => weight(a.selector) - weight(b.selector))
    .map(({ selector, body }) => `${selector}{${body}}`)
    .join('\n');
  document.head.append(style);
}
