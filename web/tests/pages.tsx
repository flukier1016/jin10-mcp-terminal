import { fireEvent, render, screen, within } from '@testing-library/react';
import App from '../src/App';
import {
  FakeEventSource,
  NOW,
  bars,
  coverage,
  flash,
  minutesAgo,
  news,
  quota,
  quote,
  settle,
  stubApi,
  universe,
} from './support';

const TITLE = '演示标题';
const doc = {
  docKey: '1',
  externalId: '1',
  kind: 'report',
  category: 'ib',
  title: TITLE,
  conclusion: '',
  summary: '',
  tags: [{ dimension: 'topic', value: '黄金', score: 1 }],
  detailStatus: 'complete',
  charCount: 1,
  publishedAt: minutesAgo(5),
};

/** 每个页面都有内容可看的服务端。 */
const answers = (path: string): unknown => {
  if (path === '/universe') return universe({ sources: { jin10: true, wisburg: true } });
  if (path.startsWith('/kline/')) return { code: 'XAUUSD', name: '', klines: bars('1', '2') };
  if (path === '/topics') {
    return {
      groups: { metal: '贵金属' },
      topics: [{ key: 'gold', label: '黄金', group: 'metal', keyword: '黄金', code: 'XAUUSD' }],
      wisburg: true,
    };
  }
  if (path === '/companies') return { scanned: 1, facets: [{ name: '示例银行', count: 1, refs: [] }] };
  if (path.startsWith('/topic/')) {
    const item = { id: '1', source: 'wisburg', kind: 'report', kindLabel: '投行研报', title: TITLE, ts: NOW };
    return {
      key: 'gold',
      keyword: '黄金',
      label: '黄金',
      code: 'XAUUSD',
      items: [{ ...item, time: minutesAgo(5), companies: ['示例银行'] }],
      counts: {},
      quote: { ...quote('XAUUSD', '4026.47'), _at: NOW },
    };
  }
  if (path === '/matrix/stats') {
    const totals = { documents: 60, complete: 50, characters: 1, oldest: null, newest: null, databaseBytes: 1 };
    return { ...totals, byKind: [], byCategory: [{ key: 'ib', count: 40 }], sync: [], lastRun: null };
  }
  if (path === '/matrix/facets') return [{ dimension: 'topic', value: '黄金', count: 5 }];
  if (path === '/matrix/grid') {
    return { row: 'topic', column: 'stance', cells: [{ row: '黄金', column: '偏多', count: 5 }] };
  }
  if (path === '/matrix/search') return { items: [doc], total: 2 };
  if (path === '/matrix/document/1') return doc;
  if (path === '/news/1') return { ...news('1', '演示资讯'), content: '正文' };
  if (path === '/research/report/ib/1') return { id: '1', title: TITLE, time: minutesAgo(5), content: '正文' };
  return { items: [{ id: '1', title: TITLE, time: minutesAgo(5) }], next_cursor: '2', has_more: true };
};

export const click = (name: string | RegExp) => settle(() => void fireEvent.click(screen.getByRole('button', { name })));

/** 打开应用并走到某一页；行情、快讯、资讯都已经到了。用它的文件要自己把 lightweight-charts 换成 fakeCharts。 */
export const open = async (page: string) => {
  stubApi((url) => answers(url.pathname.replace('/api', '')));
  render(<App />);
  await settle();
  const es = FakeEventSource.current;
  es.emit('hello', { quota: quota(), coverage: coverage(), codes: [{ code: 'XAUUSD', name: '现货黄金' }] });
  es.emit('quote', { quote: quote('XAUUSD', '4026.47', { name: '现货黄金' }), at: NOW });
  es.emit('flash', { items: [flash('演示快讯')] });
  es.emit('news', { items: [news('1', '演示资讯')] });
  await settle(() => void fireEvent.click(within(screen.getByRole('navigation')).getByText(page)));
};

export const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
export const style = (selector: string) => getComputedStyle(all(selector)[0]!);
