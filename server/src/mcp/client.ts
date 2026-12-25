import { EventEmitter } from 'node:events';

/**
 * 标准 MCP 客户端（Streamable HTTP 传输）。
 *
 * 严格按协议握手：
 *   initialize -> notifications/initialized -> tools/list / resources/list -> tools/call
 *
 * 服务端以 text/event-stream 返回单条响应，并通过 `mcp-session-id` 响应头下发会话。
 * 会话失效（HTTP 404 / -32001）时自动重新握手并重放一次原请求。
 *
 * 重试只看一件事：这次请求有没有可能已经被上游处理过。tools/call 每次都扣当天额度，
 * 所以超时一律不重放；确实要重发时通过 onResend 告诉调用方补记一次。
 */

export interface McpClientOptions {
  url: string;
  token: string;
  protocolVersion: string;
  clientName?: string;
  clientVersion?: string;
  requestTimeoutMs?: number;
  maxRetries?: number;
  /** 第一次重试前的等待毫秒数，之后逐次翻倍。 */
  retryDelayMs?: number;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcMessage<T = unknown> {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: T;
  error?: JsonRpcError;
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ResourceDefinition {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface ToolCallResult<T = unknown> {
  /** 机器解析的主来源。 */
  structuredContent?: T;
  /** 仅作可读文本补充。 */
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

export interface ToolCallOptions {
  /** 同一次调用被迫重发、且上一次可能已被上游计数时触发，供额度账本补记。 */
  onResend?: () => void;
}

/** 工具返回业务错误（isError=true）时抛出。 */
export class McpToolError extends Error {
  readonly tool: string;
  readonly detail: string;
  constructor(tool: string, detail: string) {
    super(`[${tool}] ${detail}`);
    this.name = 'McpToolError';
    this.tool = tool;
    this.detail = detail;
  }
}

/** JSON-RPC 协议层错误。 */
export class McpProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(err: JsonRpcError) {
    super(err.message);
    this.name = 'McpProtocolError';
    this.code = err.code;
    this.data = err.data;
  }
}

/** 金十的每日限流命中。 */
export class McpRateLimitError extends McpToolError {
  constructor(tool: string, detail: string) {
    super(tool, detail);
    this.name = 'McpRateLimitError';
  }
}

/**
 * 传输层故障的种类，决定能不能重发：
 *  - unreachable 连接都没建立，请求肯定没到上游
 *  - network     中途断开，到没到说不准
 *  - timeout     上游收到了但没按时答复，多半已经计数
 *  - http        上游或网关回了非 2xx
 *  - malformed   上游处理完了，但答复读不懂
 */
export type TransportFailure = 'unreachable' | 'network' | 'timeout' | 'http' | 'malformed';

/** message 里可能带上游响应正文，只用于服务端日志，不能原样返回给浏览器。 */
export class McpTransportError extends Error {
  readonly kind: TransportFailure;
  /** 上游 HTTP 状态码，仅 kind=http 时有值。 */
  readonly status?: number;
  /** 429 / 503 附带的建议等待时间。 */
  readonly retryAfterMs?: number;

  constructor(
    kind: TransportFailure,
    message: string,
    info: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, info.cause === undefined ? undefined : { cause: info.cause });
    this.name = 'McpTransportError';
    this.kind = kind;
    if (info.status !== undefined) this.status = info.status;
    if (info.retryAfterMs !== undefined) this.retryAfterMs = info.retryAfterMs;
  }
}

/** 上游不认这个凭证。重试没有意义，需要人去改配置。 */
export class McpAuthError extends McpTransportError {
  constructor(status: number) {
    super('http', `上游拒绝了访问凭证（HTTP ${status}）`, { status });
    this.name = 'McpAuthError';
  }
}

/** 会话已被上游丢弃：请求在进入工具之前就被挡下，重新握手后可以放心重放。 */
class SessionLostError extends McpTransportError {}

const RATE_LIMIT_HINT = '调用次数已达上限';

/** 单个响应（或单帧推送）最多收这么多字符，防止异常上游把内存撑爆。 */
const MAX_BODY_CHARS = 16 * 1024 * 1024;

/** 推送流至少活过这么久才算稳定，之后断线才从头计退避。 */
const STREAM_STABLE_MS = 30_000;
const STREAM_BACKOFF_MIN_MS = 1_000;
const STREAM_BACKOFF_MAX_MS = 60_000;

interface Session {
  /** 服务端可能不下发会话 id，此时为 null，走无状态模式。 */
  id: string | null;
  protocolVersion: string;
}

export class McpClient extends EventEmitter {
  private readonly opts: Required<McpClientOptions>;
  private session: Session | null = null;
  private handshake: Promise<Session> | null = null;
  private nextId = 1;
  private serverInfo: { name?: string; version?: string } | null = null;
  private serverCapabilities: Record<string, unknown> | null = null;
  private notifyRunning = false;
  /** 当前这次推送流连接（含断线后的等待），关闭时用它立刻叫停。 */
  private notifyAbort: AbortController | null = null;
  private lastEventId: string | null = null;
  private closed = false;

  constructor(options: McpClientOptions) {
    super();
    this.opts = {
      clientName: 'jin10-mcp-terminal',
      clientVersion: '1.0.0',
      requestTimeoutMs: 20_000,
      maxRetries: 2,
      retryDelayMs: 300,
      ...options,
    };
  }

  get connected(): boolean {
    return this.session !== null;
  }

  get info() {
    return { sessionId: this.session?.id ?? null, serverInfo: this.serverInfo, capabilities: this.serverCapabilities };
  }

  // ── 公共 API ───────────────────────────────────────────────────

  async listTools(): Promise<ToolDefinition[]> {
    const r = await this.request<{ tools?: ToolDefinition[] }>('tools/list', {});
    return r.tools ?? [];
  }

  async listResources(): Promise<ResourceDefinition[]> {
    const r = await this.request<{ resources?: ResourceDefinition[] }>('resources/list', {});
    return r.resources ?? [];
  }

  /**
   * 调用工具。返回 structuredContent 中的 `data` 字段（金十统一信封）。
   * 约定：{ status, message, data }。空结果时上游可能整个省略 data，此时返回 undefined。
   */
  async callTool<T>(name: string, args: Record<string, unknown> = {}, options: ToolCallOptions = {}): Promise<T> {
    const result = await this.callToolRaw(name, args, options);

    if (result.isError) {
      const detail = textOf(result) || '工具返回未知业务错误';
      throw detail.includes(RATE_LIMIT_HINT)
        ? new McpRateLimitError(name, detail)
        : new McpToolError(name, detail);
    }

    // 主来源：structuredContent。content 仅在 structuredContent 缺失时兜底。
    const envelope = (result.structuredContent ?? parseJson(textOf(result))) as
      | { status?: number; message?: string; data?: T }
      | undefined;
    if (typeof envelope !== 'object' || envelope === null) {
      throw new McpToolError(name, '响应缺少 structuredContent');
    }

    if (typeof envelope.status === 'number' && envelope.status !== 200) {
      const msg = envelope.message || `status=${envelope.status}`;
      throw msg.includes(RATE_LIMIT_HINT) ? new McpRateLimitError(name, msg) : new McpToolError(name, msg);
    }
    return envelope.data as T;
  }

  /**
   * 调用工具并返回未加工的 result。
   *
   * 智堡这类服务端不提供 structuredContent（只给人读的 markdown 文本），
   * 调用方需要自己拿 content 解析，因此单开这个不做信封假设的入口。
   */
  async callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
    options: ToolCallOptions = {},
  ): Promise<ToolCallResult> {
    try {
      const result = await this.request<ToolCallResult | null>('tools/call', { name, arguments: args }, options);
      if (typeof result !== 'object' || result === null) throw new McpToolError(name, '响应格式无法识别');
      return result;
    } catch (err) {
      // 有的服务端把限流写成 JSON-RPC 错误而不是 isError，两种写法归成同一类
      if (err instanceof McpProtocolError && err.message.includes(RATE_LIMIT_HINT)) {
        throw new McpRateLimitError(name, err.message);
      }
      throw err;
    }
  }

  /** 读取资源，解析 JSON 型 contents。 */
  async readResource<T>(uri: string): Promise<T> {
    const r = await this.request<{ contents?: Array<{ uri: string; mimeType?: string; text?: string }> }>(
      'resources/read',
      { uri },
    );
    const text = r.contents?.[0]?.text;
    if (!text) throw new McpToolError(uri, '资源内容为空');
    const parsed = parseJson(text) as { data?: T } | undefined;
    if (parsed === undefined || parsed === null) throw new McpToolError(uri, '资源内容不是有效的 JSON');
    return (parsed.data ?? parsed) as T;
  }

  /** 设置服务端日志级别；日志会通过 GET 推送流以 notifications/message 回来。 */
  async setLogLevel(level: 'debug' | 'info' | 'notice' | 'warning' | 'error'): Promise<void> {
    await this.request('logging/setLevel', { level });
  }

  /**
   * 打开 server→client 推送流（Streamable HTTP 的 GET 通道）。
   *
   * 用于接收 notifications/tools/list_changed、resources/list_changed 与 logging 消息。
   * 断线按指数退避重连，并用 Last-Event-ID 请求补发中断期间的事件。
   */
  openNotificationStream(): void {
    if (this.notifyRunning || this.closed) return;
    this.notifyRunning = true;
    void this.runNotificationStream().finally(() => {
      this.notifyRunning = false;
    });
  }

  private async runNotificationStream(): Promise<void> {
    let backoff = STREAM_BACKOFF_MIN_MS;
    while (!this.closed) {
      const { signal } = (this.notifyAbort = new AbortController());
      const openedAt = Date.now();
      let delivered = false;
      let session: Session | null = null;
      try {
        session = await this.ensureSession();
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${this.opts.token}`,
          'MCP-Protocol-Version': session.protocolVersion,
        };
        if (session.id) headers['Mcp-Session-Id'] = session.id;
        if (this.lastEventId) headers['Last-Event-ID'] = this.lastEventId;

        const res = await fetch(this.opts.url, { method: 'GET', headers, signal });

        // 405 表示服务端不提供推送通道 —— 合法，直接放弃重试
        if (res.status === 405 || res.status === 501) {
          await discard(res);
          this.emit('notifyStream', 'unsupported');
          return;
        }
        if (!res.ok || !res.body) {
          await discard(res);
          if (res.status === 404 || res.status === 401) this.dropSession(session, `推送流 HTTP ${res.status}`);
          throw new Error(`推送流 HTTP ${res.status}`);
        }

        this.emit('notifyStream', 'open');
        for await (const frame of sseFrames(res.body)) {
          delivered = true;
          if (frame.id !== undefined) this.lastEventId = frame.id;
          const msg = parseJson(frame.data) as JsonRpcMessage | undefined;
          if (msg?.method) this.emit('notification', msg.method, msg.params);
        }
        this.emit('notifyStream', 'closed');
      } catch (err) {
        if (this.closed) return;
        this.emit('notifyStream', `error: ${errMsg(err)}`);
      }
      // 有的网关一连上就关：不能因为“连上过”就把退避清零，否则会变成每秒一次的重连风暴
      if (delivered || Date.now() - openedAt >= STREAM_STABLE_MS) backoff = STREAM_BACKOFF_MIN_MS;
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, STREAM_BACKOFF_MAX_MS);
    }
  }

  /** 主动关闭会话（优雅退出）。 */
  async close(): Promise<void> {
    this.closed = true;
    this.notifyAbort?.abort();
    const session = this.session;
    this.session = null;
    this.handshake = null;
    if (!session?.id) return;
    try {
      const res = await fetch(this.opts.url, {
        method: 'DELETE',
        headers: this.headers(session),
        signal: AbortSignal.timeout(5_000),
      });
      await discard(res);
    } catch {
      /* 关闭失败无所谓 */
    }
  }

  // ── 传输层 ────────────────────────────────────────────────────

  private headers(session: Session | null): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.opts.token}`,
      // 握手后以服务端协商出的版本为准，否则严格的服务端会拒绝后续请求
      'MCP-Protocol-Version': session?.protocolVersion ?? this.opts.protocolVersion,
      ...(session?.id ? { 'Mcp-Session-Id': session.id } : {}),
    };
  }

  /** 确保已完成 initialize + notifications/initialized；并发调用只握手一次。 */
  private ensureSession(): Promise<Session> {
    if (this.session) return Promise.resolve(this.session);
    if (!this.handshake) {
      const pending = this.doHandshake().finally(() => {
        if (this.handshake === pending) this.handshake = null;
      });
      this.handshake = pending;
    }
    return this.handshake;
  }

  private async doHandshake(): Promise<Session> {
    this.emit('status', 'connecting');
    const id = this.nextId++;
    const res = await this.post(
      {
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: this.opts.protocolVersion,
          capabilities: {},
          clientInfo: { name: this.opts.clientName, version: this.opts.clientVersion },
        },
      },
      null,
    );
    if (!res.ok) throw await httpError(res, '握手');

    const body = await this.readReply(res, id);
    if (body.error) throw new McpProtocolError(body.error);
    const result = body.result as
      | { protocolVersion?: string; serverInfo?: { name?: string; version?: string }; capabilities?: Record<string, unknown> }
      | null
      | undefined;
    if (!result) throw new McpTransportError('malformed', '握手响应缺少 result');

    const session: Session = {
      id: res.headers.get('mcp-session-id'),
      protocolVersion: result.protocolVersion || this.opts.protocolVersion,
    };

    // 协议要求：initialize 之后必须发 initialized 通知，之后才能调用其它方法。
    await discard(await this.post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, session));

    this.assertOpen();
    this.serverInfo = result.serverInfo ?? null;
    this.serverCapabilities = result.capabilities ?? null;
    this.session = session;
    this.emit('status', 'up');
    this.emit('ready', this.info);
    return session;
  }

