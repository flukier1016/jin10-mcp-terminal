import type { StreamState } from './useStream';

/** 顶栏额度条列出的几类数据。 */
export const TOOL_LABEL: Record<string, string> = {
  get_quote: '行情',
  list_flash: '快讯',
  list_news: '资讯',
  list_calendar: '日历',
};

/** 顶栏下面那一行提示，一切正常时没有。几件事同时发生只说最要紧的：页面断线、上游断线、次数用完、上游还没连上、某一类取不到。 */
export function notice({ conn, upstream, quota, quotes, flashes, news, calendar }: StreamState): {
  title: string;
  text?: string;
} | null {
  // 刚打开就断着的，手上什么都没有，不能说“保留最近一次”
  const kept = quotes.size > 0 || flashes.length > 0 || news.length > 0 || !!calendar?.length;

  if (conn === 'connecting') return { title: '正在建立数据连接', text: '首批行情到达后会自动更新。' };
  if (conn === 'down') {
    return {
      title: '数据连接正在恢复',
      text: kept ? '页面保留最近一次快照，无需手动刷新。' : '还没取到数据，正在自动重试。',
    };
  }
  if (upstream?.mcp === 'down') {
    return {
      title: '上游数据源暂时不可用',
      text: `${kept ? '页面保留最近一次快照。' : '还没取到数据。'}${upstream.detail ?? '恢复后会自动更新。'}`,
    };
  }
  // 可用次数归零，服务端就不再去取，不说清楚的话只会看到价格不动了
  const spent = (quota?.tools ?? [])
    .filter((t) => t.spendable <= 0)
    .flatMap((t) => (t.tool === 'get_kline' ? 'K 线' : (TOOL_LABEL[t.tool] ?? [])));
  if (spent.length) {
    return {
      title: `今天的${spent.join('、')}次数用完了`,
      text: `${kept ? '页面保留最近一次数据' : '还没取到数据'}，最迟北京时间零点恢复。`,
    };
  }
  if (upstream?.mcp === 'connecting') {
    return {
      title: '正在连接数据源',
      text: kept ? '页面保留最近一次快照，连上后会自动更新。' : '首批行情到达后会自动更新。',
    };
  }
  // 上游连得上、只有某一类取不到时，服务端会说是哪一类
  return upstream?.detail ? { title: upstream.detail } : null;
}
