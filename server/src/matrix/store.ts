import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { sortableTime } from '../core/time.js';
import type { WisburgDetail, WisburgItem } from '../mcp/wisburg.js';
import { analyzeResearch, extractConclusion, type MatrixTag } from './extract.js';

export type MatrixKind = 'report' | 'article' | 'feed' | 'daily' | 'image';

export interface MatrixDocumentInput {
  docKey: string;
  kind: MatrixKind;
  category: string;
  externalId: string;
  title: string;
  publishedAt: string;
  summary?: string;
  image?: string;
}

export interface MatrixSearchOptions {
  query?: string;
  /** 连正文一起搜。没有正文权限的只能搜看得到的那部分，不然一个词一个词地试，就能把全文问出来。 */
  includeContent?: boolean;
  kind?: string;
  category?: string;
  topic?: string;
  company?: string;
  stance?: string;
  horizon?: string;
  region?: string;
  limit?: number;
  offset?: number;
}

/** 可以用来筛选、分面和交叉统计的维度。 */
export const DIMENSIONS = ['topic', 'group', 'company', 'stance', 'horizon', 'region'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export interface MatrixSyncState {
  source: string;
  cursor: string | null;
  /** 取到断点前最后一页用的游标，空字符串是头一页；null 表示旧版本留下的，不知道。 */
  lastPage: string | null;
  /** cursor 是页码，只在每页条数不变时有意义；0 表示旧版本留下的，不知道。 */
  pageSize: number;
  completed: boolean;
  /** 上一次从头到尾翻完的时间，0 表示还没翻完过。那之前入库的才算“这一页都是旧的，后面不用看了”。 */
  caughtUpAt: number;
  pages: number;
  items: number;
  calls: number;
  lastSyncedAt: number;
  lastError: string | null;
}

export interface MatrixRun {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  status: string;
  resultJson: string;
  error: string | null;
}

/** 库的规模和同步情况。lastError、resultJson、error 可能带上游原文，只给管理员看。 */
export interface MatrixStats {
  documents: number;
  complete: number;
  characters: number;
  oldest: string | null;
  newest: string | null;
  databaseBytes: number;
  byKind: Array<{ key: string; count: number }>;
  byCategory: Array<{ key: string; count: number }>;
  sync: Array<Omit<MatrixSyncState, 'completed' | 'caughtUpAt' | 'pageSize' | 'lastPage'> & { completed: number }>;
  lastRun: MatrixRun | null;
}

/** 等着取正文的一篇。 */
export interface PendingDetail {
  doc_key: string;
  category: string;
  external_id: string;
  /** 1 表示试过没成，可能是它自己取不动，也可能只是赶上断线。 */
  tried: 0 | 1;
}

interface DocumentRow {
  doc_key: string;
  kind: MatrixKind;
  category: string;
  external_id: string;
  title: string;
  published_at: string;
  summary: string;
  conclusion: string;
  content: string;
  image: string;
  url: string;
  fields_json: string;
  detail_status: string;
  char_count: number;
  fetched_at: number;
  updated_at: number;
  error: string;
}

export interface ResearchMatrixOptions {
  /** 缓存专用部署：数据库必须已存在，源文件只读且禁止迁移和业务写入。 */
  readOnly?: boolean;
}

/** 已经有一个同步在写这个库。 */
export class SyncBusyError extends Error {}

/** 同步每隔这么久报一次平安；超过租期没动静，就当它已经被强行结束。 */
export const HEARTBEAT_MS = 20_000;
const LEASE_MS = 90_000;

/** 报平安的时间落在将来，是当时的钟走快了，同样作不得数。 */
const isRecent = (heartbeatAt: number): boolean => Math.abs(Date.now() - heartbeatAt) < LEASE_MS;

/** 连着三次取不到就先放一周再试：可能是还没上架，也可能是套餐后来才升级，不能从此不管。 */
const DETAIL_REST_MS = 7 * 86_400_000;
const DETAIL_DUE = `detail_status != 'complete' AND (detail_attempts < 3 OR updated_at < ?)`;

/** 只读部署抄数据库时，源头一直在变的话最多重抄这么多次。 */
const COPY_TRIES = 10;

/** 没有正文权限时，摘要最多给这么多字：有的来源把整篇正文放在摘要里。 */
const SUMMARY_SHOWN = 1_200;

const SCHEMA_VERSION = 3;
const CREATE_FTS = `
  CREATE VIRTUAL TABLE IF NOT EXISTS matrix_fts USING fts5(
    doc_key UNINDEXED,
    title,
    summary,
    conclusion,
    content,
    tokenize='trigram'
  );
`;
/** 正文和整行存在一起，排序、计数只要碰到整行就得把全库读一遍，所以用得到的列都放进索引。 */
const CREATE_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_matrix_documents_kind_time
    ON matrix_documents(kind, published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_matrix_documents_category_time
    ON matrix_documents(category, published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_matrix_documents_detail
    ON matrix_documents(kind, detail_status, published_at DESC);
  CREATE INDEX IF NOT EXISTS idx_matrix_documents_time
    ON matrix_documents(published_at DESC, doc_key DESC);
  CREATE INDEX IF NOT EXISTS idx_matrix_documents_totals
    ON matrix_documents(kind, category, detail_status, char_count, published_at);
  CREATE INDEX IF NOT EXISTS idx_matrix_tags_facet
    ON matrix_tags(dimension, value, doc_key);
`;

/** 本进程正在用的临时副本。 */
const copies = new Set<string>();

/** 只读部署被强行结束时来不及删临时副本，一份几百 MB，反复重启会把磁盘占满；启动时顺手清掉主人已经不在的。 */
function removeOrphanCopies(): void {
  for (const name of fs.readdirSync(os.tmpdir())) {
    const pid = Number(/^jin10-matrix-(\d+)-\w{6}$/.exec(name)?.[1]);
    const dir = path.join(os.tmpdir(), name);
    // 容器里每次启动都是同一个进程号，所以号码和自己一样、又不是自己建的，也是上一次留下的
    if (!pid || (pid === process.pid ? copies.has(dir) : isRunning(pid))) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 别的用户留下的，删不动就算了
    }
  }
}

/**
 * 抄一份数据库。静态快照通常不含 WAL，有的话一并抄过去，在副本上完成恢复。
 *
 * 源头可能正有别的进程在写。两个文件是先后抄的，中间赶上日志归并，拼起来就是坏库，所以抄完变了就重抄。
 */
function copyDatabase(file: string, target: string): void {
  const parts = ['', '-wal'];
  const stamp = () =>
    parts.map((part) => {
      const stat = fs.statSync(file + part, { throwIfNoEntry: false, bigint: true });
      return stat ? `${stat.ino} ${stat.size} ${stat.mtimeNs}` : '';
    });
  for (let i = 0; i < COPY_TRIES; i++) {
    const before = stamp();
    parts.forEach((part, n) => {
      fs.rmSync(target + part, { force: true });
      if (!before[n]) return;
      try {
        fs.copyFileSync(file + part, target + part);
        fs.chmodSync(target + part, 0o600);
      } catch (error) {
        // 同步刚好跑完，日志并进主文件就没了；下面会发现变了，重抄
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      }
    });
    if (stamp().join() === before.join()) return;
  }
  throw new Error('数据库一直有别的进程在写，抄不出完整的一份；请等同步跑完再启动');
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== 'ESRCH';
  }
}

/** 可迁移的智堡研究 SQLite 矩阵。数据库文件只落在 STATE_DIR，不进入 Git。 */
export class ResearchMatrix {
  private readonly db: Database.Database;
  private readonly runtimeDir: string | null;
  private readonly readOnly: boolean;
  private readonly upsertMetadataTx: (input: MatrixDocumentInput) => void;
  private readonly upsertDetailTx: (docKey: string, detail: WisburgDetail) => void;

  constructor(readonly file: string, options: ResearchMatrixOptions = {}) {
    const readOnly = options.readOnly ?? false;
    this.readOnly = readOnly;
    if (readOnly && file === ':memory:') throw new Error('只读 Matrix 必须使用已存在的数据库文件');
    if (!readOnly && file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });

    let runtimeDir: string | null = null;
    let databaseFile = file;
    if (readOnly) {
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        throw new Error(`只读 Matrix 数据库不存在: ${file}`);
      }
      removeOrphanCopies();
      runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), `jin10-matrix-${process.pid}-`));
      copies.add(runtimeDir);
      databaseFile = path.join(runtimeDir, 'matrix.sqlite');
      try {
        copyDatabase(file, databaseFile);
      } catch (error) {
        fs.rmSync(runtimeDir, { recursive: true, force: true });
        throw error;
      }
    }
    this.runtimeDir = runtimeDir;

    let db: Database.Database | null = null;
    try {
      db = new Database(databaseFile);
      this.db = db;
      db.pragma('busy_timeout = 5000');
      if (readOnly) {
        // Railway Volume 上传的文件归 root 所有；WAL 数据库即使只查询也要创建 -shm。
        // 仅在可写的临时副本上归并日志，再锁死连接，持久卷上的源文件全程不变。
        db.pragma('journal_mode = DELETE');
        // 文件是好的 SQLite 但不是矩阵库（传错文件）时，在启动时就说清楚，而不是每次查询都报错
        db.prepare('SELECT 1 FROM matrix_documents LIMIT 1').get();
        if (db.pragma('user_version', { simple: true }) !== SCHEMA_VERSION) {
          db.exec(CREATE_INDEXES);
          db.transaction(() => this.refreshOldRows())();
        }
        db.pragma('query_only = ON');
      } else {
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');
      }
      db.pragma('foreign_keys = ON');
      if (!readOnly) this.migrate();
    } catch (error) {
      // 文件损坏之类的错误要到第一条语句才暴露；副本动辄几百 MB，不能留在临时目录里
      db?.close();
      if (runtimeDir) fs.rmSync(runtimeDir, { recursive: true, force: true });
      throw error;
    }

    // 事务里都是先读后写。不一开始就拿写锁的话，中途有别的进程写过，SQLite 会直接报 database is locked，连等都不等
    this.upsertMetadataTx = this.db.transaction((input: MatrixDocumentInput) => this.upsertMetadataInner(input)).immediate;
    this.upsertDetailTx = this.db.transaction((docKey: string, detail: WisburgDetail) =>
      this.upsertDetailInner(docKey, detail),
    ).immediate;
  }

  close(): void {
    this.db.close();
    if (this.runtimeDir) fs.rmSync(this.runtimeDir, { recursive: true, force: true });
  }

  /** 重新抽取全部结论和标签，全文索引推倒重建；回退到旧版本写过几天再升级回来，留下的重复索引也靠它清掉。 */
  reindex(): number {
    return this.db
      .transaction(() => {
        // 重建要占着写锁几十秒，正在跑的同步等不到锁就会整轮失败
        if (this.isSyncing()) throw new SyncBusyError('有一个同步正在写这个库，等它结束再重建索引');
        this.db.exec(`DROP TABLE matrix_fts; ${CREATE_FTS} UPDATE matrix_documents SET fts_rowid = NULL;`);
        const keys = this.db.prepare('SELECT doc_key FROM matrix_documents ORDER BY rowid').pluck().all() as string[];
        const read = this.db.prepare('SELECT title, summary, content, category FROM matrix_documents WHERE doc_key = ?');
        for (const key of keys) {
          const { title, summary, content, category } = read.get(key) as Record<'title' | 'summary' | 'content' | 'category', string>;
          const analysis = analyzeResearch(title, summary, content, category);
          this.db.prepare('UPDATE matrix_documents SET conclusion = ? WHERE doc_key = ?').run(analysis.conclusion, key);
          this.replaceTags(key, analysis.tags);
          this.refreshFts(key);
        }
        return keys.length;
      })
      .immediate();
  }

  upsertMetadata(input: MatrixDocumentInput): void {
    this.upsertMetadataTx(input);
  }

  /** 第一次入库的时间，没有这篇时返回 null。 */
  firstSeenAt(docKey: string): number | null {
    const seen = this.db.prepare('SELECT first_seen_at FROM matrix_documents WHERE doc_key = ?').pluck().get(docKey);
    return (seen as number | undefined) ?? null;
  }

  upsertWisburgItem(source: string, item: WisburgItem): string {
    const descriptor = sourceDescriptor(source, item.id);
    this.upsertMetadata({
      ...descriptor,
      externalId: item.id,
      title: item.title,
      publishedAt: item.time,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.image ? { image: item.image } : {}),
    });
    return descriptor.docKey;
  }

  upsertDetail(docKey: string, detail: WisburgDetail): void {
    this.upsertDetailTx(docKey, detail);
  }

  markDetailError(docKey: string, error: string, countAttempt = true): void {
    this.db
      .prepare(`UPDATE matrix_documents SET detail_status = 'error', error = ? WHERE doc_key = ?`)
      .run(error.slice(0, 1_000), docKey);
    if (countAttempt) this.countDetailAttempt(docKey);
  }

  /** 给一篇记一次失败，记满三次就先放下它，从这次算起过一周再试。 */
  countDetailAttempt(docKey: string): void {
    this.db
      .prepare('UPDATE matrix_documents SET detail_attempts = detail_attempts + 1, updated_at = ? WHERE doc_key = ?')
      .run(Date.now(), docKey);
  }

  /**
   * 等着取正文的，按先后排好：重要的分类在前，新的在前，每三篇没试过的夹一篇试过没成的。
   *
   * 试过没成的不能一直挡在前面，但也不能一律排到最后：积压要取好多天，只是赶上一次断线的新稿等不起。
   */
  pendingDetails(kind: 'report' | 'article'): PendingDetail[] {
    const rows = this.db
      .prepare(
        `SELECT doc_key, category, external_id, detail_status = 'error' AS tried
         FROM matrix_documents
         WHERE kind = ? AND ${DETAIL_DUE}
         ORDER BY
           CASE category
             WHEN 'company' THEN 0
             WHEN 'ib' THEN 1
             WHEN 'ec' THEN 2
             WHEN 'am' THEN 3
             WHEN 'archive' THEN 4
             ELSE 5
           END,
           published_at DESC,
           rowid DESC`,
      )
      .all(kind, Date.now() - DETAIL_REST_MS) as PendingDetail[];
    const fresh = rows.filter((row) => !row.tried);
    const tried = rows.filter((row) => row.tried);
    const queue: PendingDetail[] = [];
    for (let i = 0; queue.length < rows.length; i++) queue.push(...fresh.slice(i * 3, i * 3 + 3), ...tried.slice(i, i + 1));
    return queue;
  }

  /** 还有多少篇详情没取到（试过三次仍失败、还没到重试时间的不算）。 */
  countPending(kind: 'report' | 'article'): number {
    return this.db
      .prepare(`SELECT COUNT(*) FROM matrix_documents WHERE kind = ? AND ${DETAIL_DUE}`)
      .pluck()
      .get(kind, Date.now() - DETAIL_REST_MS) as number;
  }

  getSyncState(source: string): MatrixSyncState {
    const row = this.db.prepare('SELECT * FROM matrix_sync_state WHERE source = ?').get(source) as
      | {
          source: string;
          cursor: string | null;
          last_page: string | null;
          page_size: number;
          completed: number;
          caught_up_at: number;
          pages: number;
          items: number;
          calls: number;
          last_synced_at: number;
          last_error: string | null;
        }
      | undefined;
    return row
      ? {
          source: row.source,
          cursor: row.cursor,
          lastPage: row.last_page,
          pageSize: row.page_size,
          completed: Boolean(row.completed),
          caughtUpAt: row.caught_up_at,
          pages: row.pages,
          items: row.items,
          calls: row.calls,
          lastSyncedAt: row.last_synced_at,
          lastError: row.last_error,
        }
      : {
          source,
          cursor: null,
          lastPage: null,
          pageSize: 0,
          completed: false,
          caughtUpAt: 0,
          pages: 0,
          items: 0,
          calls: 0,
          lastSyncedAt: 0,
          lastError: null,
        };
  }

  saveSyncState(state: MatrixSyncState): void {
    this.db
      .prepare(
        `INSERT INTO matrix_sync_state
          (source, cursor, last_page, page_size, completed, caught_up_at, pages, items, calls, last_synced_at, last_error)
         VALUES
          (@source, @cursor, @lastPage, @pageSize, @completed, @caughtUpAt, @pages, @items, @calls, @lastSyncedAt, @lastError)
         ON CONFLICT(source) DO UPDATE SET
          cursor = excluded.cursor,
          last_page = excluded.last_page,
          page_size = excluded.page_size,
          completed = excluded.completed,
          caught_up_at = excluded.caught_up_at,
          pages = excluded.pages,
          items = excluded.items,
          calls = excluded.calls,
          last_synced_at = excluded.last_synced_at,
          last_error = excluded.last_error`,
      )
      .run({ ...state, completed: state.completed ? 1 : 0 });
  }

  resetSyncState(source?: string): void {
    if (source) this.db.prepare('DELETE FROM matrix_sync_state WHERE source = ?').run(source);
    else this.db.prepare('DELETE FROM matrix_sync_state').run();
  }

  /** 登记一次同步。同一个库同时只许跑一个：两边各翻各的会互相覆盖检查点，中间的新内容就漏了。 */
  startRun(options: Record<string, unknown>): number {
    const begin = this.db.transaction(() => {
      if (this.isSyncing()) throw new SyncBusyError('已经有一个同步在写这个库；如果它刚被强行结束，请过两分钟再试');
      const now = Date.now();
      // 被强行结束的同步不会自己收尾，记录会永远停在“进行中”
      this.db.prepare(`UPDATE matrix_runs SET status = 'interrupted' WHERE status = 'running'`).run();
      const result = this.db
        .prepare(
          `INSERT INTO matrix_runs (started_at, heartbeat_at, status, options_json)
           VALUES (?, ?, 'running', ?)`,
        )
        .run(now, now, JSON.stringify(options));
      return Number(result.lastInsertRowid);
    });
    // 库被占着时要不要等由调用方决定。在这里等的话，整个进程都停着，行情也不走了
    this.db.pragma('busy_timeout = 0');
    try {
      return begin.immediate();
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY') throw error;
      throw new SyncBusyError('这个库正被别的程序占着，可能在重建索引，请等它结束再试');
    } finally {
      this.db.pragma('busy_timeout = 5000');
    }
  }

  private isSyncing(): boolean {
    const running = this.db.prepare(`SELECT heartbeat_at FROM matrix_runs WHERE status = 'running'`).pluck().all() as number[];
    return running.some(isRecent);
  }

  /** 报一次平安。返回 false 说明太久没动静（比如电脑睡着了），已经被别的同步接手，该停下来了。 */
  heartbeat(id: number): boolean {
    return (
      this.db
        .prepare(`UPDATE matrix_runs SET heartbeat_at = ? WHERE id = ? AND status = 'running'`)
        .run(Date.now(), id).changes > 0
    );
  }

  finishRun(
    id: number,
    status: 'complete' | 'partial' | 'failed' | 'interrupted',
    result: Record<string, unknown>,
    error: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE matrix_runs
         SET finished_at = ?, status = ?, result_json = ?, error = ?
         WHERE id = ?`,
      )
      .run(Date.now(), status, JSON.stringify(result), error, id);
  }

  stats(): MatrixStats {
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) AS documents,
           COALESCE(SUM(CASE WHEN detail_status = 'complete' THEN 1 ELSE 0 END), 0) AS complete,
           COALESCE(SUM(char_count), 0) AS characters,
           MIN(NULLIF(published_at, '')) AS oldest,
           MAX(NULLIF(published_at, '')) AS newest
         FROM matrix_documents`,
      )
      .get() as Pick<MatrixStats, 'documents' | 'complete' | 'characters' | 'oldest' | 'newest'>;
    const byKind = this.groupCount('kind');
    const byCategory = this.groupCount('category');
    const sync = this.db
      .prepare(
        `SELECT source, cursor, completed, pages, items, calls, last_synced_at AS lastSyncedAt, last_error AS lastError
         FROM matrix_sync_state
         ORDER BY source`,
      )
      .all() as MatrixStats['sync'];
    const lastRun = this.db
      .prepare(
        `SELECT id, started_at AS startedAt, finished_at AS finishedAt, status, result_json AS resultJson, error
         FROM matrix_runs
         ORDER BY id DESC LIMIT 1`,
      )
      .get() as MatrixRun | undefined;
    // 被强行结束的来不及改状态。只读部署不会有同步在跑，“进行中”是拷贝快照时带过来的
    if (lastRun?.status === 'running' && (this.readOnly || !this.isSyncing())) lastRun.status = 'interrupted';
    const databaseBytes = this.file !== ':memory:' && fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    return { ...totals, databaseBytes, byKind, byCategory, sync, lastRun: lastRun ?? null };
  }

  facets(dimension?: string, limit = 40): Array<{ dimension: string; value: string; count: number }> {
    const cap = boundedInteger(limit, 40, 1, 200);
    if (dimension) {
      return this.db
        .prepare(
          `SELECT dimension, value, COUNT(DISTINCT doc_key) AS count
           FROM matrix_tags
           WHERE dimension = ?
           GROUP BY dimension, value
           ORDER BY count DESC, value
           LIMIT ?`,
        )
        .all(dimension, cap) as Array<{ dimension: string; value: string; count: number }>;
    }
    return this.db
      .prepare(
        `WITH ranked AS (
           SELECT
             dimension,
             value,
             COUNT(DISTINCT doc_key) AS count,
             ROW_NUMBER() OVER (
               PARTITION BY dimension
               ORDER BY COUNT(DISTINCT doc_key) DESC, value
             ) AS rank
           FROM matrix_tags
           GROUP BY dimension, value
         )
         SELECT dimension, value, count
         FROM ranked
         WHERE rank <= ?
         ORDER BY dimension, count DESC, value`,
      )
      .all(cap) as Array<{ dimension: string; value: string; count: number }>;
  }

  /** 两个维度的交叉计数，按篇数从多到少；公司这类维度有几千个取值，只给前 limit 格。 */
  grid(
    rowDimension: Dimension = 'topic',
    columnDimension: Dimension = 'stance',
    limit = 2_000,
  ): Array<{ row: string; column: string; count: number }> {
    return this.db
      .prepare(
        `SELECT r.value AS row, c.value AS column, COUNT(DISTINCT r.doc_key) AS count
         FROM matrix_tags r
         JOIN matrix_tags c ON c.doc_key = r.doc_key
         WHERE r.dimension = ? AND c.dimension = ?
         GROUP BY r.value, c.value
         ORDER BY count DESC, r.value, c.value
         LIMIT ?`,
      )
      .all(rowDimension, columnDimension, boundedInteger(limit, 2_000, 1, 10_000)) as Array<{ row: string; column: string; count: number }>;
  }

  search(options: MatrixSearchOptions = {}): { items: Array<Record<string, unknown>>; total: number } {
    const limit = boundedInteger(options.limit, 30, 1, 100);
    const offset = boundedInteger(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const full = options.includeContent ?? false;
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    // 全文索引按三个字一组建，不足三个字的词只能把标题、摘要和结论逐篇读一遍，所以最多只看八个
    const words = termsOf(options.query ?? '').slice(0, 40);
    const indexed = words.filter((term) => [...term].length >= 3);
    const terms = [...indexed, ...words.filter((term) => !indexed.includes(term)).slice(0, 8)];
    if (indexed.length) {
      const match = indexed.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND ');
      conditions.push('d.doc_key IN (SELECT doc_key FROM matrix_fts WHERE matrix_fts MATCH ?)');
      params.push(full ? match : `{title summary conclusion} : (${match})`);
    }
    const summary = full ? 'd.summary' : `SUBSTR(d.summary, 1, ${SUMMARY_SHOWN})`;
    for (const term of terms) {
      // 索引里有正文，没有正文权限的话，命中的词还得真的看得见才算
      if (full && indexed.includes(term)) continue;
      const [contains, pattern] = containing(term);
      conditions.push(`(${['d.title', summary, 'd.conclusion'].map(contains).join(' OR ')})`);
      params.push(pattern, pattern, pattern);
    }

    for (const [column, value] of [
      ['kind', options.kind],
      ['category', options.category],
    ] as const) {
      if (!value) continue;
      conditions.push(`d.${column} = ?`);
      params.push(value);
    }

    for (const [dimension, value] of [
      ['topic', options.topic],
      ['company', options.company],
      ['stance', options.stance],
      ['horizon', options.horizon],
      ['region', options.region],
    ] as const) {
      if (!value) continue;
      conditions.push(
        `EXISTS (
          SELECT 1 FROM matrix_tags tf
          WHERE tf.doc_key = d.doc_key AND tf.dimension = ? AND tf.value = ?
        )`,
      );
      params.push(dimension, value);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    // 先只挑主键，再取这一页的整行：带着整行排序，要把命中的正文全读一遍
    const keys = this.db
      .prepare(`SELECT d.doc_key FROM matrix_documents d ${where} ORDER BY d.published_at DESC, d.doc_key DESC`)
      .pluck()
      .all(...params) as string[];
    const read = this.db.prepare(
      `SELECT doc_key, kind, category, external_id, title, published_at, summary, conclusion, image, url,
              detail_status, char_count, fetched_at, updated_at
       FROM matrix_documents WHERE doc_key = ?`,
    );
    const items = keys.slice(offset, offset + limit).map((key) => {
      const row = read.get(key) as Omit<DocumentRow, 'content' | 'fields_json' | 'error'>;
      return { ...present(row, full), tags: this.tagsFor(key) };
    });
    return { items, total: keys.length };
  }

  getDocument(docKey: string, includeContent = false): Record<string, unknown> | null {
    const row = this.db.prepare('SELECT * FROM matrix_documents WHERE doc_key = ?').get(docKey) as
      | DocumentRow
      | undefined;
    if (!row) return null;
    return {
      ...present(row, includeContent),
      // 上游详情里的原始字段可能带正文片段，和正文同一个权限
      ...(includeContent ? { content: row.content, fields: safeJson(row.fields_json) } : {}),
      tags: this.tagsFor(docKey),
    };
  }

  /** 建表和升级。放在一个事务里：要么全做完，要么没动过；两个进程同时打开旧库时，后到的等前一个做完。 */
  private migrate(): void {
    const version = () => this.db.pragma('user_version', { simple: true });
    if (version() === SCHEMA_VERSION) return;
    this.db.pragma('busy_timeout = 60000');
    this.db
      .transaction(() => {
        if (version() === SCHEMA_VERSION) return;
        this.createTables();
        this.upgradeTables();
        this.refreshOldRows();
        this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
      })
      .immediate();
    this.db.pragma('busy_timeout = 5000');
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS matrix_documents (
        doc_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        published_at TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        conclusion TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        image TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        fields_json TEXT NOT NULL DEFAULT '{}',
        detail_status TEXT NOT NULL DEFAULT 'metadata',
        detail_attempts INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL DEFAULT '',
        char_count INTEGER NOT NULL DEFAULT 0,
        fetched_at INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        error TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS matrix_tags (
        doc_key TEXT NOT NULL REFERENCES matrix_documents(doc_key) ON DELETE CASCADE,
        dimension TEXT NOT NULL,
        value TEXT NOT NULL,
        score REAL NOT NULL,
        PRIMARY KEY (doc_key, dimension, value)
      );

      CREATE TABLE IF NOT EXISTS matrix_sync_state (
        source TEXT PRIMARY KEY,
        cursor TEXT,
        completed INTEGER NOT NULL DEFAULT 0,
        pages INTEGER NOT NULL DEFAULT 0,
        items INTEGER NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 0,
        last_synced_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS matrix_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL,
        options_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT NOT NULL DEFAULT '{}',
        error TEXT
      );

      ${CREATE_FTS}
      ${CREATE_INDEXES}
    `);
  }

  /** 第一版建的表缺的列在这里补。 */
  private upgradeTables(): void {
    const missing = (table: string, name: string) =>
      !(this.db.pragma(`table_info(${table})`) as Array<{ name: string }>).some((column) => column.name === name);
    if (missing('matrix_sync_state', 'caught_up_at')) {
      // 旧库里“翻完过又中断”的来源已经分不清，只能照旧按没翻完处理
      this.db.exec(`
        ALTER TABLE matrix_sync_state ADD COLUMN page_size INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE matrix_sync_state ADD COLUMN caught_up_at INTEGER NOT NULL DEFAULT 0;
        UPDATE matrix_sync_state SET caught_up_at = last_synced_at WHERE completed = 1;
      `);
    }
    if (missing('matrix_sync_state', 'last_page')) {
      this.db.exec('ALTER TABLE matrix_sync_state ADD COLUMN last_page TEXT');
    }
    if (missing('matrix_runs', 'heartbeat_at')) {
      this.db.exec('ALTER TABLE matrix_runs ADD COLUMN heartbeat_at INTEGER NOT NULL DEFAULT 0');
    }
    // 全文索引表按 doc_key 找一行要扫整张表，库越大写得越慢，所以记住每篇在索引里的行号
    if (missing('matrix_documents', 'fts_rowid')) {
      this.db.exec(`
        ALTER TABLE matrix_documents ADD COLUMN fts_rowid INTEGER;
        UPDATE matrix_documents SET fts_rowid = f.id
          FROM (SELECT rowid AS id, doc_key FROM matrix_fts) AS f
          WHERE f.doc_key = matrix_documents.doc_key;
      `);
    }
  }

  /**
   * 旧版本存下的时间和结论，按现在的规则整理一遍。只读部署在临时副本上做，源文件不动。
   *
   * 结论人人看得到、搜得到，而旧规则抽出来的可能就是全文，不能等人想起来重建索引。
   * 标签不在这里重算：要把每篇正文过一遍，库大了要几分钟，留给 matrix:reindex。
   */
  private refreshOldRows(): void {
    const times = this.db.prepare('SELECT doc_key, published_at FROM matrix_documents').raw().all() as Array<[string, string]>;
    const settle = this.db.prepare('UPDATE matrix_documents SET published_at = ? WHERE doc_key = ?');
    for (const [key, time] of times) if (sortableTime(time) !== time) settle.run(sortableTime(time), key);

    // 正文有结论二十倍长的，不可能是全文，不用费这个事
    const keys = this.db
      .prepare('SELECT doc_key FROM matrix_documents WHERE char_count > 0 AND LENGTH(conclusion) * 20 > char_count')
      .pluck()
      .all() as string[];
    const read = this.db.prepare('SELECT summary, content FROM matrix_documents WHERE doc_key = ?');
    const write = this.db.prepare('UPDATE matrix_documents SET conclusion = ? WHERE doc_key = ?');
    for (const key of keys) {
      const { summary, content } = read.get(key) as { summary: string; content: string };
      write.run(extractConclusion(summary, content), key);
    }
  }

  private upsertMetadataInner(input: MatrixDocumentInput): void {
    const now = Date.now();
    const publishedAt = sortableTime(input.publishedAt);
    const summary = input.summary?.trim() ?? '';
    const image = input.image ?? '';
    // 每次检查头页都会碰到上百篇没变的旧文档，不必重算标签、重写索引
    const known = this.db
      .prepare('SELECT title, published_at, summary, image FROM matrix_documents WHERE doc_key = ?')
      .get(input.docKey) as { title: string; published_at: string; summary: string; image: string } | undefined;
    // 列表里的标题可能截断过，别盖掉取正文时拿到的完整标题
    const shown = input.title.trim();
    const title = known && isCutFrom(shown, known.title) ? known.title : shown;
    const same = (next: string, old: string) => !next || next === old;
    if (
      known &&
      title === known.title &&
      same(publishedAt, known.published_at) &&
      same(summary, known.summary) &&
      same(image, known.image)
    ) {
      return;
    }

    this.db
      .prepare(
        `INSERT INTO matrix_documents (
          doc_key, kind, category, external_id, title, published_at, summary, image,
          first_seen_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_key) DO UPDATE SET
          title = excluded.title,
          published_at = CASE WHEN excluded.published_at != '' THEN excluded.published_at ELSE matrix_documents.published_at END,
          summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE matrix_documents.summary END,
          image = CASE WHEN excluded.image != '' THEN excluded.image ELSE matrix_documents.image END,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.docKey,
        input.kind,
        input.category,
        input.externalId,
        title,
        publishedAt,
        summary,
        image,
        now,
        now,
      );

    const current = this.db
      .prepare('SELECT title, summary, content FROM matrix_documents WHERE doc_key = ?')
      .get(input.docKey) as { title: string; summary: string; content: string };
    const analysis = analyzeResearch(current.title, current.summary, current.content, input.category);
    this.db.prepare('UPDATE matrix_documents SET conclusion = ? WHERE doc_key = ?').run(analysis.conclusion, input.docKey);
    this.replaceTags(input.docKey, analysis.tags);
    this.refreshFts(input.docKey);
  }

  private upsertDetailInner(docKey: string, detail: WisburgDetail): void {
    const current = this.db
      .prepare('SELECT title, summary, category FROM matrix_documents WHERE doc_key = ?')
      .get(docKey) as { title: string; summary: string; category: string } | undefined;
    if (!current) throw new Error(`矩阵里不存在文档 ${docKey}`);

    const title = detail.title.trim() || current.title;
    const publishedAt = sortableTime(detail.time);
    const content = detail.content.trim();
    const analysis = analyzeResearch(title, current.summary, content, current.category);
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE matrix_documents
         SET title = ?,
             published_at = CASE WHEN ? != '' THEN ? ELSE published_at END,
             conclusion = ?,
             content = ?,
             url = ?,
             fields_json = ?,
             detail_status = 'complete',
             detail_attempts = detail_attempts + 1,
             content_hash = ?,
             char_count = ?,
             fetched_at = ?,
             updated_at = ?,
             error = ''
         WHERE doc_key = ?`,
      )
      .run(
        title,
        publishedAt,
        publishedAt,
        analysis.conclusion,
        content,
        detail.url ?? '',
        JSON.stringify(detail.fields),
        crypto.createHash('sha256').update(content).digest('hex'),
        content.length,
        now,
        now,
        docKey,
      );
    this.replaceTags(docKey, analysis.tags);
    this.refreshFts(docKey);
  }

  private replaceTags(docKey: string, tags: MatrixTag[]): void {
    this.db.prepare('DELETE FROM matrix_tags WHERE doc_key = ?').run(docKey);
    const insert = this.db.prepare(
      `INSERT INTO matrix_tags (doc_key, dimension, value, score)
       VALUES (?, ?, ?, ?)`,
    );
    for (const tag of tags) insert.run(docKey, tag.dimension, tag.value, tag.score);
  }

  private refreshFts(docKey: string): void {
    const row = this.db
      .prepare('SELECT title, summary, conclusion, content, fts_rowid FROM matrix_documents WHERE doc_key = ?')
      .get(docKey) as { title: string; summary: string; conclusion: string; content: string; fts_rowid: number | null };
    // 旧版本写过的行，记下的行号可能已经指向别的文档，核对一下再删
    if (row.fts_rowid !== null) {
      this.db.prepare('DELETE FROM matrix_fts WHERE rowid = ? AND doc_key = ?').run(row.fts_rowid, docKey);
    }
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO matrix_fts (doc_key, title, summary, conclusion, content) VALUES (?, ?, ?, ?, ?)')
      .run(docKey, row.title, row.summary, row.conclusion, row.content);
    this.db.prepare('UPDATE matrix_documents SET fts_rowid = ? WHERE doc_key = ?').run(lastInsertRowid, docKey);
  }

  private tagsFor(docKey: string): Array<{ dimension: string; value: string; score: number }> {
    return this.db
      .prepare(
        `SELECT dimension, value, score
         FROM matrix_tags
         WHERE doc_key = ?
         ORDER BY dimension, score DESC, value`,
      )
      .all(docKey) as Array<{ dimension: string; value: string; score: number }>;
  }

  private groupCount(column: 'kind' | 'category'): Array<{ key: string; count: number }> {
    return this.db
      .prepare(
        `SELECT ${column} AS key, COUNT(*) AS count
         FROM matrix_documents
         GROUP BY ${column}
         ORDER BY count DESC, key`,
      )
      .all() as Array<{ key: string; count: number }>;
  }
}

