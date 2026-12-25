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

/** 演示快讯：一句话，加上当时某个品种的价格。 */
const FLASH_TEXT: Array<[text: string, code: string]> = [
  ['亚太主要股指涨跌互现，能源与工业金属板块成交活跃。', 'N225'],
  ['美元指数窄幅震荡，市场等待下一项通胀与就业数据。', 'EURUSD'],
  ['现货黄金维持区间整理，短端利率预期变化仍是主要驱动。', 'XAUUSD'],
  ['国际油价震荡整理，交易员关注库存与供应端最新信号。', 'USOIL'],
  ['离岸人民币流动性平稳，主要期限隐含波动率小幅回落。', 'USDCNH'],
  ['美债收益率曲线趋陡，长端对财政与通胀风险更为敏感。', 'USDJPY'],
  ['现货白银跟随黄金小幅波动，铜价在区间内整理。', 'XAGUSD'],
  ['天然气库存变化符合季节规律，原油近月合约成交活跃。', 'NGAS'],
  ['日元与日经指数走势背离，市场等待日本央行会议。', 'N225'],
  ['欧洲央行官员讲话未给出新指引，欧元与英镑窄幅波动。', 'GBPUSD'],
  ['美联储官员重申依赖数据，非农就业报告公布前交投清淡。', 'SPX'],
  ['中国央行开展逆回购操作，A股与港股涨跌互现。', '000001'],
  ['美股成交平稳，AI 算力相关板块成交占比居前。', 'SPX'],
  ['关税与地缘消息交织，避险品种波动加大。', 'XAUUSD'],
];

const NEWS_TEXT: Array<[title: string, introduction: string, code: string]> = [
  ['跨资产行情进入数据密集窗口', '黄金、原油、外汇与股指的相关性重新抬升，风险管理比单点方向判断更重要。', 'XAUUSD'],
  ['美元与利率定价出现新的分歧', '短端利率预期保持稳定，长端波动则更多受期限溢价与供给预期影响。', 'USDJPY'],
  ['商品板块强弱分化', '能源品种波动扩大，贵金属仍受避险需求与实际利率的双重牵引。', 'USOIL'],
];

/** 每隔几分钟出一条；只留三天，再早就翻到底了。 */
const FLASH_EVERY = 3;
const NEWS_EVERY = 45;
const HISTORY = 3 * 24 * 60;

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
        return page(recent(FLASH_EVERY, flashAt), 30, args.cursor) as T;
      case 'search_flash':
        // 真实接口最多给 150 条，不能翻页
        return { ...page(filterFlash(String(args.keyword ?? '')), 150), next_cursor: null, has_more: false } as T;
      case 'list_news':
        return page(recent(NEWS_EVERY, newsAt), 20, args.cursor) as T;
      case 'search_news':
        return page(filterNews(String(args.keyword ?? '')), 20, args.cursor) as T;
      case 'get_news':
        return detailOf(String(args.id)) as T;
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

/**
 * 三天以内的全部内容，从新到旧。编号就是它属于第几个时间段，内容也只取决于这个编号：
 * 放多久都一直有新的，同一条什么时候取都一样，推送不会重复，翻历史、搜索、打开详情也都对得上。
 */
function recent<T>(every: number, make: (slot: number) => T): T[] {
  const last = Math.floor(minuteNow() / every);
  return Array.from({ length: HISTORY / every }, (_, i) => make(last - i));
}

function flashAt(slot: number): FlashItem {
  const minute = slot * FLASH_EVERY;
  const [text, code] = FLASH_TEXT[slot % FLASH_TEXT.length]!;
  return { id: `demo-flash-${slot}`, content: `${text}${moveAt(code, minute)}。`, time: new Date(minute * 60_000).toISOString(), url: '' };
}

function newsAt(slot: number): NewsItem {
  const minute = slot * NEWS_EVERY;
  const [title, introduction, code] = NEWS_TEXT[slot % NEWS_TEXT.length]!;
  return { id: `demo-news-${slot}`, title: `演示观察：${title}，${moveAt(code, minute)}`, introduction, time: new Date(minute * 60_000).toISOString(), url: '' };
}

/** “现货黄金报 4026.47，近一小时涨 0.12%”，和行情、分钟线是同一个价格。 */
function moveAt(code: string, minute: number): string {
  const [now, before] = [priceAt(code, minute), priceAt(code, minute - 60)];
  const pct = ((now / before - 1) * 100).toFixed(2);
  const change = Number(pct) === 0 ? '基本持平' : `${Number(pct) > 0 ? '涨' : '跌'} ${pct.replace('-', '')}%`;
  return `${nameOf(code)}报 ${now.toFixed(decimals(basePrice(code)))}，近一小时${change}`;
}

