import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Sidebar } from '../src/components/Sidebar';

describe('研究入口', () => {
  const entry = (wisburgOn: boolean) => {
    render(<Sidebar view="terminal" onView={() => undefined} wisburgOn={wisburgOn} />);
    return screen.getByRole<HTMLButtonElement>('button', { name: '研究' });
  };

  it('智堡开着就能进，提示说里面有什么，不说连接已关闭', () => {
    const { disabled, title } = entry(true);
    expect([disabled, title]).toEqual([false, '智堡研究：研报、文章、纪要和图表']);
  });

  it('智堡关着进不去，提示说清楚原因和去哪看历史内容', () => {
    const { disabled, title } = entry(false);
    expect([disabled, title]).toEqual([true, '智堡实时连接已关闭；历史缓存请使用矩阵']);
  });
});
