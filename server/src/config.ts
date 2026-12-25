import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { UNIVERSE_CODES, parseCodes, type Scope } from './core/universe.js';

// 无论从仓库根还是 server/ 启动，都能找到同一份 .env（Railway 上则走真实环境变量）
const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');
for (const p of [
  path.resolve(process.cwd(), '.env'),
  path.resolve(here, '../../.env'),
  path.resolve(here, '../../../.env'),
]) {
  dotenv.config({ path: p, override: false, quiet: true });
}
const stateDir = resolveStateDir(process.env.STATE_DIR);

interface NumberOptions {
  min?: number;
  max?: number;
  integer?: boolean;
}

/** 对来自不同部署平台的字符串环境变量做同一套容错和边界保护。 */
export function parseNumber<F>(v: string | undefined, fallback: F, options: NumberOptions = {}): number | F {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const value = options.integer ? Math.trunc(n) : n;
  if (options.min !== undefined && value < options.min) return fallback;
  if (options.max !== undefined && value > options.max) return fallback;
  return value;
}

export function parseBoolean<F>(v: string | undefined, fallback: F): boolean | F {
  if (v === undefined || v.trim() === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  return fallback;
}

/** 支持单域名和逗号分隔的多前端部署；同源模式保持为空。 */
export function parseOrigins(v: string | undefined): string[] {
  return [
    ...new Set(
      (v ?? '')
        .split(',')
        .map((origin) => origin.trim().replace(/\/+$/, ''))
        .filter(Boolean),
    ),
  ];
}

/** 写了却用不上的配置项，启动时逐条说出来。悄悄换成默认值的话，DAILY_TOOL_LIMIT=1,000 实际跑的是 1500，没人知道。 */
export const configWarnings: string[] = [];

/** 读一项配置。parse 读不懂时返回 null，换成默认值。 */
function setting<T>(name: string, fallback: T, parse: (raw: string) => T | null): T {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = parse(raw);
  if (value === null) configWarnings.push(`${name} 填的值用不了，按默认的 ${String(fallback)} 运行`);
  return value ?? fallback;
}

const numberOf = (name: string, fallback: number, options?: NumberOptions): number =>
  setting(name, fallback, (raw) => parseNumber(raw, null, options));
const flagOf = (name: string, fallback: boolean): boolean => setting(name, fallback, (raw) => parseBoolean(raw, null));

export const config = {
  host: process.env.HOST?.trim() || '0.0.0.0',
  port: numberOf('PORT', 8080, { min: 1, max: 65_535, integer: true }),
  nodeEnv: process.env.NODE_ENV ?? 'development',
  demoMode: flagOf('DEMO_MODE', false),
  corsOrigins: parseOrigins(process.env.CORS_ORIGIN),
  /**
   * 前面隔着几层反向代理，访客地址就从 X-Forwarded-For 倒数第几个取。
   * 直接对外时必须填 0，否则谁都能自己编一个地址绕过访客限流；Railway 是一层。
   */
  proxyHops: numberOf('TRUST_PROXY_HOPS', 1, { min: 0, max: 10, integer: true }),
  stateDir,

  /** 金十数据 MCP。 */
  jin10: {
    url: process.env.JIN10_MCP_URL ?? 'https://mcp.jin10.com/mcp',
    token: process.env.JIN10_TOKEN ?? '',
    protocolVersion: process.env.MCP_PROTOCOL_VERSION?.trim() || '2025-11-25',
  },

  /** 智堡 Wisburg MCP（官方也支持 ?api_key= 查询参数，这里用 Bearer 头，不会泄漏到日志）。 */
  wisburg: {
    /**
     * 实时连接必须显式开启。默认关闭，避免权限到期后因环境里残留旧 token 而继续发起请求。
     * 本地 Matrix 查询不依赖这个开关。
     */
    liveEnabled: flagOf('WISBURG_LIVE_ENABLED', false),
    url: process.env.WISBURG_MCP_URL ?? 'https://mcp.wisburg.com/mcp',
    token: process.env.WISBURG_TOKEN ?? '',
    protocolVersion: process.env.MCP_PROTOCOL_VERSION?.trim() || '2025-11-25',
    /** 智堡未公布每日上限，这里给一个保守的本地保护值，可用环境变量覆盖。 */
    dailyLimit: numberOf('WISBURG_DAILY_LIMIT', 1000, { min: 1, max: 1_000_000, integer: true }),
  },

  /** 智堡研报 Matrix：SQLite 本地库 + 可恢复批量同步。 */
  matrix: {
    dbPath: resolveMatrixPath(process.env.MATRIX_DB_PATH, stateDir),
    readOnly: flagOf('MATRIX_READ_ONLY', false),
    publicContent: flagOf('MATRIX_PUBLIC_CONTENT', false),
    autoSync: flagOf('WISBURG_MATRIX_AUTO_SYNC', false),
    pageSize: numberOf('WISBURG_SYNC_PAGE_SIZE', 100, { min: 1, max: 100, integer: true }),
    maxPagesPerSource: numberOf('WISBURG_SYNC_MAX_PAGES_PER_SOURCE', 900, {
      min: 0,
      max: 1_000_000,
      integer: true,
    }),
    maxTotalDetails: numberOf('WISBURG_SYNC_MAX_DETAIL_CALLS', 480, {
      min: 0,
      max: 1_000_000,
      integer: true,
    }),
    maxReportDetails: numberOf('WISBURG_SYNC_MAX_REPORT_DETAILS', 240, {
      min: 0,
      max: 1_000_000,
      integer: true,
    }),
    maxArticleDetails: numberOf('WISBURG_SYNC_MAX_ARTICLE_DETAILS', 240, {
      min: 0,
      max: 1_000_000,
      integer: true,
    }),
    concurrency: numberOf('WISBURG_SYNC_CONCURRENCY', 4, { min: 1, max: 12, integer: true }),
    adminToken: process.env.MATRIX_ADMIN_TOKEN?.trim() ?? '',
  },

  quota: {
    dailyLimit: numberOf('DAILY_TOOL_LIMIT', 1500, { min: 1, max: 1_000_000, integer: true }),
    reserveRatio: numberOf('QUOTA_RESERVE_RATIO', 0.1, { min: 0, max: 0.95 }),
    /**
     * 访客临时触发的调用（翻历史 K 线、加载更早的快讯、点开没人看过的品种）最多占可用额度的比例。
     * 其余留给常驻轮询，保证再怎么点也不会让所有人的行情停到第二天。
     */
    onDemandRatio: numberOf('QUOTA_ON_DEMAND_RATIO', 0.3, { min: 0, max: 1 }),
    /**
     * 额度要铺满多少小时。24 = 全天候常驻：
     *   86400s ÷ (1500 × 0.9) = 64s / 次，正好把日额度拉满且不会提前耗尽。
     */
    sustainHours: numberOf('SUSTAIN_HOURS', 24, { min: 0.25, max: 168 }),
    /** 24/7 模式：没有任何浏览器连着也继续刷新，保证随时打开都是新的。 */
    pollWhenIdle: flagOf('POLL_WHEN_IDLE', true),
    /** 平时的覆盖范围：full 是全部品种，core 只盯核心的 9 个。页面上的按钮只能临时改。 */
    scope: setting<Scope>('COVERAGE_SCOPE', 'full', (raw) => (['core', 'full'] as const).find((s) => s === raw.toLowerCase()) ?? null),
    /** 是否始终覆盖总览宇宙（而不是只覆盖当前订阅）。 */
    alwaysOnUniverse: flagOf('ALWAYS_ON_UNIVERSE', true),
    /** 前台聚焦品种的额外权重倍数。 */
    focusBoost: numberOf('FOCUS_BOOST', 6, { min: 0.1, max: 100 }),
  },

  watchlist: setting('DEFAULT_WATCHLIST', parseCodes('XAUUSD,XAGUSD,USOIL,UKOIL,USDCNH,USDJPY,EURUSD,COPPER'), (raw) => {
    const codes = parseCodes(raw);
    return codes.length ? codes : null;
  }),

  universe: UNIVERSE_CODES,

  /**
   * 各轮询任务最快多久一次（毫秒）。平时由调度器按剩余额度算间隔，24 小时模式下稳定在 64 秒附近；
   * 这里只防止额度有富余时刷得过快。
   */
  poll: {
    quote: { min: 30_000 },
    kline: { min: 30_000 },
    flash: { min: 30_000 },
    news: { min: 60_000 },
    calendar: { min: 300_000 },
  },
} as const;

export function assertConfig(): void {
  if (!config.demoMode && !config.jin10.token) {
    throw new Error('缺少 JIN10_TOKEN 环境变量 —— 请复制 .env.example 为 .env 并填入 Bearer Token');
  }
  if (!config.demoMode) assertHttpUrl('JIN10_MCP_URL', config.jin10.url);
  if (!config.demoMode && config.wisburg.liveEnabled && !config.wisburg.token) {
    throw new Error('WISBURG_LIVE_ENABLED=true 时必须配置有效的 WISBURG_TOKEN');
  }
  if (wisburgEnabled()) assertHttpUrl('WISBURG_MCP_URL', config.wisburg.url);
  for (const origin of config.corsOrigins) {
    if (origin !== '*') assertHttpUrl('CORS_ORIGIN', origin);
  }
}

/**
 * 智堡实时连接采用 fail-closed：旧 token 单独存在也不会连接，必须同时显式开启。
 * 缓存 Matrix 始终独立可读，不受此判断影响。
 */
export function shouldConnectWisburg(input: { demoMode: boolean; liveEnabled: boolean; token: string }): boolean {
  return !input.demoMode && input.liveEnabled && Boolean(input.token.trim());
}

export const wisburgEnabled = (): boolean =>
  shouldConnectWisburg({
    demoMode: config.demoMode,
    liveEnabled: config.wisburg.liveEnabled,
    token: config.wisburg.token,
  });

function assertHttpUrl(name: string, raw: string): void {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new Error(`${name} 必须是有效的 http(s) URL`);
  }
}

function resolveStateDir(raw: string | undefined): string {
  const value = raw?.trim() || '.data';
  return path.isAbsolute(value) ? value : path.resolve(projectRoot, value);
}

function resolveMatrixPath(raw: string | undefined, root: string): string {
  const value = raw?.trim();
  if (!value) return path.join(root, 'wisburg-matrix.sqlite');
  return path.isAbsolute(value) ? value : path.resolve(projectRoot, value);
}