  private async request<T>(
    method: string,
    params: Record<string, unknown>,
    options: ToolCallOptions = {},
  ): Promise<T> {
    const billable = method === 'tools/call';
    let replayed = false;
    let retries = 0;
    for (;;) {
      let session: Session | null = null;
      try {
        session = await this.ensureSession();
        return await this.send<T>(session, method, params);
      } catch (err) {
        // 业务和协议错误是上游给出的明确答复，重试只会再要到同一个答案
        if (err instanceof McpToolError || err instanceof McpProtocolError) throw err;

        this.dropSession(session, errMsg(err));
        if (err instanceof SessionLostError && !replayed) {
          replayed = true;
          continue;
        }

        // 还没握手成功、或连接都没建立时，工具调用根本没发出去，重发不会多扣额度
        const mayHaveCounted =
          billable && session !== null && !(err instanceof McpTransportError && err.kind === 'unreachable');
        const limit = mayHaveCounted ? Math.min(1, this.opts.maxRetries) : this.opts.maxRetries;
        if (retries >= limit || !isRetryable(err, mayHaveCounted)) {
          this.emit('status', 'down');
          throw err;
        }
        await sleep(this.opts.retryDelayMs * 2 ** retries);
        this.assertOpen();
        if (mayHaveCounted) options.onResend?.();
        retries++;
      }
    }
  }

