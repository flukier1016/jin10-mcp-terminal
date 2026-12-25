import fs from 'node:fs';
import path from 'node:path';
import { config, configWarnings, wisburgEnabled } from '../config.js';
import { QuotaLedger } from '../core/quota.js';
import { McpClient } from '../mcp/client.js';
import { WisburgService } from '../mcp/wisburg.js';
import { ResearchMatrix } from './store.js';
import { WisburgMatrixSync, type MatrixSyncProgress } from './sync.js';

/** 有的终端里 npm 会把一次 Ctrl-C 转成两次发过来，隔得这么近的算同一次。 */
const SAME_PRESS_MS = 500;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  for (const warning of configWarnings) console.error(`⚠️  ${warning}`);
  const { readOnly } = config.matrix;
  if (readOnly && (args.reindex || !args.stats)) {
    throw new Error('MATRIX_READ_ONLY=true 时只能用 --stats 查看；重建索引和同步都要写库，请先关掉只读');
  }
  const syncing = !args.reindex && !args.stats;
  if (syncing && !wisburgEnabled()) {
    throw new Error('智堡实时连接已关闭；只有 WISBURG_LIVE_ENABLED=true 且 token 有效时才能同步研究矩阵');
  }
  // 打开一个不存在的库会顺手建一个空的，路径写错了也看不出来
  if (!syncing && !fs.existsSync(config.matrix.dbPath)) {
    throw new Error(`数据库不存在：${config.matrix.dbPath}。请检查 MATRIX_DB_PATH，或者先跑一次 matrix:sync`);
  }
  const matrix = new ResearchMatrix(config.matrix.dbPath, { readOnly });
  try {
    if (args.reindex) console.log(`重建索引完成：${matrix.reindex()} 篇文档`);
    if (args.stats) console.log(JSON.stringify(matrix.stats(), null, 2));
    if (syncing) await sync(matrix, args);
  } finally {
    matrix.close();
  }
}

async function sync(matrix: ResearchMatrix, args: CliArgs): Promise<void> {
  const mcp = new McpClient({
    url: config.wisburg.url,
    token: config.wisburg.token,
    protocolVersion: config.wisburg.protocolVersion,
    clientName: 'jin10-wisburg-matrix-sync',
    clientVersion: '1.0.0',
  });
  const ledger = new QuotaLedger(
    config.wisburg.dailyLimit,
    config.quota.reserveRatio,
    config.quota.sustainHours,
    path.join(config.stateDir, 'wisburg-quota.json'),
  );
  const job = new WisburgMatrixSync(new WisburgService(mcp, ledger), ledger, matrix);

  /** 不等了，马上走。检查点每页都存，最多丢掉在途的这几次。 */
  const leave = (code: number) => {
    try {
      job.abandon();
    } finally {
      process.exit(code);
    }
  };
  let stoppedAt = 0;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (!stoppedAt) {
        stoppedAt = performance.now();
        console.log(`\n收到 ${signal}：完成当前请求后保存检查点…（再按一次立即退出）`);
      } else if (performance.now() - stoppedAt > SAME_PRESS_MS) {
        leave(130);
      }
    });
  }
  // 终端窗口关了：没人看着，也没法再按一次
  process.on('SIGHUP', () => leave(129));

  try {
    const tools = await mcp.listTools();
    console.log(`智堡连接成功：${tools.length} 个工具；数据库 ${config.matrix.dbPath}`);
    const result = await job.run({
      pageSize: args.pageSize ?? config.matrix.pageSize,
      maxPagesPerSource: args.maxPages ?? config.matrix.maxPagesPerSource,
      maxTotalDetails: args.totalDetails ?? config.matrix.maxTotalDetails,
      maxReportDetails: args.reportDetails ?? config.matrix.maxReportDetails,
      maxArticleDetails: args.articleDetails ?? config.matrix.maxArticleDetails,
      concurrency: args.concurrency ?? config.matrix.concurrency,
      forceLists: args.resetLists,
      ...(args.sources ? { sources: args.sources } : {}),
      patienceMs: 5_000,
      shouldStop: () => stoppedAt > 0,
      onProgress: logProgress,
    });
    console.log(JSON.stringify(result, null, 2));
    // 一次都没成功时返回非零，定时任务才知道要报警；部分失败会从检查点续上，不算
    const calls = result.listCalls + result.reportDetailCalls + result.articleDetailCalls;
    if (result.failed > 0 && result.failed >= calls) process.exitCode = 1;
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

interface CliArgs {
  stats: boolean;
  reindex: boolean;
  resetLists: boolean;
  pageSize?: number;
  maxPages?: number;
  totalDetails?: number;
  reportDetails?: number;
  articleDetails?: number;
  concurrency?: number;
  sources?: string[];
}

function parseArgs(values: string[]): CliArgs {
  const out: CliArgs = { stats: false, reindex: false, resetLists: false };
  let syncOnly = '';
  for (const arg of values) {
    if (arg === '--stats') out.stats = true;
    else if (arg === '--reindex') out.reindex = true;
    else {
      syncOnly = arg;
      if (arg === '--reset-lists') out.resetLists = true;
      else if (arg.startsWith('--page-size=')) out.pageSize = numberArg(arg, 1);
      else if (arg.startsWith('--max-pages=')) out.maxPages = numberArg(arg);
      else if (arg.startsWith('--detail-calls=')) out.totalDetails = numberArg(arg);
      else if (arg.startsWith('--report-details=')) out.reportDetails = numberArg(arg);
      else if (arg.startsWith('--article-details=')) out.articleDetails = numberArg(arg);
      else if (arg.startsWith('--concurrency=')) out.concurrency = numberArg(arg, 1);
      else if (arg.startsWith('--sources=')) out.sources = listArg(arg);
      else throw new Error(`未知参数 ${arg}`);
    }
  }
  // 一声不吭地忽略掉，会让人以为已经重新翻过了
  if (syncOnly && (out.stats || out.reindex)) {
    throw new Error(`--stats 和 --reindex 不会同步，不能和 ${syncOnly} 一起用；请分两次运行`);
  }
  return out;
}

const valueOf = (arg: string): string => arg.slice(arg.indexOf('=') + 1).trim();

function numberArg(arg: string, min = 0): number {
  const text = valueOf(arg);
  const value = Number(text);
  // 空着的会被 Number 当成 0
  if (!text || !Number.isFinite(value) || value < min) throw new Error(`参数要写一个不小于 ${min} 的数：${arg}`);
  return Math.trunc(value);
}

function listArg(arg: string): string[] {
  const values = valueOf(arg).split(',').map((value) => value.trim()).filter(Boolean);
  if (!values.length) throw new Error(`要写明同步哪几个来源，不写 --sources 就是全部：${arg}`);
  return values;
}

function logProgress(event: MatrixSyncProgress): void {
  if (event.phase === 'list') {
    if (!event.message.includes('跳过') && event.calls % 5 !== 0 && event.completed === 0 && event.failed === 0) return;
  }
  console.log(`[${event.phase}] ${event.message}`);
}

main().catch((err: unknown) => {
  console.error(`失败：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
