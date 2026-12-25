import { clip } from './text.js';
import {
  McpAuthError,
  McpProtocolError,
  McpRateLimitError,
  McpToolError,
  McpTransportError,
} from '../mcp/client.js';

/** 可以给浏览器看的错误：一句人话加一个 HTTP 状态码。 */
export interface PublicError {
  status: number;
  kind: string;
  message: string;
  tool?: string;
  retryAfterSec?: number;
}

/**
 * 把内部错误翻译成对外的说法。
 *
 * 上游的响应正文、地址、堆栈只该进服务端日志：页面是公开的，原样返回等于把内部细节发给所有人。
 * 工具业务错误（例如“品种不存在”）本来就是写给人看的，保留原话，只限长度；
 * 但上游自己出错时，也可能把内网地址、路径或密钥写进同一个字段，看着像就换成通用说法。
 */
export function toPublicError(err: unknown): PublicError {
  if (err instanceof McpRateLimitError) {
    return { status: 429, kind: 'rate_limit', tool: err.tool, message: presentable(err.detail) };
  }
  if (err instanceof McpToolError) {
    return { status: 502, kind: 'tool', tool: err.tool, message: presentable(err.detail) };
  }
  if (err instanceof McpProtocolError) {
    return { status: 502, kind: 'protocol', message: '数据源拒绝了这次请求' };
  }
  if (err instanceof McpAuthError || (err instanceof McpTransportError && err.status === 401)) {
    return { status: 502, kind: 'auth', message: '数据源没有接受当前凭证，请检查服务端配置' };
  }
  if (err instanceof McpTransportError) {
    if (err.kind === 'timeout') return { status: 504, kind: 'timeout', message: '数据源响应超时，请稍后再试' };
    if (err.status === 429) {
      const retryAfterSec = Math.ceil((err.retryAfterMs ?? 30_000) / 1000);
      return { status: 503, kind: 'busy', message: '数据源请求过于频繁，请稍后再试', retryAfterSec };
    }
    return { status: 502, kind: 'upstream', message: '暂时连不上数据源，请稍后再试' };
  }
  return { status: 500, kind: 'internal', message: '服务端内部错误' };
}

const INTERNAL_DETAIL = new RegExp(
  [
    String.raw`\w+://`, // 网址
    String.raw`\b\d{1,3}(?:\.\d{1,3}){3}\b`, // IP
    String.raw`\b[a-z][\w-]*(?:\.[\w-]+)+:\d{2,5}\b`, // 主机名加端口
    String.raw`(?:^|[\s(:"'])/\w+/|[A-Z]:\\`, // 文件路径
    String.raw`\b(?:token|secret|password|bearer|authorization|(?:app|api|access)[_-]?key)\b`, // 凭证
    String.raw`[\w-]{32,}`, // 像密钥的长串
    String.raw`exception|traceback|\bat \S+ \(|\bE(?:CONN|NOTFOUND|TIMEDOUT)|\bSQL`, // 堆栈和底层报错
  ].join('|'),
  'i',
);

/** 只给人看前 200 个字，所以也只查开头这一段：上面的规则逐字回溯，几万字的报错会卡住整个服务。 */
function presentable(text: string): string {
  return INTERNAL_DETAIL.test(text.slice(0, 1_000)) ? '数据源返回了一个错误，请稍后再试' : clip(text, 200);
}

/** 失败的这一次有没有花掉上游的额度：次数本来就不够，或根本没连上，都不算。 */
export function spentNothing(err: unknown): boolean {
  return err instanceof McpRateLimitError || (err instanceof McpTransportError && err.kind === 'unreachable');
}
