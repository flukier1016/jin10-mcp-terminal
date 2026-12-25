import http from 'node:http';

/**
 * 假的 MCP 服务器，只监听 127.0.0.1。测试一律用它代替金十和智堡，绝不连真实接口。
 *
 * `answer(rpc, info)` 决定每个 POST 怎么答：
 *   undefined                    走默认行为（握手成功、工具返回空对象）
 *   { result } / { error }       正常的 JSON-RPC 响应，按 format 包装
 *   { status, headers, body }    原样返回这个 HTTP 响应
 *   { raw }                      200 的 text/event-stream，正文原样写出后关流
 *   { primed: 'end' | 'reset' }  只给一个事件编号 e-1 就正常关流或掐断，等客户端凭编号来取
 *   'hang'                       收下请求但一直不答
 *   'reset'                      直接掐断连接
 *
 * format: json | sse | sse-open（sse-open 答完之后故意不关流）
 */
export async function startFakeMcp({ answer = () => undefined, format = 'json', protocolVersion, stream } = {}) {
  const requests = [];
  const sockets = new Set();
  let sessions = 0;

  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const rpc = text ? JSON.parse(text) : undefined;
    const entry = { http: req.method, method: rpc?.method, rpc, headers: req.headers, at: Date.now() };
    requests.push(entry);

    if (req.method === 'GET') return stream ? stream(req, res, requests) : res.writeHead(405).end();
    if (req.method === 'DELETE') return res.writeHead(200).end();

    const info = { session: req.headers['mcp-session-id'], seen: requests.filter((r) => r.method === rpc.method).length };
    const out = (await answer(rpc, info)) ?? defaultAnswer(rpc, protocolVersion);
    if (out === 'hang') return undefined;
    if (out === 'reset') return req.socket.destroy();
    if (out.status) return res.writeHead(out.status, out.headers).end(out.body ?? '');

    const headers = rpc.method === 'initialize' ? { 'mcp-session-id': `session-${++sessions}` } : {};
    if (out.primed) {
      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
      return res.write('id: e-1\nretry: 20\ndata:\n\n', () => (out.primed === 'end' ? res.end() : req.socket.destroy()));
    }
    if (out.raw !== undefined) {
      return res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' }).end(out.raw);
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...out });
    if (format === 'json') return res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(body);
    res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
    res.write(`event: message\ndata: ${body}\n\n`);
    if (format === 'sse') res.end();
    return undefined;
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests,
    /** 收到过多少次某个 JSON-RPC 方法。 */
    count: (method) => requests.filter((r) => r.method === method).length,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function defaultAnswer(rpc, protocolVersion) {
  switch (rpc.method) {
    case 'initialize':
      return {
        result: {
          protocolVersion: protocolVersion ?? rpc.params.protocolVersion,
          serverInfo: { name: 'fake-mcp', version: '0.0.1' },
          capabilities: {},
        },
      };
    case 'notifications/initialized':
    case undefined: // 客户端回给上游的答复
      return { status: 202 };
    case 'tools/list':
      return { result: { tools: [{ name: 'get_quote' }] } };
    default:
      return { result: {} };
  }
}

/** 金十统一信封：structuredContent = { status, message, data }。 */
export const envelope = (data, status = 200, message = 'ok') => ({
  result: { structuredContent: { status, message, data } },
});

/** 工具业务错误（isError=true）。 */
export const toolError = (text) => ({ result: { isError: true, content: [{ type: 'text', text }] } });
