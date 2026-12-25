import type { QuotaLedger } from '../core/quota.js';
import { McpAuthError, McpTransportError } from '../mcp/client.js';
import {
  CATEGORY_TOOL,
  isAccountLimit,
  isCursorLimit,
  LocalBudgetError,
  type ReportCategory,
  type WisburgPage,
  type WisburgService,
  type WisburgTool,
  WISBURG_TOOLS,
} from '../mcp/wisburg.js';
import {
  HEARTBEAT_MS,
  sourceDescriptor,
  SyncBusyError,
  type MatrixStats,
  type MatrixSyncState,
  type ResearchMatrix,
} from './store.js';

export interface MatrixSyncOptions {
  pageSize: number;
  maxPagesPerSource: number;
  maxTotalDetails: number;
  maxReportDetails: number;
  maxArticleDetails: number;
  concurrency: number;
  forceLists?: boolean;
  sources?: string[];
  /** 库正被另一个同步占着时最多等多久，默认不等。 */
  patienceMs?: number;
  shouldStop?: () => boolean;
  onProgress?: (event: MatrixSyncProgress) => void;
}

export interface MatrixSyncProgress {
  phase: 'list' | 'report-detail' | 'article-detail' | 'done';
  source?: string;
  calls: number;
  items: number;
  completed: number;
  failed: number;
  message: string;
}

export interface MatrixSyncResult {
  runId: number;
  listCalls: number;
  listedItems: number;
  reportDetailCalls: number;
  reportDetails: number;
  articleDetailCalls: number;
  articleDetails: number;
  failed: number;
  stopped: boolean;
  /** 还没翻到底的列表来源，以及还没取到的详情篇数；都为空才算真正同步完。 */
  remaining: { lists: string[]; details: number };
  stats: MatrixStats;
}

interface Circuit {
  open: boolean;
  /** 智堡账户级限流，和普通故障分开说。 */
  limited: boolean;
}

type NormalizedOptions = ReturnType<typeof normalizeOptions>;

const DETAIL_SOURCES = ['report-detail', 'article-detail'];
/** 连着这么多次连不上或等不到回音就先停：问题在线路或凭证上，换一篇再试也没用。 */
const OUTAGE_PATIENCE = 3;
/** 连着这么多篇内容本身取不到也停，多半是接口变了。 */
const FAILURE_PATIENCE = 12;

interface Tally {
  calls: number;
  /** 取到的新页数，重看的那一页不算；每个来源的页数上限按它算。 */
  pages: number;
  items: number;
  failed: number;
}

/** 都不填就是从断点接着翻，没有断点则从头。 */
interface WalkPlan {
  /** 先重看这个游标的那一页，再接着往下翻。 */
  rereadFrom?: string;
  /** 只到头部看看：翻到整页都是这个时间之前入库的为止，原来的断点不动。 */
  headSince?: number;
}

interface SourceSpec {
  source: string;
  tool: WisburgTool;
  fetch: (after?: string) => Promise<WisburgPage>;
}

/** 按游标续跑的智堡批量同步器；所有远端调用都先经过 QuotaLedger。 */
export class WisburgMatrixSync {
  private runId: number | null = null;

  constructor(
    private readonly wisburg: WisburgService,
    private readonly ledger: QuotaLedger,
    private readonly matrix: ResearchMatrix,
  ) {}

  /** 不等手上的请求了，马上收尾。只动自己这一次的记录，别的进程可能也在写这个库。 */
  abandon(): void {
    if (this.runId !== null) this.matrix.finishRun(this.runId, 'interrupted', {});
  }

