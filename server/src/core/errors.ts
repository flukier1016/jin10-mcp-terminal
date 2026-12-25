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
 * 工具业务错误（例如“品种不存在”）本来就是写给人看的，保留原话，只限长度。
 */
export function toPublicError(err: unknown): PublicError {
  if (err instanceof McpRateLimitError) {
    return { status: 429, kind: 'rate_limit', tool: err.tool, message: clip(err.detail) };
  }
  if (err instanceof McpToolError) {
    return { status: 502, kind: 'tool', tool: err.tool, message: clip(err.detail) };
  }
  if (err instanceof McpProtocolError) {
    return { status: 502, kind: 'protocol', message: '数据源拒绝了这次请求' };
  }
  if (err instanceof McpAuthError) {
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

const clip = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text);
