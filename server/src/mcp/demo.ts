import { INSTRUMENT_BY_CODE, UNIVERSE, type AssetClass } from '../core/universe.js';
import type {
  CalendarEvent,
  FlashItem,
  KlineBar,
  KlineSeries,
  NewsDetail,
  NewsItem,
  Paged,
  Quote,
  QuoteCode,
} from '../types.js';
import { McpToolError } from './client.js';
import type { Jin10Client, Jin10Tool } from './jin10.js';

const BASE_PRICE: Record<string, number> = {
  XAUUSD: 4026.47,
  XAGUSD: 57.504,
  XPTUSD: 1692.4,
  XPDUSD: 1426.8,
  COPPER: 6.3559,
  USOIL: 81.502,
  UKOIL: 85.04,
  NGAS: 3.18,
  SPX: 6388.6,
  DJI: 45112,
  '000001': 3618.2,
  '399001': 11248,
  '399006': 2312,
  '000300': 4216,
  HSI: 25642,
  USDCNH: 6.771,
  GDAXI: 24286,
  FCHI: 7814,
  FTSE: 9124,
  EURUSD: 1.1399,
  GBPUSD: 1.3342,
  USDCHF: 0.8031,
  N225: 41892,
  USDJPY: 163.569,
  KS11: 3268,
  AXJO: 8746,
  AUDUSD: 0.6552,
  NZDUSD: 0.5974,
  USDCAD: 1.3712,
  BSESN: 81420,
  BVSP: 134620,
  MXX: 57312,
  JKSE: 7864,
};

/**
 * 演示行情的走势：周期（分钟）和幅度各不相同的几条正弦叠在一起。
 * 长的决定当天涨跌，短的让相邻几根分钟线有起伏，加起来一分钟也动不到千分之一。
 */
const WAVES: Array<[period: number, size: number]> = [
  [1_733, 0.008],
  [397, 0.003],
  [83, 0.0008],
  [19, 0.0003],
  [4.7, 0.0001],
];

/** 各类资产波动的相对大小，按常见的年化波动率折算：外汇和利率约 8%，股指约 16%，金属约 22%，能源约 35%。 */
const SWING: Record<AssetClass, number> = { fx: 0.36, rates: 0.36, equity: 0.73, metal: 1, energy: 1.6 };

const FLASH_TEXT = [
  '亚太主要股指午盘多数走高，能源与工业金属板块领涨。',
  '美元指数窄幅震荡，市场等待下一项通胀与就业数据。',
  '现货黄金维持区间整理，短端利率预期变化仍是主要驱动。',
  '国际油价延续反弹，交易员关注库存与供应端最新信号。',
  '离岸人民币流动性平稳，主要期限隐含波动率小幅回落。',
  '美债收益率曲线趋陡，长端对财政与通胀风险更为敏感。',
  '现货白银跟随黄金小幅波动，铜价在区间内整理。',
  '天然气库存变化符合季节规律，原油近月合约成交活跃。',
  '日元与日经指数走势背离，市场等待日本央行会议。',
  '欧洲央行官员讲话未给出新指引，欧元与英镑窄幅波动。',
  '美联储官员重申依赖数据，非农就业报告公布前交投清淡。',
  '中国央行开展逆回购操作，A股与港股早盘涨跌互现。',
  '美股盘前小幅波动，AI 算力相关板块成交占比居前。',
  '关税与地缘消息交织，避险品种波动加大。',
];

const NEWS: NewsItem[] = [
  {
    id: 'demo-1',
    title: '演示观察：跨资产行情进入数据密集窗口',
    introduction: '黄金、原油、外汇与股指的相关性重新抬升，风险管理比单点方向判断更重要。',
    time: new Date(Date.now() - 18 * 60_000).toISOString(),
    url: '',
  },
  {
    id: 'demo-2',
    title: '演示观察：美元与利率定价出现新的分歧',
    introduction: '短端利率预期保持稳定，长端波动则更多受期限溢价与供给预期影响。',
    time: new Date(Date.now() - 52 * 60_000).toISOString(),
    url: '',
  },
  {
    id: 'demo-3',
    title: '演示观察：商品板块强弱分化',
    introduction: '能源品种波动扩大，贵金属仍受避险需求与实际利率的双重牵引。',
    time: new Date(Date.now() - 96 * 60_000).toISOString(),
    url: '',
  },
];