export function sourceDescriptor(
  source: string,
  externalId: string,
): Pick<MatrixDocumentInput, 'docKey' | 'kind' | 'category'> {
  if (source.startsWith('report:')) {
    const category = source.slice('report:'.length);
    return { docKey: `report:${category}:${externalId}`, kind: 'report', category };
  }
  if (source === 'article') return { docKey: `article:${externalId}`, kind: 'article', category: 'article' };
  if (source === 'feed') return { docKey: `feed:${externalId}`, kind: 'feed', category: 'feed' };
  if (source === 'daily') return { docKey: `daily:${externalId}`, kind: 'daily', category: 'daily' };
  if (source === 'image') return { docKey: `image:${hashKey(withoutSignature(externalId))}`, kind: 'image', category: 'image' };
  throw new Error(`未知矩阵来源 ${source}`);
}

/** 图片拿地址当编号，地址里的签名每次都可能不一样；不去掉的话，同一张图每同步一次就多出一张。 */
const SIGNATURE = /^(?:expires|signature|sign|sig|policy|auth_key|key-pair-id|(?:oss|aws)accesskeyid|googleaccessid|x-(?:oss|amz|goog|cos)-.+|q-(?:sign|ak|key|header|url)-.+)$/i;

function withoutSignature(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : null;
  const signed = [...(url?.searchParams.keys() ?? [])].filter((name) => SIGNATURE.test(name));
  if (!url || !signed.length) return address;
  for (const name of signed) url.searchParams.delete(name);
  return url.href;
}

