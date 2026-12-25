import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { ArticleModal } from '../src/components/ArticleModal';
import { FlashFeed } from '../src/components/FlashFeed';
import { NewsPanel } from '../src/components/NewsPanel';
import { Research, ResearchModal } from '../src/components/Research';
import { ResearchMatrix } from '../src/components/ResearchMatrix';
import { Workbench } from '../src/components/Workbench';
import { NOW, apiError, deferred, flash, minutesAgo, news, settle, stubApi } from './support';

const nothing = () => undefined;
const press = (name: string | RegExp) => settle(() => void fireEvent.click(screen.getByRole('button', { name })));
const enter = (label: string, word: string) =>
  settle(() => {
    const box = screen.getByLabelText(label);
    fireEvent.change(box, { target: { value: word } });
    fireEvent.keyDown(box, { key: 'Enter' });
  });

const doc = (title: string) => ({
  docKey: 'report:1',
  category: 'ib',
  title,
  summary: '',
  conclusion: '',
  tags: [],
  detailStatus: 'complete',
});
const entry = (title: string) => ({ id: title, source: 'jin10', kind: 'flash', kindLabel: '金十快讯', title, time: minutesAgo(1), ts: NOW });
const TOPICS = { groups: {}, topics: [{ key: 'gold', label: '黄金', group: 'metal', keyword: '黄金' }], wisburg: true };

interface Place {
  name: string;
  page: ReactElement;
  /** 要看的内容走哪个接口。 */
  path: string;
  /** 接口的回答，标题是 title。 */
  answer: (title: string) => unknown;
  /** 打开以后还要做什么才会去取。 */
  first?: () => Promise<void>;
  /** 再提交一次同一个词、再点一次同一个栏目。 */
  again?: () => Promise<void>;
}

const LISTS: Place[] = [
  {
    name: '快讯搜索',
    page: <FlashFeed live={[]} fresh={new Set()} now={NOW} />,
    path: '/flash/search',
    answer: (title) => ({ items: [flash(title)] }),
    first: () => enter('搜索快讯', '油价'),
    again: () => enter('搜索快讯', '油价'),
  },
  {
    name: '资讯搜索',
    page: <NewsPanel live={[]} onOpen={nothing} />,
    path: '/news/search',
    answer: (title) => ({ items: [news('1', title)] }),
    first: () => enter('搜索深度资讯', '油价'),
    again: () => enter('搜索深度资讯', '油价'),
  },
  {
    name: '研究栏目',
    page: <Research onOpen={nothing} />,
    path: '/research/feed',
    answer: (title) => ({ items: [{ id: '1', title, time: '' }], next_cursor: null, has_more: false }),
    again: () => press('资讯流'),
  },
  {
    name: '研究搜索',
    page: <Research onOpen={nothing} />,
    path: '/research/feed',
    answer: (title) => ({ items: [{ id: '1', title, time: '' }], next_cursor: null, has_more: false }),
    again: () => enter('搜索智堡研究', ''),
  },
  {
    name: '矩阵检索',
    page: <ResearchMatrix />,
    path: '/matrix/search',
    answer: (title) => ({ items: [doc(title)], total: 1 }),
    again: () => press('搜索'),
  },
  {
    name: '主题',
    page: <Workbench now={NOW} quotes={new Map()} onOpenWisburg={nothing} onOpenJin10News={nothing} onPickCode={nothing} />,
    path: '/topic/gold',
    answer: (title) => ({ key: 'gold', keyword: '黄金', label: '黄金', items: [entry(title)], counts: {}, quote: null }),
    again: () => press('黄金'),
  },
];

const DETAILS: Place[] = [
  {
    name: '资讯详情',
    page: <ArticleModal id="1" onClose={nothing} />,
    path: '/news/1',
    answer: (title) => ({ ...news('1', title), content: '' }),
  },
  {
    name: '研报详情',
    page: <ResearchModal target={{ kind: 'report', id: '1' }} onClose={nothing} />,
    path: '/research/report/ib/1',
    answer: (title) => ({ id: '1', title, time: '', content: '' }),
  },
  {
    name: '缓存详情',
    page: <ResearchMatrix />,
    path: '/matrix/document/report%3A1',
    answer: doc,
    first: () => press(/查看缓存详情/),
  },
];