  private async send<T>(session: Session, method: string, params: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, session);
    if (!res.ok) throw await httpError(res, method, session);

    const body = await this.readReply(res, id);
    if (body.error) {
      // -32001 通常表示会话不存在
      if (body.error.code === -32001) throw new SessionLostError('http', `会话失效：${body.error.message}`);
      throw new McpProtocolError(body.error);
    }
    if (body.result === undefined) throw new McpTransportError('malformed', 'MCP 响应缺少 result');
    return body.result as T;
  }

  /** 只丢弃这次请求实际用过的会话；别的请求刚握手好的新会话不受牵连。 */
  private dropSession(used: Session | null, reason: string): void {
    if (!used || this.session !== used) return;
    this.session = null;
    this.emit('reconnect', reason);
  }

  private async post(payload: unknown, session: Session | null): Promise<Response> {
    this.assertOpen();
    try {
      return await fetch(this.opts.url, {
        method: 'POST',
        headers: this.headers(session),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.opts.requestTimeoutMs),
      });
    } catch (err) {
      throw this.networkError(err);
    }
  }

  /**
   * 取出对应 id 的响应：既支持 application/json，也支持 text/event-stream。
   *
   * 流式响应里拿到自己的那条就立刻返回，不等上游关流：协议只要求服务端“应该”关闭，
   * 有的实现会一直开着，等下去就把已经到手的结果拖成超时。
   */
  private async readReply(res: Response, wantId: number): Promise<JsonRpcMessage> {
    try {
      if ((res.headers.get('content-type') ?? '').includes('text/event-stream') && res.body) {
        for await (const frame of sseFrames(res.body)) {
          const msg = pickReply(parseJson(frame.data), wantId, (m) => this.emit('notification', m.method, m.params));
          if (msg) return msg;
        }
        throw new McpTransportError('malformed', '响应流在给出结果之前就结束了');
      }
      const text = await readText(res);
      const parsed = parseJson(text);
      if (parsed === undefined) {
        throw new McpTransportError('malformed', `响应不是有效的 JSON: ${text.slice(0, 200)}`);
      }
      const msg = pickReply(parsed, wantId, (m) => this.emit('notification', m.method, m.params));
      if (!msg) throw new McpTransportError('malformed', '响应里没有对应本次请求的结果');
      return msg;
    } catch (err) {
      throw this.networkError(err);
    }
  }

  private networkError(err: unknown): McpTransportError {
    if (err instanceof McpTransportError) return err;
    if (err instanceof Error && err.name === 'TimeoutError') {
      return new McpTransportError('timeout', `上游 ${this.opts.requestTimeoutMs / 1000} 秒内没有响应`, { cause: err });
    }
    const code = causeCode(err);
    return new McpTransportError(
      CONNECT_FAILURES.has(code) ? 'unreachable' : 'network',
      `连接上游失败${code ? `（${code}）` : ''}: ${errMsg(err)}`,
      { cause: err },
    );
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('MCP 客户端已关闭');
  }
}