function isCutFrom(title: string, full: string): boolean {
  const kept = title.replace(/(?:…|\.{3})$/, '');
  return kept !== title && full.length > kept.length && full.startsWith(kept);
}

/** 空格隔开的几个词要同时出现；引号里的算一个词，引号本身不找。 */
function termsOf(query: string): string[] {
  const words = query.replace(/\0/g, ' ').match(/["“「][^"“”「」]+["”」]|\S+/g) ?? [];
  return [...new Set(words.map((word) => word.replace(/^["“”「」]+|["“”「」]+$/g, '').trim()).filter(Boolean))];
}

/** 一两个字母的英文词按整词找，搜 AI 不该出来 Thailand；其余只要包含就算。 */
function containing(term: string): [contains: (column: string) => string, pattern: string] {
  if (/^[a-z]{1,2}$/i.test(term)) {
    return [(column) => `' ' || LOWER(${column}) || ' ' GLOB ?`, `*[^a-z]${term.toLowerCase()}[^a-z]*`];
  }
  return [(column) => `${column} LIKE ? ESCAPE '\\'`, `%${term.replace(/[\\%_]/g, '\\$&')}%`];
}

/** 给人看的样子，不含正文。没有正文权限时，原文和图片的地址（可能带签名）也不给，摘要只给前面一段。 */
function present(row: Omit<DocumentRow, 'content' | 'fields_json' | 'error'>, full: boolean): Record<string, unknown> {
  return {
    docKey: row.doc_key,
    kind: row.kind,
    category: row.category,
    externalId: full || row.kind !== 'image' ? row.external_id : '', // 图片拿地址当编号
    title: row.title,
    publishedAt: row.published_at,
    summary: full ? row.summary : clip(row.summary),
    conclusion: row.conclusion,
    image: full ? row.image : '',
    url: full ? row.url : '',
    detailStatus: row.detail_status,
    charCount: row.char_count,
    fetchedAt: row.fetched_at,
    updatedAt: row.updated_at,
  };
}

/** 按字数截，和检索里的 SUBSTR 一致，也不会把表情符号切成两半。 */
function clip(text: string): string {
  if (text.length <= SUMMARY_SHOWN) return text;
  const chars = [...text];
  return chars.length > SUMMARY_SHOWN ? `${chars.slice(0, SUMMARY_SHOWN).join('')}…` : text;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

function hashKey(value: string): string {
  return crypto.createHash('sha1').update(value).digest('hex');
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
