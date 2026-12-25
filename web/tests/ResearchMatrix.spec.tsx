import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ResearchMatrix } from '../src/components/ResearchMatrix';
import type { MatrixDocument, MatrixTag } from '../src/lib/api';
import { LOOKS, contrast } from './contrast';
import { apiError, deferred, settle, stubApi } from './support';

const TAGS: MatrixTag[] = [
  { dimension: 'topic', value: '黄金', score: 1 },
  { dimension: 'company', value: '英伟达', score: 1 },
  { dimension: 'stance', value: '偏多', score: 1 },
  { dimension: 'horizon', value: '短期', score: 1 },
  { dimension: 'region', value: '美国', score: 1 },
];

const doc = (id: string, title: string, extra: Partial<MatrixDocument> = {}): MatrixDocument => ({
  docKey: `report:${id}`,
  kind: 'report',
  category: 'ib',
  externalId: id,
  title,
  publishedAt: '2026-07-23T10:00:00+08:00',
  summary: '',
  conclusion: '维持超配',
  image: '',
  url: '',
  detailStatus: 'complete',
  charCount: 1200,
  fetchedAt: 0,
  updatedAt: 0,
  tags: TAGS,
  ...extra,
});

const STATS = {
  documents: 60,
  complete: 50,
  characters: 120_000,
  oldest: '2026-01-01T00:00:00+08:00',
  newest: '2026-07-23T10:00:00+08:00',
  databaseBytes: 2048,
  byKind: [],
  byCategory: [{ key: 'ib', count: 40 }],
  sync: [],
  lastRun: null,
};

const GRID = {
  row: 'topic',
  column: 'stance',
  cells: [
    { row: '黄金', column: '偏多', count: 5 },
    { row: '原油', column: '偏空', count: 3 },
  ],
};

type Search = (params: URLSearchParams) => unknown;

/** 概览三件套给固定数据，只让用例决定检索结果；返回每次检索带的参数。 */
const setup = (search: Search) => {
  const calls = stubApi((url) => {
    if (url.pathname.endsWith('/stats')) return STATS;
    if (url.pathname.endsWith('/facets')) return [{ dimension: 'topic', value: '黄金', count: 5 }];
    if (url.pathname.endsWith('/grid')) return GRID;
    return search(url.searchParams);
  });
  render(<ResearchMatrix />);
  return () => {
    const last = calls.filter((url) => url.pathname.endsWith('/search')).at(-1)!;
    const params = Object.fromEntries(last.searchParams);
    delete params.limit;
    return params;
  };
};

const titles = () => [...document.querySelectorAll('.matrix-card h2')].map((el) => el.textContent);
const card = (title: string) => within(screen.getByRole('heading', { name: title }).closest('article')!);

