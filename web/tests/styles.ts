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
}

export const PHONE: Device = { width: 390, touch: true };
export const TABLET: Device = { width: 820, touch: true };
export const LAPTOP: Device = { width: 1366, touch: false };

/** 这段 @media 在这台设备上生不生效。只认样式表里用到的几种条件。 */
const applies = (query: string, { width, touch }: Device) =>
  query.split(',').some((part) => {
    const max = /max-width:\s*(\d+)px/.exec(part)?.[1];
    return max ? width <= Number(max) : touch && part.includes('pointer: coarse');
  });

/**
 * 给页面穿上某台设备看到的样式，之后 getComputedStyle 读到的就是真实的层叠结果。
 *
 * jsdom 不理会 @media，也没有鼠标，所以生效的几段原地拆开，不生效的去掉，
 * :hover 换成 [data-hover]，用例自己标。
 */
export function wear(device: Device): void {
  document.getElementById('worn')?.remove();
  const style = document.createElement('style');
  style.id = 'worn';
  style.textContent = stylesheet
    .replace(/@media([^{]+)\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g, (_, query: string, body: string) =>
      applies(query, device) ? body : '',
    )
    .replaceAll(':hover', '[data-hover]');
  document.head.append(style);
}
