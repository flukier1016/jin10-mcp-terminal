import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArticleModal } from '../src/components/ArticleModal';
import type { NewsDetail } from '../src/types';
import { NOW, apiError, news, stubApi } from './support';

const detail = (extra: Partial<NewsDetail> = {}): NewsDetail => ({ ...news('42', '早盘综述'), content: '', ...extra });
const show = (onClose = () => undefined as void) => render(<ArticleModal id="42" onClose={onClose} />);

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));

describe('资讯详情', () => {
  it('按段落渲染正文，时间按北京时间显示', async () => {
    stubApi(() =>
      detail({ time: '2026-07-23 09:05:00', introduction: '导语', content: '第一段\n\n第二段 <https://a.example.com/x>' }),
    );
    show();
    expect(await screen.findByRole('heading', { name: '早盘综述' })).toBeTruthy();
    expect([...document.querySelectorAll('.modal-body p')].map((p) => p.textContent)).toEqual([
      '第一段',
      '第二段  (https://a.example.com/x)',
    ]);
    expect(screen.getByText('07/23 09:05:00')).toBeTruthy();
    expect(screen.getByText('导语')).toBeTruthy();
  });

  it.each([
    ['https://xnews.example.com/42', 'https://xnews.example.com/42'],
    ['javascript:alert(document.domain)', undefined],
    ['', undefined],
  ])('原文链接 %s 的处理', async (url, href) => {
    stubApi(() => detail({ url }));
    show();
    await screen.findByRole('heading', { name: '早盘综述' });
    expect(screen.queryByRole('link')?.getAttribute('href')).toBe(href);
  });

  it('加载失败显示原因；点遮罩、关闭按钮或 Esc 都能关', async () => {
    stubApi(() => apiError(504, '数据源响应超时，请稍后再试', 'timeout'));
    const onClose = vi.fn();
    show(onClose);
    expect(await screen.findByText('数据源响应超时，请稍后再试')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '关闭资讯详情' }));
    await userEvent.click(document.querySelector('.overlay')!);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(3);
    await userEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('输入法选字时按 Esc，弹窗不关', async () => {
    stubApi(() => detail({ content: '正文' }));
    const onClose = vi.fn();
    show(onClose);
    await screen.findByRole('heading', { name: '早盘综述' });
    screen.getByRole('dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('在正文里按下、到遮罩上松开，弹窗不关', async () => {
    stubApi(() => detail({ content: '可以选中的一段' }));
    const onClose = vi.fn();
    show(onClose);
    const body = await screen.findByText('可以选中的一段');
    const overlay = document.querySelector('.overlay')!;
    body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
  });
});
