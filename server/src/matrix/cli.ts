import path from 'node:path';
import { config, wisburgEnabled } from '../config.js';
import { QuotaLedger } from '../core/quota.js';
import { McpClient } from '../mcp/client.js';
import { WisburgService } from '../mcp/wisburg.js';
import { ResearchMatrix } from './store.js';
import { WisburgMatrixSync, type MatrixSyncProgress } from './sync.js';

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { readOnly } = config.matrix;
  if (readOnly && (args.reindex || !args.stats)) {
    throw new Error('MATRIX_READ_ONLY=true 时只能用 --stats 查看；重建索引和同步都要写库，请先关掉只读');
  }
  const matrix = new ResearchMatrix(config.matrix.dbPath, { readOnly });
  try {
    if (args.reindex) console.log(`重建索引完成：${matrix.reindex()} 篇文档`);
    if (args.stats) console.log(JSON.stringify(matrix.stats(), null, 2));
    if (!args.reindex && !args.stats) await sync(matrix, args);
  } finally {
    matrix.close();
  }
}

async function sync(matrix: ResearchMatrix, args: CliArgs): Promise<void> {
  if (!wisburgEnabled()) {
    throw new Error('智堡实时连接已关闭；只有 WISBURG_LIVE_ENABLED=true 且 token 有效时才能同步研究矩阵');
  }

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

  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      // 按第二次就是真的不想等了；检查点每页都存，最多丢掉在途的这一次
      if (stopping) {
        try {
          job.abandon();
        } finally {
          process.exit(130);
        }
      }
      stopping = true;
      console.log(`\n收到 ${signal}：完成当前请求后保存检查点…（再按一次立即退出）`);
    });
  }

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
      shouldStop: () => stopping,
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