/** 要看的那个接口依次给出 replies，最后一个一直用；别的接口都正常。返回它被请求了几次。 */
const start = async ({ page, path, first }: Place, ...replies: Array<() => unknown>) => {
  let asked = 0;
  stubApi((url) => {
    if (url.pathname === `/api${path}`) return replies[Math.min(asked++, replies.length - 1)]!();
    if (url.pathname === '/api/topics') return TOPICS;
    if (url.pathname === '/api/matrix/search') return { items: [doc('卡片')], total: 1 };
    return url.pathname === '/api/matrix/facets' ? [] : { cells: [], byCategory: [], sync: [] };
  });
  render(page);
  await settle();
  await first?.();
  return () => asked;
};
const failed = () => apiError(502, '上游超时');
const page = () => document.body.textContent;

describe.each([...LISTS, ...DETAILS])('$name 没取到', (place) => {
  it('说明原因，点“重试”就再取一次；还没回来时连点不会多发，取到了那一行就撤掉', async () => {
    const reply = deferred();
    const asked = await start(place, failed, () => reply.promise);
    expect(screen.getByRole('alert').textContent).toContain('上游超时');
    expect(asked()).toBe(1);

    await press('重试');
    await press('重试中…');
    await press('重试中…');
    expect(asked()).toBe(2);
    // 重试的时候原因还在，不会在手指底下消失
    expect(screen.getByRole('alert').textContent).toContain('上游超时');

    await settle(() => reply.resolve(place.answer('取到的标题')));
    expect(page()).toContain('取到的标题');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('重试又失败，还能再试', async () => {
    const asked = await start(place, failed);
    await press('重试');
    await press('重试');
    expect(asked()).toBe(3);
    expect(screen.getByRole('alert').textContent).toBe('上游超时重试');
  });
});

describe.each(LISTS)('$name 再来一次', (place) => {
  it('没取到以后，不换词、不换栏目也会重新取', async () => {
    const asked = await start(place, failed, () => place.answer('取到的标题'));
    await place.again!();
    expect(asked()).toBe(2);
    expect(page()).toContain('取到的标题');
  });

  it('取到以后再来一次，新的到了才换掉旧的；路上连着点不会多发', async () => {
    const reply = deferred();
    const asked = await start(place, () => place.answer('旧标题'), () => reply.promise);
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    await place.again!();
    await place.again!();
    expect(asked()).toBe(2);
    expect(page()).toContain('旧标题');
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();

    await settle(() => reply.resolve(place.answer('新标题')));
    expect(page()).toContain('新标题');
    expect(page()).not.toContain('旧标题');
  });

  it('再来一次却失败了，手上的内容还在', async () => {
    await start(place, () => place.answer('旧标题'), failed);
    await place.again!();
    expect(screen.getByRole('alert').textContent).toContain('上游超时');
    expect(page()).toContain('旧标题');
  });
});

/** 四条能往下翻的列表：第一屏怎么来，往下翻走哪个接口。 */
const PAGED: Array<[name: string, page: ReactElement, path: string, answer: (id: string) => unknown, first?: () => Promise<void>]> = [
  ['快讯', <FlashFeed live={[flash('第 1 条')]} fresh={new Set()} now={NOW} />, '/flash', (id) => ({ items: [flash(`第 ${id} 条`)] })],
  [
    '资讯搜索',
    <NewsPanel live={[]} onOpen={nothing} />,
    '/news/search',
    (id) => ({ items: [news(id, `第 ${id} 条`)], next_cursor: 'p2' }),
    () => enter('搜索深度资讯', '油价'),
  ],
  [
    '研究',
    <Research onOpen={nothing} />,
    '/research/feed',
    (id) => ({ items: [{ id, title: `第 ${id} 条`, time: '' }], next_cursor: 'p2', has_more: true }),
  ],
  ['矩阵', <ResearchMatrix />, '/matrix/search', (id) => ({ items: [{ ...doc(`第 ${id} 条`), docKey: id }], total: 9 })],
];

describe.each(PAGED)('%s翻页没取到', (_name, element, path, answer, first) => {
  it('就在按钮上面说，不放到早就翻过去的顶上；重试只补这一页', async () => {
    let reply = () => answer('1');
    const asked: string[] = [];
    stubApi((url) => {
      if (url.pathname.endsWith('/facets')) return [];
      if (url.pathname !== `/api${path}`) return { cells: [], byCategory: [], sync: [] };
      asked.push(url.search);
      return reply();
    });
    render(element);
    await settle();
    await first?.();
    asked.length = 0;

    reply = failed;
    await press(/^加载更/);
    const line = screen.getByRole('alert');
    expect(line.textContent).toContain('上游超时');
    expect(line.nextElementSibling).toBe(screen.getByRole('button', { name: /^加载更/ }));
    expect(line.compareDocumentPosition(screen.getByText('第 1 条')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    reply = () => answer('2');
    await press('重试');
    // 两次问的是同一页
    expect([asked.length, new Set(asked).size]).toEqual([2, 1]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(['第 1 条', '第 2 条'].map((text) => screen.queryAllByText(text).length)).toEqual([1, 1]);
  });
});

it('矩阵翻页和概览因为同一个原因没取到，两处各说各的', async () => {
  let down = false;
  stubApi((url) => {
    if (url.pathname.endsWith('/stats')) return failed();
    if (!url.pathname.endsWith('/search')) return url.pathname.endsWith('/facets') ? [] : { cells: [] };
    return down ? failed() : { items: [doc('报告甲')], total: 9 };
  });
  render(<ResearchMatrix />);
  await settle();
  down = true;
  await press(/^加载更多/);
  expect(screen.getAllByRole('alert').map((el) => el.textContent)).toEqual(['缓存概况没取到：上游超时重试', '上游超时重试']);
});

it('矩阵的搜索在页面中段，没取到也在那里说，不放到页面最上面', async () => {
  stubApi((url) => {
    if (url.pathname.endsWith('/search')) return url.searchParams.get('q') ? failed() : { items: [doc('报告甲')], total: 1 };
    return url.pathname.endsWith('/facets') ? [] : { cells: [], byCategory: [], sync: [] };
  });
  render(<ResearchMatrix />);
  await settle();
  await settle(() => {
    fireEvent.change(screen.getByLabelText('搜索研究矩阵'), { target: { value: '油价' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  });
  expect(screen.getByRole('alert').previousElementSibling!.textContent).toContain('检索失败');
});

describe('矩阵的概览没取到', () => {
  const show = (broken: (path: string) => unknown) => {
    const asked: string[] = [];
    stubApi((url) => {
      const part = url.pathname.split('/').at(-1)!;
      asked.push(part);
      return broken(part) ?? { stats: { byCategory: [], sync: [] }, facets: [], grid: { cells: [] }, search: { items: [], total: 0 } }[part];
    });
    render(<ResearchMatrix />);
    return asked;
  };

  it('只重试缺的那几块，补上一块就少说一块', async () => {
    let down = ['stats', 'grid'];
    const asked = show((part) => (down.includes(part) ? failed() : undefined));
    await settle();
    expect(screen.getByRole('alert').textContent).toBe('缓存概况、主题矩阵没取到：上游超时重试');
    asked.length = 0;
    down = ['grid'];
    await press('重试');
    expect(asked).toEqual(['stats', 'grid']);
    expect(screen.getByRole('alert').textContent).toBe('主题矩阵没取到：上游超时重试');
    down = [];
    await press('重试');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('整个矩阵都打不开时只说一遍，点一次重试全部重取', async () => {
    let down = true;
    const asked = show(() => (down ? failed() : undefined));
    await settle();
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    asked.length = 0;
    down = false;
    await press('重试');
    expect(asked.sort()).toEqual(['facets', 'grid', 'search', 'stats']);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
