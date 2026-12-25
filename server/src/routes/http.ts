import { isIPv6 } from 'node:net';
import type { ErrorRequestHandler, Request } from 'express';
import { spentNothing, toPublicError, type PublicError } from '../core/errors.js';
import type { VisitorLimiter } from '../core/limiter.js';

/** 各路由共用的响应格式、参数校验和错误出口。 */

export const ok = <T>(data: T) => ({ ok: true as const, data });

/** 请求本身有问题时抛出；message 会原样给访客看，所以只写人话。 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly kind: string,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (message: string): HttpError => new HttpError(400, 'bad_request', message);
export const notFound = (message: string): HttpError => new HttpError(404, 'not_found', message);

/**
 * 全部接口唯一的错误出口。Express 5 会把异步处理函数的异常自动送到这里，路由里不用再各写一份 try/catch。
 */
export function errorHandler(log: (msg: string) => void): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    // 正文已经发了一半，只能断开连接，交给 Express 处理
    if (res.headersSent) return next(err);
    const { status, retryAfterSec, ...error } = describe(err);
    // 对外只说人话，原始错误留在服务端日志里，否则出了问题没法查；HttpError 是自己写的话，没有别的可记
    if (status >= 500 && !(err instanceof HttpError)) log(`${req.method} ${req.originalUrl.slice(0, 200)} → ${status} ${error.kind}: ${detail(err, error)}`);
    if (retryAfterSec) res.setHeader('Retry-After', String(retryAfterSec));
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json({ ok: false, error });
  };
}

function describe(err: unknown): PublicError {
  if (err instanceof HttpError) {
    const { status, kind, message, retryAfterSec } = err;
    return { status, kind, message, ...(retryAfterSec ? { retryAfterSec } : {}) };
  }
  // 先认上游的错：它也带 status，那是上游回给我们的，和访客的请求无关
  const known = toPublicError(err);
  if (known.kind !== 'internal') return known;
  // express.json 和路径解码抛的错自带 4xx 状态码，正文里可能带着请求原文，不照搬
  const { status, type } = (err ?? {}) as { status?: unknown; type?: unknown };
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const message =
      type === 'entity.parse.failed' ? '请求体不是有效的 JSON' : status === 413 ? '请求体过大' : '请求格式不正确';
    return { status, kind: 'bad_request', message };
  }
  return known;
}

function detail(err: unknown, shown: Omit<PublicError, 'status'>): string {
  if (!(err instanceof Error)) return String(err);
  return shown.kind === 'internal' ? (err.stack ?? err.message) : err.message;
}

// ── 参数 ────────────────────────────────────────────────────────

/** 同名参数传了多次时取第一个。 */
function first(raw: unknown): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value : '';
}

/** 搜索词：控制字符和连续空白压成一个空格，全角的字母数字换成半角。每个没搜过的词都要花一次额度，太长的直接拒绝。 */
export function keywordOf(raw: unknown, max = 80): string {
  const text = first(raw)
    .replace(/[\u0000-\u001f\u007f\s]+/g, ' ')
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (char) => char.normalize('NFKC'))
    .trim();
  if ([...text].length > max) throw badRequest(`搜索词太长，最多 ${max} 个字`);
  return text;
}

/** 翻页游标由上游发放，格式不固定，这里只挡住明显不是游标的东西。 */
export function cursorOf(raw: unknown): string | undefined {
  const text = first(raw).trim();
  if (!text) return undefined;
  if (!/^[\w.:+/=-]{1,200}$/.test(text) || text === 'NaN' || text === 'undefined') throw badRequest('翻页游标无效');
  return text;
}

export function idOf(raw: unknown): string {
  const text = first(raw).trim();
  if (!/^[\w.-]{1,64}$/.test(text)) throw badRequest('编号格式不正确');
  return text;
}

export function flagOf(raw: unknown): boolean {
  return /^(1|true|yes)$/i.test(first(raw));
}

/** 整数参数：没传或不是数字用默认值，超出范围收到边界上。 */
export function intOf(raw: unknown, fallback: number, min: number, max: number): number {
  const text = first(raw).trim();
  const value = Number(text);
  if (!text || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 只接受列出来的几个值；没传时用默认值，传错了明说。 */
export function oneOf<T extends string>(raw: unknown, allowed: readonly T[], fallback: T, name: string): T {
  const text = first(raw).trim();
  if (!text) return fallback;
  if (!allowed.includes(text as T)) throw badRequest(`${name} 只能是 ${allowed.join('、')}`);
  return text as T;
}

// ── 访客限速 ────────────────────────────────────────────────────

/** 同一个访客的标识：IPv4 用整个地址；IPv6 一户能分到整段 /56，随便换后缀，所以按这一段算。有的代理会在地址后面带上端口。 */
export function visitorOf(req: Pick<Request, 'ip'>): string {
  const ip = (req.ip ?? '')
    .replace(/^\[(.+)\](?::\d+)?$/, '$1')
    .replace(/^::ffff:(?=\d+\.)/i, '')
    .replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1');
  if (!isIPv6(ip)) return ip || 'unknown';
  const [head = [], tail = []] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const zeros = Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0');
  const groups = [...head, ...zeros, ...tail].slice(0, 4).map((group) => Number.parseInt(group, 16));
  return [...groups.slice(0, 3), groups[3]! >> 8].map((group) => group.toString(16)).join(':');
}

/** 在真正动用上游额度之前调用，超限时抛 429。返回的函数用来退还这一次。 */
export type Guard = (req: Pick<Request, 'ip'>) => () => void;

/** 查一次要用到几个上游，就每个都记一次；有一个超限，已经记的退回去。 */
export function guardWith(...limiters: VisitorLimiter[]): Guard {
  return (req) => {
    const visitor = visitorOf(req);
    const taken: VisitorLimiter[] = [];
    const refund = () => taken.forEach((limiter) => limiter.giveBack(visitor));
    for (const limiter of limiters) {
      const wait = limiter.take(visitor);
      if (!wait) {
        taken.push(limiter);
        continue;
      }
      refund();
      if (wait === Infinity) throw new HttpError(429, 'busy', '你今天的手动查询次数已用完，常规刷新不受影响');
      throw new HttpError(429, 'busy', '操作太快了，请稍等几秒再试', Math.ceil(wait / 1000));
    }
    return refund;
  };
}

/** 记在访客头上再去取；最后一次额度也没花掉，就退还给他。 */
export async function charged<T>(guard: Guard, req: Request, load: () => Promise<T>): Promise<T> {
  const refund = guard(req);
  try {
    return await load();
  } catch (err) {
    if (spentNothing(err)) refund();
    throw err;
  }
}
