import type { QuotaLedger } from '../core/quota.js';
import { McpAuthError, McpTransportError } from '../mcp/client.js';
import {
  CATEGORY_LABEL,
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
  type PendingDetail,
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

/** 一次同步里各路共用的情况，收尾那句话也从这里来。 */
interface Progress {
  /** 不再调用智堡的原因，空着就是还能调。额度和凭证是整个账户的，一处被拒，别处也不用再试。 */
  halted: string;
  failed: number;
  /** 最后一次是怎么失败的。 */
  lastError: string;
  /** 哪几路没做完就先放下了，为什么。 */
  setAside: string[];
}

type NormalizedOptions = ReturnType<typeof normalizeOptions>;

const DETAIL_SOURCES = ['report-detail', 'article-detail'];
/** 连着这么多次连不上或等不到回音就先停：问题在线路上，换一篇再试也没用。 */
const OUTAGE_PATIENCE = 3;
/** 一类研报连着这么多篇取不到正文，就先跳过这一类：可能不在套餐里，也可能接口变了。 */
const FAILURE_PATIENCE = 12;
/** 已经跳过一类、又一篇都没取到过时，别的类先试这么几篇。 */
const PROBE_PATIENCE = 3;

/** 上游回了一张空页。可能真的到底了，也可能是一时没查出来，下次同步还是空的才信；信早了，后面的历史就再也不会去取。 */
const EMPTY_PAGE = '这一页是空的，下次再看是不是真的到底了';
/** 信了之后最多连着翻过这么多张空页，防着上游没完没了地给“下一页”。 */
const MAX_EMPTY_PAGES = 3;
/** 每存这么多条让一让：写一条要重建索引，库大了一页能占住整个进程几百毫秒，行情也跟着停。 */
const BREATH = 10;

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

    const progress: Progress = { halted: '', failed: 0, lastError: '', setAside: [] };
    let listCalls = 0;
    let listedItems = 0;
    let reportDetailCalls = 0;
    let reportDetails = 0;
    let articleDetailCalls = 0;
    let articleDetails = 0;

    try {
      const wants = (source: string) => !normalized.sources?.length || normalized.sources.includes(source);
      // 一页都不让翻，就是只要正文，不算“没翻到底”
      const specs = normalized.maxPagesPerSource ? allSpecs.filter((spec) => wants(spec.source)) : [];
      const listResults = await parallelMap(specs, normalized.concurrency, (spec) =>
        this.syncSource(spec, normalized, progress),
      );
      for (const result of listResults) {
        listCalls += result.calls;
        listedItems += result.items;
      }

      let remainingDetailBudget = normalized.maxTotalDetails;
      const wantsReports = wants('report-detail') && normalized.maxReportDetails > 0;
      const wantsArticles = wants('article-detail') && normalized.maxArticleDetails > 0;
      if (!normalized.shouldStop() && wantsReports) {
        const report = await this.syncDetails(
          'report',
          'get-report-detail',
          Math.min(normalized.maxReportDetails, remainingDetailBudget),
          normalized,
          progress,
        );
        reportDetailCalls = report.calls;
        reportDetails = report.completed;
        remainingDetailBudget -= report.calls;
      }

      if (!normalized.shouldStop() && wantsArticles) {
        const article = await this.syncDetails(
          'article',
          'get-article-detail',
          Math.min(normalized.maxArticleDetails, remainingDetailBudget),
          normalized,
          progress,
        );
        articleDetailCalls = article.calls;
        articleDetails = article.completed;
      }

      const stopped = normalized.shouldStop();
      const remaining = {
        lists: listResults.filter((result) => !result.done).map((result) => result.source),
        details:
          (wantsReports ? this.matrix.countPending('report') : 0) +
          (wantsArticles ? this.matrix.countPending('article') : 0),
      };
      const unfinished = remaining.lists.length > 0 || remaining.details > 0;
      const { failed } = progress;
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
      normalized.onProgress({
        phase: 'done',
        calls: listCalls + reportDetailCalls + articleDetailCalls,
        items: listedItems,
        completed: reportDetails + articleDetails,
        failed,
        message: stopped ? '同步已安全停止，可从检查点续跑' : closingWords(progress, remaining),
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
        failed: progress.failed,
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
    progress: Progress,
  ): Promise<{ source: string; calls: number; items: number; done: boolean }> {
    const startedAt = Date.now();
    const tally: Tally = { calls: 0, pages: 0, items: 0, failed: 0 };
    if (options.forceLists) this.matrix.resetSyncState(spec.source);
    const saved = this.matrix.getSyncState(spec.source);
    // 每页条数变了，页码就对不上原来的位置，从头翻一遍才不会跳过一段
    if (saved.pageSize && saved.pageSize !== options.pageSize) saved.cursor = null;
    // 上次翻完时电脑的钟走快了：按时间已经分不清哪些是那之前入库的，只能重新翻到底
    if (saved.caughtUpAt > startedAt) saved.caughtUpAt = 0;
    const walk = (state: MatrixSyncState, plan: WalkPlan = {}) => this.walkPages(spec, state, plan, options, progress, tally);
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
    return { source: spec.source, calls: tally.calls, items: tally.items, done: state.completed };
  }

  private async walkPages(
    spec: SourceSpec,
    start: MatrixSyncState,
    { rereadFrom, headSince }: WalkPlan,
    options: NormalizedOptions,
    progress: Progress,
    tally: Tally,
  ): Promise<MatrixSyncState> {
    let state = start;
    let cursor = rereadFrom ?? (headSince ? '' : (start.cursor ?? ''));
    let rereading = rereadFrom !== undefined;
    let ended = false;
    let emptyPages = 0;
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

    /** 这一页没取成：断点不动，下次从这里接着来。 */
    const giveUp = (error: unknown) => {
      tally.failed += 1;
      this.recordFailure(progress, error);
      save({ calls: state.calls + 1, lastError: messageOf(error) });
      report(`失败：${messageOf(error)}`);
    };

    const seenCursors = new Set<string>();
    while (
      !ended &&
      tally.pages < options.maxPagesPerSource &&
      !options.shouldStop() &&
      !progress.halted &&
      this.ledger.canSpend(spec.tool)
    ) {
      if (cursor && seenCursors.has(cursor)) {
        finish({ lastError: `游标重复：${cursor}` });
        break;
      }
      seenCursors.add(cursor);

      const calls = state.calls + 1;
      let page: WisburgPage;
      try {
        page = await spec.fetch(cursor || undefined);
      } catch (error) {
        if (error instanceof LocalBudgetError) break;
        tally.calls += 1;
        // 头一页就说超限，不会是翻到底了
        if (cursor && isCursorLimit(error)) {
          finish({ calls, lastError: '已达智堡服务端分页上限' });
          report('已达智堡服务端分页上限');
        } else {
          giveUp(error);
        }
        break;
      }
      tally.calls += 1;
      // 从来没存过东西的来源除外，那多半是真的没有
      if (!page.items.length && start.lastError !== EMPTY_PAGE && state.items > 0) {
        giveUp(new Error(EMPTY_PAGE));
        break;
      }

      let newItems = 0;
      let settled = settledAt > 0 && page.items.length > 0;
      try {
        for (const [i, item] of page.items.entries()) {
          if (i && i % BREATH === 0) await new Promise((resolve) => setImmediate(resolve));
          const seen = this.matrix.firstSeenAt(sourceDescriptor(spec.source, item.id).docKey);
          if (seen === null) newItems += 1;
          if (seen === null || seen > settledAt) settled = false;
          this.matrix.upsertWisburgItem(spec.source, item);
        }
      } catch (error) {
        // 写库失败（磁盘满、库损坏）是本机的问题，其余来源也不必再花额度
        progress.halted = '写不进数据库';
        throw error;
      }
      tally.items += newItems;
      if (!rereading) tally.pages += 1;

      emptyPages = page.items.length ? 0 : emptyPages + 1;
      const next = emptyPages < MAX_EMPTY_PAGES ? page.next_cursor : null;
      const done = { pages: state.pages + (rereading ? 0 : 1), items: state.items + newItems, calls };
      if (rereading && cursor && newItems === page.items.length) {
        // 重看的这一页一篇都不认识：两次之间撤下了不止一页，断点那里已经越过了没看过的，只能从头翻
        save({ ...done, cursor: null, lastPage: null, lastError: null });
        cursor = '';
        rereading = false;
        seenCursors.clear();
      } else if (!next || next === cursor || settled) {
        finish({ ...done, lastError: null });
      } else {
        // 断点只停在有内容的页上，空页下次还要再看一眼
        save(page.items.length ? { ...done, cursor: next, lastPage: cursor, lastError: null } : done);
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
    progress: Progress,
  ): Promise<{ calls: number; completed: number }> {
    const budget = Math.min(configuredMax, this.ledger.spendable(tool));
    if (progress.halted || budget <= 0) return { calls: 0, completed: 0 };
    const pending = this.matrix.pendingDetails(kind);
    const total = Math.min(budget, pending.length);
    const labelOf = (category: string) => (kind === 'article' ? '文章' : CATEGORY_LABEL[category as ReportCategory]);
    // 同时在取的几路可能一起断，得比并发数多才说明是线路的事
    const outagePatience = Math.max(OUTAGE_PATIENCE, options.concurrency);
    let cursor = 0;
    let calls = 0;
    let completed = 0;
    let failed = 0;
    let outages = 0;
    let offline = false;
    /** 赶上断线或超时的几篇。后面还有别的能取到，才说明问题在它们自己身上，记一次失败。 */
    const suspects: string[] = [];
    /** 每一类连着多少篇取不到正文。 */
    const misses = new Map<string, number>();
    /** 最新的一串都取不到时，拿这一类最旧的一篇再验一次：新稿可能只是正文还没上架。 */
    const probes = new Map<string, string>();
    const skipped = new Set<string>();

    const next = (): PendingDetail | undefined => {
      while (pending[cursor] && skipped.has(pending[cursor]!.category)) cursor += 1;
      return pending[cursor++];
    };

    const missed = ({ doc_key: key, category }: PendingDetail) => {
      const count = (misses.get(category) ?? 0) + 1;
      misses.set(category, count);
      if (probes.get(category) !== key) {
        if (probes.has(category) || count < (skipped.size && !completed ? PROBE_PATIENCE : FAILURE_PATIENCE)) return;
        const oldest = pending.findLastIndex((item, i) => i >= cursor && item.category === category && !item.tried);
        const [probe] = oldest < 0 ? [] : pending.splice(oldest, 1);
        if (probe) {
          pending.splice(cursor, 0, probe);
          probes.set(category, probe.doc_key);
          return;
        }
      }
      if (skipped.has(category)) return;
      skipped.add(category);
      progress.setAside.push(`${labelOf(category)}的正文连着取不到，这次先跳过`);
    };

    const worker = async () => {
      while (!options.shouldStop() && !progress.halted && !offline && this.ledger.canSpend(tool) && calls < budget) {
        const item = next();
        if (!item) return;
        calls += 1;
        const detail = await (
          kind === 'report'
            ? this.wisburg.getReport(item.external_id, item.category as ReportCategory)
            : this.wisburg.getArticle(item.external_id)
        ).catch((error: unknown) => {
          failed += 1;
          this.recordFailure(progress, error);
          const documentIsBad = !isAccountLimit(error) && !isOutage(error);
          this.matrix.markDetailError(item.doc_key, messageOf(error), documentIsBad);
          if (documentIsBad) {
            missed(item);
          } else if (!progress.halted) {
            suspects.push(item.doc_key);
            // 别的取得到，只有以前就没成过的又没成，说明不了线路断了
            if ((!item.tried || !completed) && ++outages >= outagePatience) offline = true;
            // 验的那一篇赶上断线，等于没验，再换一篇
            if (probes.get(item.category) === item.doc_key) probes.delete(item.category);
          }
          return null;
        });
        if (detail) {
          try {
            this.matrix.upsertDetail(item.doc_key, detail);
          } catch (error) {
            // 写库失败（磁盘满、库损坏）是本机的问题，继续下载只会白花额度
            progress.halted = '写不进数据库';
            throw error;
          }
          completed += 1;
          outages = 0;
          misses.delete(item.category);
          probes.delete(item.category);
          for (const key of suspects.splice(0)) this.matrix.countDetailAttempt(key);
        }
        if ((completed + failed) % 20 === 0 || completed + failed === total) {
          options.onProgress({
            phase: kind === 'report' ? 'report-detail' : 'article-detail',
            source: kind,
            calls,
            items: total,
            completed,
            failed,
            message: `${kind} 详情 ${completed + failed}/${total}，成功 ${completed}`,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(options.concurrency, pending.length) }, () => worker()));
    if (offline) progress.setAside.push(`取${kind === 'article' ? '文章' : '研报'}正文时连不上智堡，先停了`);
    // 正常取完的话，剩下这几篇也是别人都行、唯独它们不行
    else if (completed && !progress.halted) for (const key of suspects) this.matrix.countDetailAttempt(key);
    return { calls, completed };
  }

  /** 记下一次失败。实测列表与详情入口共享账户级硬限流，凭证也是同一个，碰到这两样就全部停下。 */
  private recordFailure(progress: Progress, error: unknown): void {
    progress.failed += 1;
    progress.lastError = messageOf(error);
    if (isAccountLimit(error)) {
      progress.halted ||= '智堡账户被限流';
      for (const tool of WISBURG_TOOLS) this.ledger.markExhausted(tool);
    } else if (error instanceof McpAuthError) {
      progress.halted ||= '智堡不认这个访问凭证';
    }
  }
}

/** 收尾的那句话：为什么停在这里、还差多少、最后一次是怎么失败的。 */
function closingWords({ halted, failed, lastError, setAside }: Progress, remaining: MatrixSyncResult['remaining']): string {
  const left = [
    remaining.lists.length ? `${remaining.lists.length} 个来源没翻到底` : '',
    remaining.details ? `${remaining.details} 篇详情待补` : '',
  ].filter(Boolean);
  const failures = failed ? `有 ${failed} 次没取到` : '';
  const why = halted
    ? `${halted}，已停止调用`
    : setAside.join('；') || (left.length ? failures || '本次的调用上限已到' : ['同步完成', failures].filter(Boolean).join('，'));
  const resume = left.length ? `，还有 ${left.join('、')}，下次从检查点接着跑` : '';
  return why + resume + (failed ? `。最后一次失败：${lastError}` : '');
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