  async run(options: MatrixSyncOptions): Promise<MatrixSyncResult> {
    const normalized = normalizeOptions(options);
    const allSpecs = this.sourceSpecs(normalized.pageSize);
    const known = [...allSpecs.map((spec) => spec.source), ...DETAIL_SOURCES];
    const unknown = (normalized.sources ?? []).filter((source) => !known.includes(source));
    if (unknown.length) throw new Error(`未知的同步来源 ${unknown.join('、')}，可选 ${known.join('、')}`);
    const runId = await this.begin(normalized, {
      pageSize: normalized.pageSize,
      maxPagesPerSource: normalized.maxPagesPerSource,
      maxTotalDetails: normalized.maxTotalDetails,
      maxReportDetails: normalized.maxReportDetails,
      maxArticleDetails: normalized.maxArticleDetails,
      concurrency: normalized.concurrency,
      forceLists: Boolean(normalized.forceLists),
      sources: normalized.sources ?? null,
    });
    this.runId = runId;
    let taken = false;
    const heartbeat = setInterval(() => {
      try {
        taken = !this.matrix.heartbeat(runId);
      } catch {
        // 库正忙，下次再报；真出了问题，后面写数据时自然会抛出来
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    const shouldStop = normalized.shouldStop;
    normalized.shouldStop = () => taken || shouldStop();

    let listCalls = 0;
    let listedItems = 0;
    let failed = 0;
    let reportDetailCalls = 0;
    let reportDetails = 0;
    let articleDetailCalls = 0;
    let articleDetails = 0;

    try {
      const wants = (source: string) => !normalized.sources?.length || normalized.sources.includes(source);
      const specs = allSpecs.filter((spec) => wants(spec.source));
      const listCircuit: Circuit = { open: false, limited: false };
      const listResults = await parallelMap(specs, normalized.concurrency, (spec) =>
        this.syncSource(spec, normalized, listCircuit),
      );
      for (const result of listResults) {
        listCalls += result.calls;
        listedItems += result.items;
        failed += result.failed;
      }

      // 列表和详情共用一个账户额度，列表那边已经被限流，就不必再拿详情去试
      const detailCircuit: Circuit = { open: listCircuit.limited, limited: listCircuit.limited };
      let remainingDetailBudget = normalized.maxTotalDetails;
      const wantsReports = wants('report-detail') && normalized.maxReportDetails > 0;
      const wantsArticles = wants('article-detail') && normalized.maxArticleDetails > 0;
      if (!normalized.shouldStop() && wantsReports) {
        const report = await this.syncDetails(
          'report',
          'get-report-detail',
          Math.min(normalized.maxReportDetails, remainingDetailBudget),
          normalized,
          detailCircuit,
        );
        reportDetailCalls = report.calls;
        reportDetails = report.completed;
        failed += report.failed;
        remainingDetailBudget -= report.calls;
      }

      if (!normalized.shouldStop() && !detailCircuit.open && wantsArticles) {
        const article = await this.syncDetails(
          'article',
          'get-article-detail',
          Math.min(normalized.maxArticleDetails, remainingDetailBudget),
          normalized,
          detailCircuit,
        );
        articleDetailCalls = article.calls;
        articleDetails = article.completed;
        failed += article.failed;
      }

      const stopped = normalized.shouldStop();
      const remaining = {
        lists: listResults.filter((result) => !result.done).map((result) => result.source),
        details:
          (wantsReports ? this.matrix.countPending('report') : 0) +
          (wantsArticles ? this.matrix.countPending('article') : 0),
      };
      const unfinished = remaining.lists.length > 0 || remaining.details > 0;
      const summary = {
        runId,
        listCalls,
        listedItems,
        reportDetailCalls,
        reportDetails,
        articleDetailCalls,
        articleDetails,
        failed,
        stopped,
        remaining,
      };
      this.matrix.finishRun(runId, stopped || failed || unfinished ? 'partial' : 'complete', summary);
      const result: MatrixSyncResult = { ...summary, stats: this.matrix.stats() };
      const left = [
        remaining.lists.length ? `${remaining.lists.length} 个来源没翻到底` : '',
        remaining.details ? `${remaining.details} 篇详情待补` : '',
      ].filter(Boolean);
      const resume = left.length ? `，还有 ${left.join('、')}，下次从检查点接着跑` : '';
      normalized.onProgress({
        phase: 'done',
        calls: listCalls + reportDetailCalls + articleDetailCalls,
        items: listedItems,
        completed: reportDetails + articleDetails,
        failed,
        message: stopped
          ? '同步已安全停止，可从检查点续跑'
          : listCircuit.limited || detailCircuit.limited
            ? `智堡账户被限流，已停止调用${resume}`
            : listCircuit.open || detailCircuit.open
              ? `连不上智堡，已停止调用${resume}`
              : unfinished
                ? `本次的调用上限已到${resume}`
                : '同步完成',
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result = {
        listCalls,
        listedItems,
        reportDetailCalls,
        reportDetails,
        articleDetailCalls,
        articleDetails,
        failed,
      };
      this.matrix.finishRun(runId, 'failed', result, message);
      throw error;
    } finally {
      this.runId = null;
      clearInterval(heartbeat);
    }
  }

  private async begin(options: NormalizedOptions, record: Record<string, unknown>): Promise<number> {
    const deadline = Date.now() + options.patienceMs;
    for (;;) {
      try {
        return this.matrix.startRun(record);
      } catch (error) {
        if (!(error instanceof SyncBusyError) || Date.now() >= deadline || options.shouldStop()) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, options.patienceMs)));
      }
    }
  }

  private sourceSpecs(pageSize: number): SourceSpec[] {
    const reports = (category: ReportCategory): SourceSpec => ({
      source: `report:${category}`,
      tool: CATEGORY_TOOL[category],
      fetch: (after) => this.wisburg.listReports(category, { first: pageSize, ...(after ? { after } : {}) }),
    });
    return [
      reports('ib'),
      reports('company'),
      reports('am'),
      reports('archive'),
      reports('ec'),
      {
        source: 'feed',
        tool: 'list-feed',
        fetch: (after) => this.wisburg.listFeed({ first: pageSize, ...(after ? { after } : {}) }),
      },
      {
        source: 'daily',
        tool: 'list-market-daily',
        fetch: (after) => this.wisburg.listMarketDaily({ first: pageSize, ...(after ? { after } : {}) }),
      },
      {
        source: 'article',
        tool: 'list-articles',
        fetch: (after) => this.wisburg.listArticles({ first: pageSize, ...(after ? { after } : {}) }),
      },
      {
        source: 'image',
        tool: 'list-images',
        fetch: (after) => this.wisburg.listImages({ first: pageSize, ...(after ? { after } : {}) }),
      },
    ];
  }

  /**
   * 同步一个列表来源。
   *
   * 历史没翻完：从断点往更旧的方向接着翻。
   * 历史翻完过：从头检查新内容，翻到整页都是上次翻完之前就有的才停，不必每天重扫全库；
   * 这一步中断后也从断点接着检查，不会退回到重扫。
   *
   * 只看“这一页有没有新的”不够：上次中断前已经存下的几页，会被之后的新内容挤到断点的位置上，
   * 整页都见过却不代表后面没有漏的。
   */
  private async syncSource(
    spec: SourceSpec,
    options: NormalizedOptions,
    circuit: Circuit,
  ): Promise<{ source: string; calls: number; items: number; failed: number; done: boolean }> {
    const startedAt = Date.now();
    const tally: Tally = { calls: 0, pages: 0, items: 0, failed: 0 };
    if (options.forceLists) this.matrix.resetSyncState(spec.source);
    const saved = this.matrix.getSyncState(spec.source);
    // 每页条数变了，页码就对不上原来的位置，从头翻一遍才不会跳过一段
    if (saved.pageSize && saved.pageSize !== options.pageSize) saved.cursor = null;
    const walk = (state: MatrixSyncState, plan: WalkPlan = {}) => this.walkPages(spec, state, plan, options, circuit, tally);
    const recheck = (state: MatrixSyncState) => walk({ ...state, cursor: null, completed: false });

    let state: MatrixSyncState;
    if (saved.completed || saved.cursor === null) {
      state = await recheck(saved);
    } else {
      // 上游每撤下一篇，后面的都往前挪一位。从上次的最后一页接起，挪上来的那几篇才不会正好被跳过
      state = await walk(saved, saved.lastPage === null ? {} : { rereadFrom: saved.lastPage });
      if (state.completed) {
        // 接着上次的断点翻完之后，头部在这段时间里可能又有新内容
        if (saved.lastPage !== '') state = await recheck(state);
      } else if (saved.lastError && state.lastError && state.pages === saved.pages) {
        // 断点那一页上次就取不到，这次还是。先把头部的新内容补进来，断点留着下次再试，不让一页坏的挡住整个来源
        state = await walk(state, { headSince: startedAt });
      }
    }
    return { source: spec.source, calls: tally.calls, items: tally.items, failed: tally.failed, done: state.completed };
  }

  private async walkPages(
    spec: SourceSpec,
    start: MatrixSyncState,
    { rereadFrom, headSince }: WalkPlan,
    options: NormalizedOptions,
    circuit: Circuit,
    tally: Tally,
  ): Promise<MatrixSyncState> {
    let state = start;
    let cursor = rereadFrom ?? (headSince ? '' : (start.cursor ?? ''));
    let rereading = rereadFrom !== undefined;
    let ended = false;
    /** 在这之前入库的才算见过，0 表示一直翻到底。 */
    const settledAt = headSince ? headSince - 1 : start.caughtUpAt;
    const report = (message: string) =>
      options.onProgress({
        phase: 'list',
        source: spec.source,
        calls: tally.calls,
        items: tally.items,
        completed: state.completed ? 1 : 0,
        failed: tally.failed,
        message: `${spec.source} ${message}`,
      });
    const save = (patch: Partial<MatrixSyncState>) => {
      state = { ...state, ...patch, pageSize: options.pageSize, lastSyncedAt: Date.now() };
      this.matrix.saveSyncState(state);
    };
    /** 这一趟翻到头了：看头部的把原来的断点放回去，其余的记为全部翻完。 */
    const finish = (patch: Partial<MatrixSyncState>) => {
      ended = true;
      const { cursor: at, lastPage, lastError } = start;
      save(headSince ? { ...patch, cursor: at, lastPage, lastError } : { ...patch, completed: true, cursor: null, lastPage: null, caughtUpAt: Date.now() });
    };

    const seenCursors = new Set<string>();
    while (
      !ended &&
      tally.pages < options.maxPagesPerSource &&
      !options.shouldStop() &&
      !circuit.open &&
      this.ledger.canSpend(spec.tool)
    ) {
      if (cursor && seenCursors.has(cursor)) {
        finish({ lastError: `游标重复：${cursor}` });
        break;
      }
      seenCursors.add(cursor);

      let page: WisburgPage;
      try {
        page = await spec.fetch(cursor || undefined);
        tally.calls += 1;
      } catch (error) {
        if (error instanceof LocalBudgetError) break;
        const message = messageOf(error);
        const calls = state.calls + 1;
        tally.calls += 1;
        if (isCursorLimit(error)) {
          finish({ calls, lastError: '已达智堡服务端分页上限' });
          report('已达智堡服务端分页上限');
          break;
        }
        if (isAccountLimit(error)) this.trip(circuit, true);
        else if (error instanceof McpAuthError) this.trip(circuit, false);
        tally.failed += 1;
        save({ calls, lastError: message });
        report(`失败：${message}`);
        break;
      }

      let newItems = 0;
      let settled = settledAt > 0;
      try {
        for (const item of page.items) {
          const seen = this.matrix.firstSeenAt(sourceDescriptor(spec.source, item.id).docKey);
          if (seen === null) newItems += 1;
          if (seen === null || seen > settledAt) settled = false;
          this.matrix.upsertWisburgItem(spec.source, item);
        }
      } catch (error) {
        // 写库失败（磁盘满、库损坏）是本机的问题，其余来源也不必再花额度
        circuit.open = true;
        throw error;
      }
      tally.items += newItems;
      if (!rereading) tally.pages += 1;

      const next = page.next_cursor;
      const progress = {
        pages: state.pages + (rereading ? 0 : 1),
        items: state.items + newItems,
        calls: state.calls + 1,
        lastError: null,
      };
      if (!page.has_more || !next || page.items.length === 0 || next === cursor || settled) {
        finish(progress);
      } else {
        save({ ...progress, cursor: next, lastPage: cursor });
        cursor = next;
        rereading = false;
      }
      report(`第 ${state.pages} 页，累计 ${state.items} 条`);
    }
    return state;
  }

  private async syncDetails(
    kind: 'report' | 'article',
    tool: 'get-report-detail' | 'get-article-detail',
    configuredMax: number,
    options: NormalizedOptions,
    circuit: Circuit,
  ): Promise<{ calls: number; completed: number; failed: number }> {
    if (circuit.open) return { calls: 0, completed: 0, failed: 0 };
    const budget = Math.min(configuredMax, this.ledger.spendable(tool));
    if (budget <= 0) return { calls: 0, completed: 0, failed: 0 };
    const pending = this.matrix.pendingDetails(kind, budget);
    let cursor = 0;
    let calls = 0;
    let completed = 0;
    let failed = 0;
    let badDocuments = 0;
    let outages = 0;
    /** 这一轮还没有一篇成功过，分不清是线路慢还是它们太大，先不记在它们头上。 */
    const slow: string[] = [];

    const worker = async () => {
      while (!options.shouldStop() && !circuit.open && this.ledger.canSpend(tool) && calls < budget) {
        const item = pending[cursor++];
        if (!item) return;
        calls += 1;
        const detail = await (
          kind === 'report'
            ? this.wisburg.getReport(item.external_id, item.category as ReportCategory)
            : this.wisburg.getArticle(item.external_id)
        ).catch((error: unknown) => {
          failed += 1;
          const limited = isAccountLimit(error);
          const timeout = error instanceof McpTransportError && error.kind === 'timeout';
          const outage = isOutage(error);
          // 限流和断线不代表这篇文档坏了，不占用它的三次机会；超时要看同一轮里别的文档取不取得到
          this.matrix.markDetailError(item.doc_key, messageOf(error), timeout ? completed > 0 : !limited && !outage);
          if (timeout && !completed) slow.push(item.doc_key);
          if (limited) this.trip(circuit, true);
          else if (error instanceof McpAuthError || (outage && ++outages >= OUTAGE_PATIENCE)) this.trip(circuit, false);
          else if (!outage && ++badDocuments >= FAILURE_PATIENCE) this.trip(circuit, false);
          return null;
        });
        if (detail) {
          try {
            this.matrix.upsertDetail(item.doc_key, detail);
          } catch (error) {
            // 写库失败（磁盘满、库损坏）是本机的问题，继续下载只会白花额度
            circuit.open = true;
            throw error;
          }
          completed += 1;
          badDocuments = 0;
          outages = 0;
          for (const key of slow.splice(0)) this.matrix.countDetailAttempt(key);
        }
        if ((completed + failed) % 20 === 0 || completed + failed === pending.length) {
          options.onProgress({
            phase: kind === 'report' ? 'report-detail' : 'article-detail',
            source: kind,
            calls,
            items: pending.length,
            completed,
            failed,
            message: `${kind} 详情 ${completed + failed}/${pending.length}，成功 ${completed}`,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(options.concurrency, pending.length) }, () => worker()));
    return { calls, completed, failed };
  }

  /** 停止本次同步。实测列表与详情入口共享账户级硬限流，任一命中就整组停止。 */
  private trip(circuit: Circuit, limited: boolean): void {
    circuit.open = true;
    if (!limited) return;
    circuit.limited = true;
    this.blockAllWisburgTools();
  }

  private blockAllWisburgTools(): void {
    for (const wisburgTool of WISBURG_TOOLS) this.ledger.markExhausted(wisburgTool);
  }
}

/** 连不上、网关报错、凭证失效：问题不在这篇文档。 */
function isOutage(error: unknown): boolean {
  return error instanceof McpTransportError && error.kind !== 'malformed';
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function normalizeOptions(options: MatrixSyncOptions) {
  return {
    ...options,
    pageSize: Math.min(100, Math.max(1, Math.trunc(options.pageSize))),
    maxPagesPerSource: Math.max(0, Math.trunc(options.maxPagesPerSource)),
    maxTotalDetails: Math.max(0, Math.trunc(options.maxTotalDetails)),
    maxReportDetails: Math.max(0, Math.trunc(options.maxReportDetails)),
    maxArticleDetails: Math.max(0, Math.trunc(options.maxArticleDetails)),
    concurrency: Math.min(12, Math.max(1, Math.trunc(options.concurrency))),
    patienceMs: options.patienceMs ?? 0,
    shouldStop: options.shouldStop ?? (() => false),
    onProgress: options.onProgress ?? (() => undefined),
  };
}

async function parallelMap<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let index = 0;
  const worker = async () => {
    while (true) {
      const current = index++;
      const item = items[current];
      if (item === undefined) return;
      out[current] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}
