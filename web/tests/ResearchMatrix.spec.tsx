import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ResearchMatrix } from '../src/components/ResearchMatrix';
import type { MatrixDocument, MatrixTag } from '../src/lib/api';
import { LOOKS, contrast } from './contrast';
import { LAPTOP, wear } from './styles';
import { NOW, apiError, deferred, settle, stubApi } from './support';

const TAGS: MatrixTag[] = [
  { dimension: 'topic', value: '黄金', score: 1 },
  { dimension: 'company', value: '英伟达', score: 1 },
  { dimension: 'stance', value: '偏多', score: 1 },
  { dimension: 'horizon', value: '短期', score: 1 },
  { dimension: 'region', value: '美国', score: 1 },
  { dimension: 'group', value: 'commodity', score: 1 },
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

const FACETS = [{ dimension: 'topic', value: '黄金', count: 5 }];

type Search = (params: URLSearchParams) => unknown;

/** 概览三件套给固定数据，只让用例决定检索结果；返回每次检索带的参数。 */
const setup = (search: Search) => {
  const calls = stubApi((url) => {
    if (url.pathname.endsWith('/stats')) return STATS;
    if (url.pathname.endsWith('/facets')) return FACETS;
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

describe('概览', () => {
  const show = (part: (path: string) => unknown) => {
    stubApi((url) => {
      const path = url.pathname.split('/').at(-1)!;
      return part(path) ?? { stats: STATS, facets: FACETS, grid: GRID, search: { items: [], total: 0 } }[path];
    });
    render(<ResearchMatrix />);
  };

  it.each([
    ['stats', '缓存概况'],
    ['facets', '主题列表'],
    ['grid', '主题矩阵'],
  ])('%s 取不到时只缺这一块，另外两块照常显示，并说明缺的是哪块', async (broken, name) => {
    show((path) => (path === broken ? apiError(502, '上游超时') : undefined));
    expect(await screen.findByText(`${name}没取到：上游超时`)).toBeTruthy();
    // 没取到的数写“—”，不写成 0
    expect(document.querySelector('.matrix-metrics b')!.textContent).toBe(broken === 'stats' ? '—' : '60');
    const shown = {
      stats: screen.queryByRole('button', { name: '全部 60' }) !== null,
      facets: screen.queryByRole('button', { name: /^黄金\s*5$/ }) !== null,
      grid: screen.queryByRole('button', { name: '黄金，偏多，5 篇' }) !== null,
    };
    expect(shown).toEqual({ stats: true, facets: true, grid: true, [broken]: false });
    expect(screen.queryByText('等待同步数据后生成矩阵')).toBeNull();
  });

  it('整个矩阵都打不开时，原因只说一遍', async () => {
    show(() => apiError(503, '研究矩阵的数据库暂时打不开，行情功能不受影响', 'unavailable'));
    await settle();
    expect(screen.getAllByText(/暂时打不开/)).toHaveLength(1);
  });

  it('没有结果时，那句话居中，不偏在左半边', async () => {
    show(() => undefined);
    const line = await screen.findByText('没有符合当前条件的研究');
    wear(LAPTOP);
    expect(getComputedStyle(line).getPropertyValue('grid-column')).toBe('1 / -1');
  });

  it('一篇都没有缓存和筛不出结果，说法不一样', async () => {
    show((path) => (path === 'stats' ? { ...STATS, documents: 0 } : undefined));
    expect(await screen.findByText('还没有缓存任何研究，先同步一次才有内容')).toBeTruthy();
    cleanup();
    show(() => undefined);
    expect(await screen.findByText('没有符合当前条件的研究')).toBeTruthy();
  });

  it('演示用的库在内存里，没有文件，大小写“—”，不写 0 B', async () => {
    show((path) => (path === 'stats' ? { ...STATS, databaseBytes: 0 } : undefined));
    expect(await screen.findByText('60')).toBeTruthy();
    expect(screen.getByText('数据库').parentElement!.textContent).toBe('数据库—');
  });

  it('缓存状态写中文名、库里现有几篇和进度，不露内部的来源名和游标；有没有在同步用文字说，不只靠圆点', async () => {
    const state = { cursor: null, completed: 0, pages: 0, items: 0, calls: 0, lastSyncedAt: 0, failed: false };
    const stats = {
      ...STATS,
      byCategory: Object.entries({ ib: 40, feed: 20, image: 5 }).map(([key, count]) => ({ key, count })),
      sync: [
        // 库是整份导入的，同步没有新取到什么
        { ...state, source: 'report:ib', completed: 1, pages: 3, items: 0 },
        { ...state, source: 'feed', cursor: 'eyJpZCI6MX0', pages: 2, items: 20 },
        { ...state, source: 'daily' },
        { ...state, source: 'image', pages: 1, items: 5, failed: true },
      ],
      lastRun: { id: 1, startedAt: 0, finishedAt: null, status: 'running' },
    };
    show((path) => (path === 'stats' ? stats : undefined));
    expect(await screen.findByText('正在同步')).toBeTruthy();
    expect([...document.querySelectorAll('.matrix-sources > div')].map((el) => el.textContent)).toEqual([
      '投行研报40完成',
      '资讯流20已取 2 页',
      '市场日报0待同步',
      '数据图表5上次没取到',
    ]);
  });
});

describe('研究矩阵', () => {
  it('主题和格子全部列出来，不截成前十几项', async () => {
    const topics = Array.from({ length: 16 }, (_, i) => `主题${i + 1}`);
    stubApi((url) => {
      if (url.pathname.endsWith('/stats')) return STATS;
      if (url.pathname.endsWith('/facets')) return topics.map((value) => ({ dimension: 'topic', value, count: 1 }));
      if (url.pathname.endsWith('/grid')) {
        return { row: 'topic', column: 'stance', cells: topics.map((row) => ({ row, column: '偏多', count: 1 })) };
      }
      return { items: [doc('1', '报告甲')], total: 1 };
    });
    render(<ResearchMatrix />);
    expect(await screen.findByRole('button', { name: /^主题16\s*1$/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: '主题16，偏多，1 篇' })).toBeTruthy();
  });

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

  it('卡片上的结论不露标记，数字照原样', async () => {
    setup(() => ({ items: [doc('1', '报告甲', { conclusion: '##风险\n**-0.3%** 环比，2.5% 是预期' })], total: 1 }));
    await screen.findByText('报告甲');
    expect(document.querySelector('.matrix-card p')!.textContent).toBe('风险\n\n-0.3% 环比，2.5% 是预期');
  });

  it('往年的写上年份，只给了日期的不写 00:00:00；卡片和详情写法一样', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const old = doc('2', '旧报告', { publishedAt: '2024-07-23' });
    const items = [doc('1', '新报告', { publishedAt: '2026-07-20' }), old, doc('3', '去年报告', { publishedAt: '2025-07-23T10:00:00+08:00' })];
    stubApi((url) => (url.pathname.includes('/document/') ? old : url.pathname.endsWith('/facets') ? [] : { cells: [], byCategory: [], sync: [], items, total: 3 }));
    render(<ResearchMatrix />);
    await screen.findByRole('heading', { name: '旧报告' });
    expect([...document.querySelectorAll('.matrix-card time')].map((el) => el.textContent)).toEqual([
      '07/20',
      '2024/07/23',
      '2025/07/23 10:00:00',
    ]);
    await userEvent.click(screen.getByRole('button', { name: '查看缓存详情：旧报告' }));
    expect(within(await screen.findByRole('dialog')).getByText('2024/07/23')).toBeTruthy();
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
    // 内部的分组代号 commodity 不露出来
    expect(dialog.getByRole('group', { name: '研究标签' }).textContent).toBe('黄金英伟达偏多短期美国');
    expect(calls.at(-1)?.pathname).toBe('/api/matrix/document/report%3A1');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('等待同步数据后生成矩阵')).toBeTruthy();
  });

  it('图片没有对外的编号，不留一个空的“ID”', async () => {
    const chart = doc('', '收益率曲线', { docKey: 'image:abc', kind: 'image', category: 'image' });
    stubApi((url) => {
      if (url.pathname.endsWith('/stats')) return STATS;
      if (url.pathname.endsWith('/facets')) return [];
      if (url.pathname.endsWith('/grid')) return { ...GRID, cells: [] };
      return url.pathname.includes('/document/') ? chart : { items: [chart], total: 1 };
    });
    render(<ResearchMatrix />);
    await userEvent.click(await screen.findByRole('button', { name: '查看缓存详情：收益率曲线' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('数据图表')).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/ID/);
  });
});
