export interface Box {
  left: number;
  right: number;
  top: number;
}

/**
 * 从第 from 格往上（-1）或往下（1）走，该落在哪一格；没有就留在原地。
 *
 * 热力图分成好几块，每块的列数、起点都跟着屏幕宽度变，只能按画出来的位置找：
 * 先在左右有重叠的格子里挑最近的一排，免得斜着跳进隔壁那一块；都没有重叠再挑直线距离最近的。
 */
export function stepRow(boxes: Box[], from: number, dir: 1 | -1): number {
  const at = boxes[from]!;
  const ahead = boxes
    .map((box, index) => ({ index, box, dy: (box.top - at.top) * dir, dx: Math.abs(box.left - at.left) }))
    .filter(({ dy }) => dy > 1);
  const inLine = ahead.filter(({ box }) => box.left < at.right && box.right > at.left);
  const [best] = inLine.length
    ? inLine.sort((a, b) => a.dy - b.dy || a.dx - b.dx)
    : ahead.sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy));
  return best?.index ?? from;
}
