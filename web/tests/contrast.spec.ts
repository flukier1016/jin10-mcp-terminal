import { describe, expect, it } from 'vitest';
import { LOOKS, along, contrast } from './contrast';

const PANEL = 'var(--panel)';

/** 字的颜色，后面依次是它底下的每一层。 */
const TEXT: [ink: string, ...layers: string[]][] = [
  ['var(--body-fg)', PANEL],
  ['var(--fg-dim)', PANEL],
  ['var(--fg-mute)', PANEL],
  ['var(--fg-mute)', PANEL, 'var(--inset)'],
  ['var(--fg-mute)'],
  ['var(--flat)', PANEL],
  ['var(--up)', PANEL],
  ['var(--down)', PANEL],
  ['var(--violet)', PANEL, 'var(--violet-dim)'],
  ['.chart-note color', PANEL, '.chart-note background'],
  // “N 个超时未计入”
  ['var(--gold-ink)', PANEL],
  // 自选里太久没更新的那一行，选中时底下还有一层金色
  ['.wl-age color', PANEL],
  ['.wl-age color', PANEL, 'var(--gold-dim)'],
  ['.chip color', '.chip background'],
  ['.chip.on color', '.chip.on background'],
  ['.rail-btn.on color', '.rail-btn.on background'],
  ['.live.demo color', '.live.demo background'],
  ['.live.wait color', '.live.wait background'],
  ['.kw.on color', PANEL, '.kw.on background'],
  ['.wb-facet.on color', PANEL, '.wb-facet.on background'],
  ['.flash-text mark color', PANEL, '.flash-text mark background'],
  ['.code-cell b color', PANEL, '.code-cell.on background'],
  ['.tl-badge.jin10 color', PANEL, '.tl-badge.jin10 background'],
  ['.tag.bull color', PANEL, '.tag.bull background'],
  ['.tag.bear color', PANEL, '.tag.bear background'],
  ['.err color', PANEL, '.err background'],
  ['.export-item em.failed color', 'var(--panel-solid)', '.export-item:hover background'],
  ['.article a color', PANEL],
  ['var(--body-fg)', PANEL, '.article code background'],
  ['.stars color', PANEL],
  ['.cal-row.done color', PANEL],
  ['.cal-row.done .cal-val.actual color', PANEL],
  ['.cal-day color', PANEL, '.cal-day background'],
  // 标志的底是渐变，字占中间一半，两头最多碰到四分之一处
  ['.brand-mark color', along('.brand-mark', 75)],
  ['.brand-mark color', along('.brand-mark', 25)],
  ['.brand-mark.wisburg color', along('.brand-mark.wisburg', 75)],
  ['.brand-mark.wisburg color', along('.brand-mark.wisburg', 25)],
];

/** 边的颜色，后面依次是它外面的每一层。 */
const EDGES: [ink: string, ...layers: string[]][] = [
  ['.search border', PANEL],
  ['.chip border'],
  ['.chip.on border-color'],
  ['.rail-btn.on border-color'],
  ['.more border', PANEL],
  ['.err > button border', PANEL, '.err background'],
  ['.kw.on border-color', PANEL],
  ['.wb-facet.on border-color', PANEL],
  ['.code-cell border', PANEL],
  ['.code-cell.on border-color', PANEL],
  ['.matrix-cell border', PANEL],
  ['.matrix-submit border', PANEL, '.search background'],
  ['.matrix-chips button border', PANEL],
  ['.matrix-tags button border', PANEL],
  // 键盘焦点框
  ['var(--gold)'],
  ['var(--gold)', PANEL],
];

describe.each(LOOKS)('$theme / $scheme 的对比度', (look) => {
  it.each(TEXT)('字至少 4.5：%s', (ink, ...layers) => {
    expect(contrast(look, ink, ...layers)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(EDGES)('按钮、输入框和选中状态的边至少 3：%s', (ink, ...layers) => {
    expect(contrast(look, ink, ...layers)).toBeGreaterThanOrEqual(3);
  });
});
