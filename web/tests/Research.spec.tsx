import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Research, ResearchModal } from '../src/components/Research';
import type { WisburgItem, WisburgPage } from '../src/lib/api';
import { apiError, deferred, settle, stubApi } from './support';

const item = (id: string, title: string): WisburgItem => ({ id, title, time: '2026-07-23T10:00:00+08:00' });
const page = (items: WisburgItem[], next_cursor: string | null = null): WisburgPage => ({
  items,
  next_cursor,
  has_more: next_cursor !== null,
});

const titles = () => [...document.querySelectorAll('.res-card h3')].map((el) => el.textContent);
const moreButton = () => screen.queryByRole('button', { name: /^(加载更多|加载中…)$/ }) as HTMLButtonElement | null;

describe('智堡研究', () => {
  it('翻页途中切换栏目，上一栏的下一页不会拼到新栏目里', async () => {
    const second = deferred();
    stubApi((url) => {
      if (url.pathname.endsWith('/reports/ib')) return page([item('9', '投行甲')], '2');
      return url.searchParams.get('after') ? second.promise : page([item('1', '资讯甲')], '2');
    });
    render(<Research onOpen={() => undefined} />);
    await screen.findByText('资讯甲');
    await userEvent.click(moreButton()!);
    await userEvent.click(screen.getByRole('button', { name: '投行研报' }));
    await screen.findByText('投行甲');
    await settle(() => second.resolve(page([item('2', '资讯乙')])));

    expect(titles()).toEqual(['投行甲']);
    expect(moreButton()?.disabled).toBe(false);
  });

  it('翻页追加并去重；服务端说没有下一页了，就算还带着游标，按钮也要消失', async () => {
    stubApi((url) =>
      url.searchParams.get('after')
        ? { ...page([item('1', '资讯甲'), item('2', '资讯乙')]), next_cursor: '3' }
        : page([item('1', '资讯甲')], '2'),
    );
    render(<Research onOpen={() => undefined} />);
    await screen.findByText('资讯甲');
    await userEvent.click(moreButton()!);
    await screen.findByText('资讯乙');
    expect(titles()).toEqual(['资讯甲', '资讯乙']);
    expect(moreButton()).toBeNull();
  });

  it('翻页失败后重试成功，错误提示要撤掉', async () => {
    let attempt = 0;
    stubApi((url) => {
      if (!url.searchParams.get('after')) return page([item('1', '资讯甲')], '2');
      return attempt++ === 0 ? apiError(502, '上游超时') : page([item('2', '资讯乙')]);
    });
    render(<Research onOpen={() => undefined} />);
    await screen.findByText('资讯甲');
    await userEvent.click(moreButton()!);
    expect(await screen.findByText('上游超时')).toBeTruthy();
    await userEvent.click(moreButton()!);
    await screen.findByText('资讯乙');
    expect(screen.queryByText('上游超时')).toBeNull();
  });

  it('搜索把关键词交给当前栏目，打开时带上正确的分类', async () => {
    const calls = stubApi(() => page([item('7', '苹果：维持买入')]));
    const onOpen = vi.fn();
    render(<Research onOpen={onOpen} />);
    await userEvent.click(screen.getByRole('button', { name: '企业研究' }));
    await userEvent.type(screen.getByLabelText('搜索智堡研究'), '苹果{Enter}');
    await userEvent.click(await screen.findByRole('button', { name: '打开企业研究：苹果：维持买入' }));

    expect(calls.at(-1)?.pathname).toBe('/api/research/reports/company');
    expect(calls.at(-1)?.searchParams.get('query')).toBe('苹果');
    expect(onOpen).toHaveBeenCalledWith({ kind: 'report', id: '7', category: 'company' });
  });

  it('图表能点开看大图，没有图表时说明没有，坏地址不渲染', async () => {
    stubApi((url) => {
      if (!url.pathname.endsWith('/images')) return page([]);
      return page([
        { ...item('1', '黄金库存'), image: 'https://img.example.com/1.png', summary: '库存下降' },
        { ...item('2', '坏图'), image: 'javascript:alert(1)' },
      ]);
    });
    render(<Research onOpen={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: '图表' }));
    await userEvent.click(await screen.findByRole('button', { name: '查看大图：黄金库存' }));
    expect(screen.getByRole('dialog', { name: '黄金库存' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '查看大图：坏图' })).toBeNull();
  });
});

describe('智堡详情', () => {
  const detail = (extra: object) => ({ id: '7', title: '苹果：维持买入', time: '', content: '', fields: {}, ...extra });

  it('渲染标题、列表和加粗，原文链接只接受 http 和 https', async () => {
    stubApi(() => detail({ content: '## 结论\n\n- **买入**\n- 目标价上调', url: 'javascript:alert(1)' }));
    render(<ResearchModal target={{ kind: 'report', id: '7', category: 'company' }} onClose={() => undefined} />);
    expect(await screen.findByRole('heading', { name: '结论' })).toBeTruthy();
    expect(screen.getAllByRole('listitem').map((el) => el.textContent)).toEqual(['买入', '目标价上调']);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('正常的原文链接照常显示，按 Esc 关闭', async () => {
    stubApi(() => detail({ url: 'https://research.example.com/7' }));
    const onClose = vi.fn();
    render(<ResearchModal target={{ kind: 'article', id: '7' }} onClose={onClose} />);
    expect((await screen.findByRole('link')).getAttribute('href')).toBe('https://research.example.com/7');
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('加载失败时显示原因', async () => {
    stubApi(() => apiError(410, '智堡实时连接已关闭', 'retired'));
    render(<ResearchModal target={{ kind: 'article', id: '7' }} onClose={() => undefined} />);
    expect(await screen.findByText('智堡实时连接已关闭')).toBeTruthy();
  });
});