/**
 * 无密钥、无外网依赖的确定性数据源。
 *
 * 它服务于新环境验收、UI 开发、Docker 健康检查与演示，不会伪装成真实行情。
 */
export class DemoJin10Client implements Jin10Client {
  async readResource<T>(uri: string): Promise<T> {
    if (uri !== 'quote://codes') throw new Error(`演示模式不支持资源 ${uri}`);
    return UNIVERSE.map(({ code, label }) => ({ code, name: label })) as T;
  }

  async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const tool = name as Jin10Tool;
    switch (tool) {
      case 'get_quote':
        return quoteOf(String(args.code ?? 'XAUUSD')) as T;
      case 'get_kline':
        return klineOf(String(args.code ?? 'XAUUSD'), Number(args.count), Number(args.time)) as T;
      case 'list_flash':
        return page(flashes()) as T;
      case 'search_flash':
        return page(filterFlash(String(args.keyword ?? ''))) as T;
      case 'list_news':
        return page(NEWS) as T;
      case 'search_news':
        return page(filterNews(String(args.keyword ?? ''))) as T;
      case 'get_news':
        return detailOf(String(args.id ?? 'demo-1')) as T;
      case 'list_calendar':
        return calendar() as T;
      default:
        throw new Error(`演示模式不支持工具 ${name}`);
    }
  }
}

/**
 * 某个品种在某一分钟开头的价格，只取决于品种和时间。
 *
 * 报价、分钟线和翻出来的历史都从这里取，所以彼此对得上，什么时候再取一遍也还是一样。
 */
function priceAt(code: string, minute: number): number {
  const phase = hash(code);
  const drift = WAVES.reduce(
    (sum, [period, size], i) => sum + size * Math.sin((2 * Math.PI * minute) / period + phase * (i + 1)),
    0,
  );
  return basePrice(code) * (1 + drift * SWING[INSTRUMENT_BY_CODE.get(code)?.asset ?? 'metal']);
}

/** 这一分钟的线。收盘就是下一分钟的开盘，中间不跳空；影线和成交量同样只看品种和时间。 */
function barAt(code: string, minute: number): KlineBar {
  const digits = decimals(basePrice(code));
  const [open, close] = [priceAt(code, minute), priceAt(code, minute + 1)];
  const wick = (step: number) => 0.0001 * (1 + Math.sin(minute * step + hash(code)));
  return {
    time: minute * 60,
    open: open.toFixed(digits),
    close: close.toFixed(digits),
    high: (Math.max(open, close) * (1 + wick(1.7))).toFixed(digits),
    low: (Math.min(open, close) * (1 - wick(2.3))).toFixed(digits),
    volume: 180 + ((minute * 1_499 + hash(code)) % 2_400),
  };
}

/** 到 last 那一分钟为止的 count 根，从旧到新。 */
const barsUntil = (code: string, last: number, count: number): KlineBar[] =>
  Array.from({ length: count }, (_, i) => barAt(code, last - count + 1 + i));

const minuteNow = (): number => Math.floor(Date.now() / 60_000);

function quoteOf(rawCode: string): Quote {
  const code = rawCode.toUpperCase();
  const digits = decimals(basePrice(code));
  const now = minuteNow();
  // 北京时间零点算一天的开头，今开、最高、最低和成交量都从当天的分钟线里来
  const today = barsUntil(code, now, ((now + 8 * 60) % (24 * 60)) + 1);
  const { open } = today[0]!;
  const { close } = today.at(-1)!;
  const change = Number(close) - Number(open);
  return {
    code,
    name: nameOf(code),
    time: new Date().toISOString(),
    open,
    close,
    high: Math.max(...today.map((bar) => Number(bar.high))).toFixed(digits),
    low: Math.min(...today.map((bar) => Number(bar.low))).toFixed(digits),
    volume: today.reduce((sum, bar) => sum + bar.volume, 0),
    ups_price: change.toFixed(digits),
    ups_percent: ((change / Number(open)) * 100).toFixed(2),
  };
}

