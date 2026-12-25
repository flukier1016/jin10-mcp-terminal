import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';

let broken = true;
function Page() {
  if (broken) throw new Error('坏记录');
  return <p>正常内容</p>;
}

describe('错误边界', () => {
  beforeEach(() => {
    broken = true;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('出错时说明情况并提供重试；数据好了，重试就恢复', async () => {
    const onRetry = vi.fn();
    render(
      <ErrorBoundary onRetry={onRetry}>
        <Page />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain('出了错');
    expect(screen.queryByText(/坏记录/)).toBeNull();

    broken = false;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByText('正常内容')).toBeTruthy();
  });

  it('数据还是坏的，重试后仍停在提示上，不会崩掉', async () => {
    render(
      <ErrorBoundary onRetry={() => undefined}>
        <Page />
      </ErrorBoundary>,
    );
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
