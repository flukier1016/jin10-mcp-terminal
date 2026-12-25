import type { Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from './app.js';
import { assertConfig, config, configWarnings, wisburgEnabled } from './config.js';
import { StreamBus } from './core/bus.js';
import { QuotaLedger } from './core/quota.js';
import { Scheduler } from './core/scheduler.js';
import { demoMatrix } from './matrix/demo.js';
import { ResearchMatrix } from './matrix/store.js';
import { WisburgMatrixSync } from './matrix/sync.js';
import { McpClient } from './mcp/client.js';
import { DemoJin10Client } from './mcp/demo.js';
import { Jin10Service, TOOLS } from './mcp/jin10.js';
import { WisburgService, WISBURG_TOOLS } from './mcp/wisburg.js';

const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');

/** 容器平台通常只等 10 秒就强杀，赶在那之前自己退出。 */
const SHUTDOWN_LIMIT_MS = 8_000;

async function main(): Promise<void> {
  for (const warning of configWarnings) log(`⚠️  ${warning}`);
  assertConfig();
  const matrix = openMatrix();

  // ── 数据源 1：金十数据（实时行情 / 快讯 / 资讯 / 日历） ──────────
  const jin10Mcp = config.demoMode ? null : connect('金十', config.jin10);
  if (!jin10Mcp) log('演示模式已启用：行情、资讯和研究矩阵都是本地演示数据，不连接金十或智堡，也不打开真实的研究库');
  const ledger = new QuotaLedger(
    config.quota.dailyLimit,
    config.quota.reserveRatio,
    config.quota.sustainHours,
    path.join(config.stateDir, config.demoMode ? 'demo-quota.json' : 'jin10-quota.json'),
    config.quota.onDemandRatio,
  );
  const jin10 = new Jin10Service(jin10Mcp ?? new DemoJin10Client(), ledger);
  const bus = new StreamBus();
  const scheduler = new Scheduler(jin10, ledger, bus, log);

  // ── 数据源 2：智堡 Wisburg（研报 / 文章 / 市场日报 / 图表） ──────
  const wisburgMcp = wisburgEnabled() ? connect('智堡', config.wisburg) : null;
  const wisburgLedger = new QuotaLedger(
    config.wisburg.dailyLimit,
    config.quota.reserveRatio,
    config.quota.sustainHours,
    wisburgMcp ? path.join(config.stateDir, 'wisburg-quota.json') : undefined,
  );
  const wisburg = wisburgMcp
    ? { service: new WisburgService(wisburgMcp, wisburgLedger), ledger: wisburgLedger }
    : null;
  if (!wisburg) {
    log(
      config.demoMode
        ? '演示模式下智堡实时研究模块已停用'
        : config.wisburg.liveEnabled
          ? '未配置 WISBURG_TOKEN，智堡实时研究模块已停用'
          : '智堡实时连接已关闭；本地缓存 Matrix 只读 API 保持可用',
    );
  }

  // ── HTTP ────────────────────────────────────────────────────────
  const app = createApp({ jin10, ledger, scheduler, bus, matrix, wisburg, webDist, log });
  // 先占住端口再开始轮询：端口被另一个实例占着时直接退出，不能一边打不开页面一边花额度
  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(config.port, config.host, (err?: Error) => (err ? reject(err) : resolve(s)));
  }).catch((err: unknown) => {
    matrix?.close();
    throw err;
  });
  scheduler.start();

  const cov = scheduler.coverage();
  log(`金十实时终端已启动 → http://localhost:${config.port}（监听 ${config.host}）`);
  log(
    `额度策略: 每工具 ${config.quota.dailyLimit}/天，保留 ${Math.round(config.quota.reserveRatio * 100)}%，` +
      `铺满 ${config.quota.sustainHours}h ⇒ 行情 ${Math.round(cov.quoteIntervalMs / 1000)}s/次、K线 ${Math.round(cov.klineIntervalMs / 1000)}s/次`,
  );
  log(`覆盖 ${cov.codes} 个品种，普通品种整轮刷新约 ${Math.round(cov.cycleMs / 60000)} 分钟；24/7 常驻=${config.quota.pollWhenIdle}`);

  if (jin10Mcp) {
    jin10Mcp.on('notification', (method: string, params: unknown) => {
      log(`金十通知: ${method}`);
      if (method === 'notifications/resources/list_changed') {
        scheduler.refreshCodes();
      } else if (method === 'notifications/message') {
        log(`金十日志: ${String(JSON.stringify(params)).slice(0, 300)}`);
      }
    });
    void introduce(jin10Mcp, '金十', TOOLS).then((ok) => {
      jin10Mcp.openNotificationStream();
      return ok ? jin10Mcp.setLogLevel('info').catch(() => undefined) : undefined;
    });
  }
  if (wisburgMcp) void introduce(wisburgMcp, '智堡', WISBURG_TOOLS);

  let stopMatrixSync = false;
  const matrixJob =
    config.matrix.autoSync && !config.matrix.readOnly && matrix && wisburg
      ? new WisburgMatrixSync(wisburg.service, wisburg.ledger, matrix)
      : null;
  const matrixSync = matrixJob && syncMatrix(matrixJob, () => stopMatrixSync);

  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`收到 ${sig}，正在退出…`);
    setTimeout(() => {
      try {
        matrixJob?.abandon();
      } finally {
        process.exit(0);
      }
    }, SHUTDOWN_LIMIT_MS).unref();
    stopMatrixSync = true;
    scheduler.stop();
    bus.closeAll();
    const closed = new Promise((resolve) => server.close(resolve));
    await matrixSync;
    await Promise.allSettled([closed, jin10Mcp?.close(), wisburgMcp?.close()]);
    matrix?.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