describe('研究矩阵', () => {
  it.each([
    ['英伟达', { company: '英伟达' }],
    ['短期', { horizon: '短期' }],
    ['美国', { region: '美国' }],
    ['黄金', { topic: '黄金' }],
    ['偏多', { stance: '偏多' }],
  ])('点标签“%s”按结构化字段筛选，而不是全文搜索', async (tag, expected) => {
    const lastSearch = setup(() => ({ items: [doc('1', '报告甲')], total: 1 }));
    await screen.findByText('报告甲');
    await userEvent.click(card('报告甲').getByRole('button', { name: tag }));
    await settle();
    expect(lastSearch()).toEqual(expected);
  });

  it('生效的筛选条件逐个列出来，可以单独取消，也可以一次清空', async () => {
    const lastSearch = setup(() => ({ items: [doc('1', '报告甲')], total: 1 }));
    await screen.findByText('报告甲');
    await userEvent.click(card('报告甲').getByRole('button', { name: '英伟达' }));
    await settle();
    await userEvent.click(card('报告甲').getByRole('button', { name: '短期' }));
    await settle();
    expect(lastSearch()).toEqual({ company: '英伟达', horizon: '短期' });

    const active = within(screen.getByLabelText('已选条件'));
    expect(active.getAllByRole('button')).toHaveLength(2);
    await userEvent.click(active.getByRole('button', { name: /英伟达/ }));
    await settle();
    expect(lastSearch()).toEqual({ horizon: '短期' });

    await userEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await settle();
    expect(lastSearch()).toEqual({});
    expect(screen.queryByLabelText('已选条件')).toBeNull();
  });

  it('取消关键词条件时，搜索框也一起清空', async () => {
    const lastSearch = setup(() => ({ items: [doc('1', '报告甲')], total: 1 }));
    const box = screen.getByLabelText('搜索研究矩阵') as HTMLInputElement;
    await userEvent.type(box, '目标价{Enter}');
    await settle();
    expect(lastSearch()).toEqual({ q: '目标价' });
    await userEvent.click(within(screen.getByLabelText('已选条件')).getByRole('button', { name: /目标价/ }));
    await settle();
    expect(lastSearch()).toEqual({});
    expect(box.value).toBe('');
  });

  it('篇数为 0 的格子点不动，有数的格子一点就筛选', async () => {
    const lastSearch = setup(() => ({ items: [doc('1', '报告甲')], total: 1 }));
    const empty = (await screen.findByRole('button', { name: '黄金，偏空，0 篇' })) as HTMLButtonElement;
    expect(empty.disabled).toBe(true);
    await userEvent.click(empty);
    expect(lastSearch()).toEqual({});

    await userEvent.click(screen.getByRole('button', { name: '黄金，偏多，5 篇' }));
    await settle();
    expect(lastSearch()).toEqual({ topic: '黄金', stance: '偏多' });
  });

  it('篇数最多、底色最深的格子，数字也看得清', async () => {
    setup(() => ({ items: [], total: 0 }));
    const cell = await screen.findByRole('button', { name: '黄金，偏多，5 篇' });
    const fill = `color-mix(in srgb, var(--violet) ${cell.style.getPropertyValue('--matrix-alpha')}, transparent)`;
    for (const look of LOOKS) {
      expect(contrast(look, '.matrix-cell color', 'var(--panel)', fill)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('翻页途中改了筛选条件，旧条件的下一页不会拼进来', async () => {
    const second = deferred();
    setup((params) => {
      if (params.get('topic')) return { items: [doc('9', '黄金专题')], total: 1 };
      return params.get('offset') ? second.promise : { items: [doc('1', '报告甲')], total: 2 };
    });
    await screen.findByText('报告甲');
    await userEvent.click(screen.getByRole('button', { name: '加载更多（1/2）' }));
    await userEvent.click(card('报告甲').getByRole('button', { name: '黄金' }));
    await screen.findByText('黄金专题');
    await settle(() => second.resolve({ items: [doc('2', '报告乙')], total: 2 }));

    expect(titles()).toEqual(['黄金专题']);
    expect(screen.getByText('1 篇命中')).toBeTruthy();
  });

  it('换条件后检索失败，不把上一个条件的结果留在页面上', async () => {
    setup((params) =>
      params.get('topic') ? apiError(500, '服务端内部错误') : { items: [doc('1', '报告甲')], total: 40 },
    );
    await screen.findByText('报告甲');
    await userEvent.click(card('报告甲').getByRole('button', { name: '黄金' }));
    expect(await screen.findByText('服务端内部错误')).toBeTruthy();
    expect(titles()).toEqual([]);
    expect(screen.queryByText(/篇命中/)).toBeNull();
  });

  it('翻页追加并去重', async () => {
    setup((params) =>
      params.get('offset')
        ? { items: [doc('1', '报告甲'), doc('2', '报告乙')], total: 2 }
        : { items: [doc('1', '报告甲')], total: 2 },
    );
    await screen.findByText('报告甲');
    await userEvent.click(screen.getByRole('button', { name: '加载更多（1/2）' }));
    await screen.findByText('报告乙');
    expect(titles()).toEqual(['报告甲', '报告乙']);
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
  });

  it('总数说还有、却给了空页，就不再让人反复点', async () => {
    setup((params) => ({ items: params.get('offset') ? [] : [doc('1', '报告甲')], total: 2 }));
    await screen.findByText('报告甲');
    await userEvent.click(screen.getByRole('button', { name: '加载更多（1/2）' }));
    await settle();
    expect(titles()).toEqual(['报告甲']);
    expect(screen.queryByRole('button', { name: /^加载/ })).toBeNull();
  });

  it('打开缓存详情，显示结论并可按 Esc 关闭', async () => {
    const calls = stubApi((url) => {
      if (url.pathname.endsWith('/stats')) return STATS;
      if (url.pathname.endsWith('/facets')) return [];
      if (url.pathname.endsWith('/grid')) return { ...GRID, cells: [] };
      if (url.pathname.includes('/document/')) return doc('1', '报告甲', { conclusion: '**维持超配**，目标价 [上调](x)' });
      return { items: [doc('1', '报告甲', { publishedAt: '' })], total: 1 };
    });
    render(<ResearchMatrix />);
    await userEvent.click(await screen.findByRole('button', { name: '查看缓存详情：报告甲' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText('维持超配，目标价 上调')).toBeTruthy();
    expect(calls.at(-1)?.pathname).toBe('/api/matrix/document/report%3A1');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('等待同步数据后生成矩阵')).toBeTruthy();
  });
});