/** before（秒）是翻历史用的，只给它之前的；不填就给最新的。 */
function klineOf(rawCode: string, requested: number, before: number): KlineSeries {
  const code = rawCode.toUpperCase();
  const count = Math.min(100, Math.max(1, Math.trunc(requested) || 100));
  const last = Math.min(minuteNow(), Math.ceil((before || Infinity) / 60) - 1);
  return { code, name: nameOf(code), klines: barsUntil(code, last, count) };
}

const nameOf = (code: string): string => INSTRUMENT_BY_CODE.get(code)?.label ?? code;

const basePrice = (code: string): number => BASE_PRICE[code] ?? 100 + (hash(code) % 900);

function flashes(): FlashItem[] {
  return FLASH_TEXT.map((content, index) => ({
    id: `demo-flash-${index + 1}`,
    content,
    time: new Date(Date.now() - index * 6 * 60_000).toISOString(),
    url: '',
  }));
}

/** 搜不到就是空的。拿不相干的内容充数，看的人会以为搜索坏了。 */
function filterFlash(keyword: string): FlashItem[] {
  const q = keyword.trim().toLowerCase();
  return flashes().filter((item) => item.content.toLowerCase().includes(q));
}

function filterNews(keyword: string): NewsItem[] {
  const q = keyword.trim().toLowerCase();
  return NEWS.filter((item) => `${item.title}${item.introduction}`.toLowerCase().includes(q));
}

function detailOf(id: string): NewsDetail {
  const item = NEWS.find((entry) => entry.id === id);
  if (!item) throw new McpToolError('get_news', '这条资讯不存在');
  return {
    ...item,
    content:
      `${item.introduction}\n\n` +
      '这是一段由项目内置演示数据生成的正文，用于验证详情弹层、排版、主题与响应式布局。\n\n' +
      '演示模式不会连接金十或智堡，也不代表任何真实市场观点。',
  };
}

function calendar(): CalendarEvent[] {
  const offsets = [-150, -35, 45, 110, 230, 410];
  const titles = ['中国工业企业利润年率', '欧元区消费者信心指数', '美国耐用品订单月率', '美国消费者信心指数', '日本央行会议摘要', '美国原油库存'];
  return offsets.map((minutes, index) => ({
    pub_time: bjDateTime(Date.now() + minutes * 60_000),
    star: [2, 2, 3, 3, 4, 3][index] ?? 2,
    title: titles[index]!,
    previous: ['3.2', '-14.7', '1.8', '96.8', null, '-3.9'][index] ?? null,
    consensus: ['3.5', '-14.2', '0.8', '97.1', null, '-1.2'][index] ?? null,
    actual: minutes < 0 ? (['3.7', '-13.9'][index] ?? null) : null,
    revised: null,
    affect_txt: minutes < 0 ? (index % 2 === 0 ? '利多' : '利空') : '',
  }));
}

function bjDateTime(ms: number): string {
  const date = new Date(ms + 8 * 60 * 60 * 1_000);
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
}

function page<T>(items: T[]): Paged<T> {
  return { items, next_cursor: null, has_more: false };
}

function hash(value: string): number {
  let out = 0;
  for (const char of value) out = (out * 31 + char.charCodeAt(0)) >>> 0;
  return out;
}

/** 按各品种报价的习惯：外汇五位，少一位的话一分钟的波动还不到最小变动价位，图上全是横线。 */
function decimals(value: number): number {
  if (value < 2) return 5;
  if (value < 10) return 4;
  if (value < 1_000) return 3;
  if (value < 10_000) return 2;
  return 0;
}
