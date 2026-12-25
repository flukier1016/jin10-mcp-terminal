import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { NewsPanel } from '../src/components/NewsPanel';
import type { NewsItem, Paged } from '../src/types';
import { apiError, deferred, news, settle, stubApi } from './support';

const page = (items: NewsItem[], extra: Partial<Paged<NewsItem>> = {}): Paged<NewsItem> => ({
  items,
  next_cursor: null,
  has_more: true,
  ...extra,
});

const show = (live: NewsItem[], onOpen: (id: string) => void = () => undefined) =>
  render(<NewsPanel live={live} onOpen={onOpen} />);

const search = async (keyword: string) => {
  const box = screen.getByLabelText('搜索深度资讯');
  const user = userEvent.setup();
  await user.clear(box);
  await user.type(box, `${keyword}{Enter}`);
};

const titles = () => [...document.querySelectorAll('.news-title')].map((el) => el.textContent);
const moreButton = () => screen.queryByRole('button', { name: /^(加载更多|加载中…)$/ }) as HTMLButtonElement | null;

describe('深度资讯', () => {
  it('请求还没回来就清空搜索，“加载更多”立刻恢复可用', async () => {
    stubApi(() => deferred().promise);
    show([news('1', '早盘综述')]);
    await search('黄金');
    await userEvent.click(screen.getByRole('button', { name: '清空资讯搜索' }));
    expect(moreButton()?.disabled).toBe(false);
    expect(titles()).toEqual(['早盘综述']);
  });

  it('翻页途中换了关键词，上一个关键词的下一页不会拼进来', async () => {
    const second = deferred();
    stubApi((url) => {
      if (url.searchParams.get('keyword') === '原油') return page([news('o1', '原油甲')]);
      return url.searchParams.get('cursor') ? second.promise : page([news('g1', '黄金甲')], { next_cursor: '2' });
    });
    show([news('1', '早盘综述')]);
    await search('黄金');
    await screen.findByText('黄金甲');
    await userEvent.click(moreButton()!);
    await search('原油');
    await screen.findByText('原油甲');
    await settle(() => second.resolve(page([news('g2', '黄金乙')], { next_cursor: '3' })));

    expect(titles()).toEqual(['原油甲']);
    expect(moreButton()).toBeNull();
  });

  it('翻页途中清空搜索，迟到的结果不会让列表跳回搜索状态', async () => {
    const second = deferred();
    stubApi((url) =>
      url.searchParams.get('cursor') ? second.promise : page([news('g1', '黄金甲')], { next_cursor: '2' }),
    );
    show([news('1', '早盘综述')]);
    await search('黄金');
    await screen.findByText('黄金甲');
    await userEvent.click(moreButton()!);
    await userEvent.click(screen.getByRole('button', { name: '清空资讯搜索' }));
    await settle(() => second.resolve(page([news('g2', '黄金乙')])));
    expect(titles()).toEqual(['早盘综述']);
  });

  it('搜索结果翻页去重，到底后换成一行说明', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stubApi((url) =>
      url.searchParams.get('cursor')
        ? page([news('g1', '黄金甲'), news('g2', '黄金乙')], { next_cursor: '3', has_more: false })
        : page([news('g1', '黄金甲')], { next_cursor: '2' }),
    );
    show([]);
    await search('黄金');
    await screen.findByText('黄金甲');
    await userEvent.click(moreButton()!);
    await screen.findByText('黄金乙');

    expect(titles()).toEqual(['黄金甲', '黄金乙']);
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
    expect(moreButton()).toBeNull();
    expect(screen.getByText('没有更早的内容了')).toBeTruthy();
  });

  it('默认列表翻到底同样有说明', async () => {
    stubApi(() => page([news('2', '昨日综述')], { has_more: false }));
    show([news('1', '早盘综述')]);
    await userEvent.click(moreButton()!);
    expect(await screen.findByText('没有更早的内容了')).toBeTruthy();
    expect(titles()).toEqual(['早盘综述', '昨日综述']);
  });

  it('翻过旧资讯以后来了新的，实时列表挤掉的那条还在，中间不缺', async () => {
    stubApi(() => page([news('1', '昨日综述')]));
    const view = show([news('3', '早盘综述'), news('2', '隔夜综述')]);
    await userEvent.click(moreButton()!);
    await screen.findByText('昨日综述');
    view.rerender(<NewsPanel live={[news('4', '午盘综述'), news('3', '早盘综述')]} onOpen={() => undefined} />);
    expect(titles()).toEqual(['午盘综述', '早盘综述', '隔夜综述', '昨日综述']);
  });

  it('同一个关键词再按一次回车，还能接着翻页', async () => {
    stubApi((url) =>
      url.searchParams.get('cursor')
        ? page([news('g2', '黄金乙')], { has_more: false })
        : page([news('g1', '黄金甲')], { next_cursor: '2' }),
    );
    show([]);
    await search('黄金');
    await screen.findByText('黄金甲');
    await userEvent.type(screen.getByLabelText('搜索深度资讯'), '{Enter}');
    await userEvent.click(moreButton()!);
    await screen.findByText('黄金乙');
    expect(titles()).toEqual(['黄金甲', '黄金乙']);
  });

  it('点击或回车打开文章，失败时显示原因', async () => {
    const onOpen = vi.fn();
    stubApi(() => apiError(502, '上游超时'));
    show([news('42', '早盘综述', { introduction: '一句话简介', time: '2026-07-23 09:05:00' })], onOpen);
    const card = screen.getByRole('button', { name: '打开资讯：早盘综述' });
    expect(card.textContent).toContain('一句话简介');
    expect(card.textContent).toContain('09:05:00');
    await userEvent.click(card);
    await userEvent.keyboard('{Enter}');
    expect(onOpen.mock.calls).toEqual([['42'], ['42']]);

    await userEvent.click(moreButton()!);
    expect(await screen.findByText('上游超时')).toBeTruthy();
  });

  it('没有资讯时提示等待', () => {
    show([]);
    expect(screen.getByText('等待资讯…')).toBeTruthy();
  });
});
