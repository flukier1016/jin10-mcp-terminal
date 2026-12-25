import { describe, expect, it } from 'vitest';
import { stepRow } from '../src/lib/grid';

const cell = (left: number, top: number) => ({ left, right: left + 90, top });

/**
 * 和总览里一样，两块并排，下面还有一块：
 *
 *   0 1 2    5 6
 *   3 4      7
 *   8 9 10
 */
const boxes = [
  cell(0, 0),
  cell(100, 0),
  cell(200, 0),
  cell(0, 60),
  cell(100, 60),
  cell(400, 0),
  cell(500, 0),
  cell(400, 60),
  cell(0, 200),
  cell(100, 200),
  cell(200, 200),
];
const down = (from: number) => stepRow(boxes, from, 1);
const up = (from: number) => stepRow(boxes, from, -1);

describe('方向键在格子之间上下走', () => {
  it('落在正下方、正上方的那一格', () => {
    expect(down(1)).toBe(4);
    expect(up(4)).toBe(1);
    expect(down(5)).toBe(7);
  });

  it('下一排比较短，就跳过空的，落到同一列更下面那一块', () => {
    expect(down(2)).toBe(10);
    expect(up(10)).toBe(2);
  });

  it('走出这一块，接着到下面那一块，不斜着跳进隔壁', () => {
    expect(down(3)).toBe(8);
    expect(up(8)).toBe(3);
  });

  it('同一列没有格子了，去最近的一格；再没有就停住', () => {
    expect(down(7)).toBe(10);
    expect(down(8)).toBe(8);
    expect(up(0)).toBe(0);
  });
});