// ── 工具函数 ────────────────────────────────────────────────────

/** 这些错误发生在建立连接阶段，请求体一个字节都没发出去。 */
const CONNECT_FAILURES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function causeCode(err: unknown): string {
  const cause = err instanceof Error ? (err.cause as { code?: unknown; errors?: Array<{ code?: unknown }> } | undefined) : undefined;
  const code = cause?.code ?? cause?.errors?.[0]?.code;
  return typeof code === 'string' ? code : '';
}

/** 过一会儿再试可能会好的故障才重发；鉴权失败、限流和其余 4xx 不在此列。 */
function isRetryable(err: unknown, mayHaveCounted: boolean): boolean {
  if (!(err instanceof McpTransportError)) return false;
  if (err.kind === 'http') return err.status !== undefined && [502, 503, 504].includes(err.status);
  // 超时和读不懂的答复，上游多半已经计过数，再发一次就是白扣额度
  return !(mayHaveCounted && (err.kind === 'timeout' || err.kind === 'malformed'));
}

/** 把非 2xx 响应转成带类型的错误；正文只截一小段留给日志。 */
async function httpError(res: Response, what: string, session?: Session): Promise<McpTransportError> {
  const { status } = res;
  const text = await readText(res).catch(() => '');
  const message = `${what} HTTP ${status}: ${text.slice(0, 300)}`;
  // 规范用 404 表示会话失效，也有实现回 400 并在正文里提到 session
  if (session && (status === 404 || status === 401 || (status === 400 && /session/i.test(text)))) {
    return new SessionLostError('http', message, { status });
  }
  if (status === 401 || status === 403) return new McpAuthError(status);
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
  return new McpTransportError('http', message, { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
}

/** Retry-After 有“秒数”和“HTTP 日期”两种写法。 */
function parseRetryAfter(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** 从单条消息或批量数组里挑出 id 对得上的那条响应，顺带把夹在里面的通知派发出去。 */
function pickReply(
  payload: unknown,
  wantId: number,
  onNotification: (msg: JsonRpcMessage) => void,
): JsonRpcMessage | null {
  let reply: JsonRpcMessage | null = null;
  for (const msg of (Array.isArray(payload) ? payload : [payload]) as Array<JsonRpcMessage | null | undefined>) {
    if (typeof msg !== 'object' || msg === null) continue;
    if (msg.method) onNotification(msg);
    // 上游连请求都没解析出来时，错误响应的 id 是 null
    else if (String(msg.id) === String(wantId) || (msg.error && msg.id == null)) reply = msg;
  }
  return reply;
}

/** 增量解析 SSE：按空行切帧，逐帧产出。调用方提前退出时会顺手取消底层的流。 */
async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const frameEnd = /\r\n\r\n|\n\n|\r\r/g;
  let buffer = '';
  let scanned = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      let start = 0;
      frameEnd.lastIndex = scanned;
      for (let m = frameEnd.exec(buffer); m; m = frameEnd.exec(buffer)) {
        const frame = parseFrame(buffer.slice(start, m.index));
        start = m.index + m[0].length;
        if (frame) yield frame;
        frameEnd.lastIndex = start;
      }
      buffer = buffer.slice(start);
      // 分隔符可能被切在两个数据块之间，下次从末尾往前 3 个字符处接着找
      scanned = Math.max(0, buffer.length - 3);

      if (done) {
        const last = parseFrame(buffer);
        if (last) yield last;
        return;
      }
      if (buffer.length > MAX_BODY_CHARS) throw new McpTransportError('malformed', '响应过大，已中断');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function parseFrame(frame: string): { id?: string; data: string } | null {
  let id: string | undefined;
  const data: string[] = [];
  for (const line of frame.split(/\r\n|\n|\r/)) {
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (!data.length) return null;
  return { ...(id === undefined ? {} : { id }), data: data.join('\n') };
}

/** 读出响应正文，超过上限就中断。 */
async function readText(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (done) return text;
      if (text.length > MAX_BODY_CHARS) throw new McpTransportError('malformed', '响应过大，已中断');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** 不需要的响应正文也要处理掉，否则底层连接会一直占着。 */
const discard = async (res: Response): Promise<void> => {
  await res.body?.cancel().catch(() => undefined);
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function textOf(result: ToolCallResult): string {
  return (Array.isArray(result.content) ? result.content : [])
    .filter((c) => c?.type === 'text' && c.text)
    .map((c) => c.text)
    .join('\n')
    .trim();
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 等待；传了 signal 时可以被提前叫醒。 */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