/** 搜不到就是空的。拿不相干的内容充数，看的人会以为搜索坏了。 */
function filterFlash(keyword: string): FlashItem[] {
  const q = keyword.trim().toLowerCase();
  return recent(FLASH_EVERY, flashAt).filter((item) => item.content.toLowerCase().includes(q));
}

function filterNews(keyword: string): NewsItem[] {
  const q = keyword.trim().toLowerCase();
  return recent(NEWS_EVERY, newsAt).filter((item) => `${item.title}${item.introduction}`.toLowerCase().includes(q));
}

/** 页面上留着的旧资讯可能早于三天，照样能打开。 */
function detailOf(id: string): NewsDetail {
  const slot = Number(/^demo-news-(\d{1,9})$/.exec(id)?.[1] ?? Infinity);
  if (slot * NEWS_EVERY > minuteNow()) throw new McpToolError('get_news', '这条资讯不存在');
  const item = newsAt(slot);
  return {
    ...item,
    content:
      `${item.introduction}\n\n` +
      '这是一段由项目内置演示数据生成的正文，用于验证详情弹层、排版、主题与响应式布局。\n\n' +
      '演示模式不会连接金十或智堡，也不代表任何真实市场观点。',
  };
}

type Release = [time: string, title: string, star: number, previous: string, consensus: string, actual: string];

/** 周一到周日各两条。 */
const RELEASES: Release[][] = [
  [['09:30', '中国工业企业利润年率', 2, '3.2', '3.5', '3.7'], ['23:00', '美国新屋销售月率', 2, '0.6', '0.2', '-0.4']],
  [['17:00', '欧元区消费者信心指数', 2, '-14.7', '-14.2', '-13.9'], ['22:00', '美国消费者信心指数', 3, '96.8', '97.1', '95.4']],
  [['20:30', '美国耐用品订单月率', 3, '1.8', '0.8', '1.1'], ['22:30', '美国原油库存', 3, '-3.9', '-1.2', '-2.6']],
  [['07:50', '日本核心机械订单月率', 2, '-2.1', '1.0', '1.9'], ['20:30', '美国初请失业金人数', 3, '21.8', '22.0', '21.5']],
  [['16:30', '英国零售销售月率', 2, '0.3', '0.1', '0.4'], ['20:30', '美国核心PCE物价指数年率', 4, '2.8', '2.8', '2.7']],
  [['09:30', '中国制造业PMI', 4, '49.6', '49.8', '50.1'], ['09:30', '中国非制造业PMI', 2, '50.3', '50.4', '50.2']],
  [['09:30', '中国CPI年率', 4, '0.2', '0.3', '0.4'], ['09:30', '中国PPI年率', 2, '-2.3', '-2.2', '-2.1']],
];

/** 公布时间是定死的，过了点才有公布值。除了本周，前后各多给一天，什么时候打开都既有公布了的，也有没公布的。 */
function calendar(): CalendarEvent[] {
  const now = bjDateTime(Date.now());
  const today = Date.parse(now.slice(0, 10)) / 86_400_000;
  const weekday = (day: number) => (day + 3) % 7; // 1970-01-01 是周四；周一算 0
  return Array.from({ length: 9 }, (_, i) => today - weekday(today) - 1 + i).flatMap((day) =>
    RELEASES[weekday(day)]!.map(([time, title, star, previous, consensus, actual]) => {
      const pub_time = `${new Date(day * 86_400_000).toISOString().slice(0, 10)} ${time}`;
      const out = pub_time <= now;
      const affect_txt = !out ? '' : Number(actual) > Number(consensus) ? '利多' : '利空';
      return { pub_time, star, title, previous, consensus, actual: out ? actual : null, revised: null, affect_txt };
    }),
  );
}

function bjDateTime(ms: number): string {
  const date = new Date(ms + 8 * 60 * 60 * 1_000);
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
}

/** cursor 是上一页最后一条的毫秒时间戳，和页面自己翻页用的写法一样。 */
function page<T extends { time: string }>(items: T[], size: number, cursor?: unknown): Paged<T> {
  const older = cursor === undefined ? items : items.filter((item) => Date.parse(item.time) < Number(cursor));
  const shown = older.slice(0, size);
  const more = older.length > size;
  return { items: shown, next_cursor: more ? String(Date.parse(shown.at(-1)!.time)) : null, has_more: more };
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