/** 研究矩阵打不开（文件缺失、损坏、权限不对）不应拖垮行情终端：停用这一块，日志里写明原因。 */
function openMatrix(): ResearchMatrix | null {
  if (config.demoMode) return demoMatrix();
  try {
    return new ResearchMatrix(config.matrix.dbPath, { readOnly: config.matrix.readOnly });
  } catch (err) {
    log(`⚠️  研究矩阵打不开，该模块已停用: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function connect(tag: string, source: { url: string; token: string; protocolVersion: string }): McpClient {
  const client = new McpClient({
    url: source.url,
    token: source.token,
    protocolVersion: source.protocolVersion,
    clientName: 'jin10-mcp-terminal',
    clientVersion: '1.0.0',
  });
  client.on('status', changesOf(`${tag} MCP 状态`));
  client.on('reconnect', (why: string) => log(`${tag} MCP 会话重建: ${why}`));
  client.on('notifyStream', changesOf(`${tag} MCP 推送流`));
  client.on('ready', (info: { serverInfo?: { name?: string; version?: string } | null }) => {
    log(`${tag} MCP 就绪: ${info.serverInfo?.name ?? 'unknown'} v${info.serverInfo?.version ?? '?'}`);
  });
  return client;
}

/** 只记变化。每次重试都记“连接中”“断开”的话，上游断一整天要写几千行，真正要看的就埋掉了。 */
function changesOf(what: string): (state: string) => void {
  let last = 'connecting';
  return (state) => {
    if (state === 'connecting' || state === last) return;
    last = state;
    log(`${what}: ${state}`);
  };
}

/** 核对一遍工具清单。连不上只记日志：页面照常打开，各条通道自己会一直重试。 */
async function introduce(client: McpClient, tag: string, expected: readonly string[]): Promise<boolean> {
  try {
    const names = (await client.listTools()).map((t) => t.name);
    log(`${tag}工具 ${names.length} 个: ${names.join(', ')}`);
    const missing = expected.filter((name) => !names.includes(name));
    if (missing.length) log(`⚠️  ${tag}缺少预期工具: ${missing.join(', ')}`);
    return true;
  } catch (err) {
    log(`⚠️  ${tag}暂时连不上，会自动重试: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function syncMatrix(sync: WisburgMatrixSync, shouldStop: () => boolean): Promise<void> {
  return sync
    .run({
      pageSize: config.matrix.pageSize,
      maxPagesPerSource: config.matrix.maxPagesPerSource,
      maxTotalDetails: config.matrix.maxTotalDetails,
      maxReportDetails: config.matrix.maxReportDetails,
      maxArticleDetails: config.matrix.maxArticleDetails,
      concurrency: config.matrix.concurrency,
      // 上一个进程被强行结束后，库要过一会儿才算空出来；自动同步每次启动只跑一次，值得等
      patienceMs: 180_000,
      shouldStop,
      onProgress: (event) => {
        if (event.phase === 'done' || event.failed || event.completed || event.calls % 10 === 0) {
          log(`Matrix ${event.phase}: ${event.message}`);
        }
      },
    })
    .then(({ stats: _stats, ...result }) => log(`Matrix 自动同步结束: ${JSON.stringify(result)}`))
    .catch((err) => log(`⚠️  Matrix 自动同步失败: ${err instanceof Error ? err.message : String(err)}`));
}

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
