import assert from 'node:assert/strict';
import test from 'node:test';

import {
  McpAuthError,
  McpClient,
  McpProtocolError,
  McpRateLimitError,
  McpToolError,
  McpTransportError,
} from '../dist/mcp/client.js';
import { envelope, startFakeMcp, toolError } from '../test-support/fake-mcp.mjs';

/** 起一个假服务器和一个连它的客户端；测试结束自动清理。 */
async function setup(t, server = {}, client = {}) {
  const fake = await startFakeMcp(server);
  const mcp = new McpClient({
    url: fake.url,
    token: 'test-token',
    protocolVersion: '2025-11-25',
    requestTimeoutMs: 200,
    retryDelayMs: 1,
    reconnectDelayMs: 20,
    ...client,
  });
  t.after(async () => {
    await mcp.close();
    await fake.close();
  });
  return { fake, mcp };
}

const onCall = (fn) => (rpc, info) => (rpc.method === 'tools/call' ? fn(rpc, info) : undefined);
const until = async (check, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('握手顺序符合协议，后续请求带上会话 id、凭证和协商后的协议版本', async (t) => {
  const { fake, mcp } = await setup(t, { protocolVersion: '2025-06-18' });
  await mcp.callToolRaw('get_quote', { code: 'XAUUSD' });

  assert.deepEqual(fake.requests.map((r) => r.method), ['initialize', 'notifications/initialized', 'tools/call']);
  const call = fake.requests[2];
  assert.equal(call.headers['mcp-session-id'], 'session-1');
  assert.equal(call.headers.authorization, 'Bearer test-token');
  // 服务端只会说 2025-06-18，继续自称 2025-11-25 会被严格的实现拒掉
  assert.equal(call.headers['mcp-protocol-version'], '2025-06-18');
  assert.deepEqual(call.rpc.params, { name: 'get_quote', arguments: { code: 'XAUUSD' } });
});

test('并发调用只握手一次', async (t) => {
  const { fake, mcp } = await setup(t);
  await Promise.all(Array.from({ length: 8 }, () => mcp.callToolRaw('get_quote')));
  assert.equal(fake.count('initialize'), 1);
  assert.equal(fake.count('tools/call'), 8);
});

for (const format of ['json', 'sse', 'sse-open']) {
  test(`能读懂 ${format} 形式的响应`, async (t) => {
    const { mcp } = await setup(t, { format, answer: onCall(() => envelope({ code: 'XAUUSD' })) });
    assert.deepEqual(await mcp.callTool('get_quote'), { code: 'XAUUSD' });
  });
}

test('SSE 响应里夹着通知和别人的响应时，只取自己那条，通知照常派发', async (t) => {
  const { mcp } = await setup(t, {
    answer: onCall((rpc) => ({
      raw: [
        ': keep-alive',
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info' } })}`,
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id + 1000, ...envelope('别人的') })}`,
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...envelope('自己的') })}`,
        '',
      ].join('\r\n\r\n'),
    })),
  });
  const notified = [];
  mcp.on('notification', (method, params) => notified.push([method, params]));
  assert.equal(await mcp.callTool('get_quote'), '自己的');
  assert.deepEqual(notified, [['notifications/message', { level: 'info' }]]);
});

test('跨数据块切开的多字节字符和帧分隔符都能拼回来', async (t) => {
  const { mcp } = await setup(t, {
    answer: onCall((rpc) => ({
      raw: `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...envelope('现货黄金'.repeat(40_000)) })}\r\n\r\n`,
    })),
  });
  assert.equal(await mcp.callTool('get_quote'), '现货黄金'.repeat(40_000));
});

test('响应 id 对不上时报错，不把别人的数据当成自己的', async (t) => {
  let calls = 0;
  const { mcp } = await setup(t, {
    answer: onCall(() => {
      calls++;
      return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 99_999, ...envelope('错位') }) };
    }),
  });
  await assert.rejects(mcp.callTool('get_quote'), (err) => err instanceof McpTransportError && err.kind === 'malformed');
  assert.equal(calls, 1);
});

test('工具业务错误、限流、协议错误各归各类，且都不重试', async (t) => {
  const replies = {
    broken: () => toolError('品种不存在'),
    status: () => envelope(null, 500, '内部错误'),
    limited: () => toolError('今日该工具调用次数已达上限'),
    limitedByStatus: () => envelope(null, 429, '今日该工具调用次数已达上限'),
    limitedByRpc: () => ({ error: { code: -32000, message: '今日该工具调用次数已达上限' } }),
    limitedWithNumber: () => toolError('今日该工具调用次数已达 1500 次上限，请明日再试'),
    usedUp: () => toolError('今日额度已用完'),
    tooMany: () => toolError('K 线数量超过上限'),
    invalid: () => ({ error: { code: -32602, message: 'Invalid params' } }),
    bare: () => ({ result: { content: [{ type: 'text', text: '不是 JSON' }] } }),
  };
  const { fake, mcp } = await setup(t, { answer: onCall((rpc) => replies[rpc.params.name]()) });

  const isTool = (err) => err instanceof McpToolError && !(err instanceof McpRateLimitError);
  await assert.rejects(mcp.callTool('broken'), (err) => isTool(err) && err.detail === '品种不存在' && err.tool === 'broken');
  await assert.rejects(mcp.callTool('status'), (err) => isTool(err) && err.detail === '内部错误');
  await assert.rejects(mcp.callTool('bare'), isTool);
  await assert.rejects(mcp.callTool('tooMany'), isTool);
  for (const tool of ['limited', 'limitedByStatus', 'limitedByRpc', 'limitedWithNumber', 'usedUp']) {
    await assert.rejects(mcp.callTool(tool), McpRateLimitError, tool);
  }
  await assert.rejects(mcp.callTool('invalid'), (err) => err instanceof McpProtocolError && err.code === -32602);
  assert.equal(fake.count('tools/call'), Object.keys(replies).length);
  assert.equal(fake.count('initialize'), 1, '业务错误不该牵连会话');
});

test('structuredContent 缺失时从文本里兜底解析信封', async (t) => {
  const { mcp } = await setup(t, {
    answer: onCall(() => ({ result: { content: [{ type: 'text', text: JSON.stringify({ status: 200, data: [1, 2] }) }] } })),
  });
  assert.deepEqual(await mcp.callTool('list_calendar'), [1, 2]);
});

for (const [name, lost] of [
  ['HTTP 404', { status: 404 }],
  ['HTTP 401', { status: 401 }],
  ['HTTP 400 且正文提到 session', { status: 400, body: 'Bad Request: No valid session ID provided' }],
  ['HTTP 400 且正文说还没初始化', { status: 400, body: 'Bad Request: Server not initialized' }],
  ['JSON-RPC -32001', { error: { code: -32001, message: 'Session not found' } }],
]) {
  test(`会话失效（${name}）：重新握手并重放一次，不额外计数`, async (t) => {
    const { fake, mcp } = await setup(t, {
      answer: onCall((_rpc, info) => (info.session === 'session-1' ? lost : envelope('恢复了'))),
    });
    let resent = 0;
    assert.equal(await mcp.callTool('get_quote', {}, { onResend: () => resent++ }), '恢复了');
    assert.equal(fake.count('initialize'), 2);
    assert.equal(resent, 0);
  });
}

test('报错里提到 session、说的却不是会话（例如交易时段）：最多重来一次，多花的那次记账，以后不再重来', async (t) => {
  for (const wrong of [(n) => ({ error: { code: -32000, message: `Market session closed at 10:0${n}` } }), () => ({ status: 400, body: 'symbol feed not initialised' })]) {
    const { fake, mcp } = await setup(t, { answer: onCall((_rpc, info) => wrong(info.seen)) });
    let resent = 0;
    for (let i = 0; i < 4; i++) {
      await assert.rejects(mcp.callTool('get_quote', {}, { onResend: () => resent++ }), (err) => !/会话失效/.test(err.message));
    }
    assert.equal(fake.count('tools/call'), 5);
    assert.equal(fake.count('initialize'), 2);
    if (!wrong().status) assert.equal(resent, 1);
    assert.ok(mcp.connected, '会话还是好的，不能丢');
  }
});

test('会话真的失效、换一次却没好：之后不再重发，但隔一分钟仍会换会话，不会从此一直连不上', async (t) => {
  let broken = true;
  const { fake, mcp } = await setup(t, {
    answer: onCall((_rpc, info) => (broken || info.session !== 'session-3' ? { error: { code: -32001, message: 'Session not found' } } : envelope('恢复了'))),
  });
  await assert.rejects(mcp.callTool('get_quote'), McpProtocolError);
  broken = false; // 上游修好了，但不认之前的会话
  await assert.rejects(mcp.callTool('get_quote'), McpProtocolError);
  assert.equal(fake.count('tools/call'), 3);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  await assert.rejects(mcp.callTool('get_quote'), McpProtocolError);
  assert.equal(await mcp.callTool('get_quote'), '恢复了');
  assert.equal(fake.count('initialize'), 3);
});

test('一批答复里既有自己的，又有一条没写编号的报错：以自己的为准，不管谁先谁后', async (t) => {
  const stray = { jsonrpc: '2.0', id: null, error: { code: -32600, message: '看不懂' } };
  for (const order of [(mine) => [mine, stray], (mine) => [stray, mine]]) {
    const { mcp } = await setup(t, {
      answer: onCall((rpc) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(order({ jsonrpc: '2.0', id: rpc.id, ...envelope('好的') })) })),
    });
    assert.equal(await mcp.callTool('get_quote'), '好的');
  }
});

test('一个请求的会话失效，不会误杀别的请求刚建好的新会话', async (t) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { fake, mcp } = await setup(t, {
    answer: onCall(async (rpc, info) => {
      if (info.session !== 'session-1') return envelope(info.session);
      if (rpc.params.name === 'slow') await held; // 旧会话上的慢请求，等新会话建好之后才收到 404
      return { status: 404 };
    }),
  });
  const slow = mcp.callTool('slow');
  await until(() => fake.count('tools/call') === 1);
  assert.equal(await mcp.callTool('fast'), 'session-2');
  release();
  assert.equal(await slow, 'session-2');
  assert.equal(fake.count('initialize'), 2);
});

test('凭证无效：立刻报鉴权错误，不反复握手', async (t) => {
  const { fake, mcp } = await setup(t, { answer: () => ({ status: 401, body: 'token=abc 无效' }) });
  const states = [];
  mcp.on('status', (s) => states.push(s));
  await assert.rejects(mcp.callTool('get_quote'), (err) => err instanceof McpAuthError && err.status === 401);
  assert.equal(fake.requests.length, 1);
  assert.deepEqual(states, ['connecting', 'down']);
});

test('握手遇到 500 不能当成连接成功', async (t) => {
  const { mcp } = await setup(t, {
    answer: (rpc) => (rpc.method === 'initialize'
      ? { status: 500, headers: { 'content-type': 'application/json' }, body: '{"message":"boom"}' }
      : undefined),
  });
  const states = [];
  mcp.on('status', (s) => states.push(s));
  await assert.rejects(mcp.listTools(), (err) => err instanceof McpTransportError && err.status === 500);
  assert.equal(states.includes('up'), false);
  assert.equal(mcp.connected, false);
});

test('tools/call 超时不重放：上游多半已经计数，再发一次就是白扣额度', async (t) => {
  const { fake, mcp } = await setup(t, { answer: onCall(() => 'hang') }, { requestTimeoutMs: 60 });
  let resent = 0;
  await assert.rejects(
    mcp.callTool('get_quote', {}, { onResend: () => resent++ }),
    (err) => err instanceof McpTransportError && err.kind === 'timeout',
  );
  assert.equal(fake.count('tools/call'), 1);
  assert.equal(resent, 0);
});

test('握手一直没有答复：等一个超时就报错，不让人干等三轮；上游好了照常用', async (t) => {
  let hang = true;
  const { fake, mcp } = await setup(t, { answer: (rpc) => (hang && rpc.method === 'initialize' ? 'hang' : undefined) }, { requestTimeoutMs: 60 });
  const calls = [mcp.callTool('get_quote'), mcp.listTools()];
  for (const { reason } of await Promise.allSettled(calls)) assert.equal(reason.kind, 'timeout');
  assert.equal(fake.count('initialize'), 1);
  hang = false;
  assert.equal((await mcp.listTools()).length, 1);
});

test('不计额度的请求超时可以重试', async (t) => {
  const { fake, mcp } = await setup(
    t,
    { answer: (rpc, info) => (rpc.method === 'tools/list' && info.seen === 1 ? 'hang' : undefined) },
    { requestTimeoutMs: 60 },
  );
  assert.equal((await mcp.listTools()).length, 1);
  assert.equal(fake.count('tools/list'), 2);
});

test('网关 502 时 tools/call 只重发一次，并如实告诉账本多发了一次', async (t) => {
  const { fake, mcp } = await setup(t, { answer: onCall((_rpc, info) => (info.seen === 1 ? { status: 502 } : envelope('好了'))) });
  let resent = 0;
  assert.equal(await mcp.callTool('get_quote', {}, { onResend: () => resent++ }), '好了');
  assert.equal(fake.count('tools/call'), 2);
  assert.equal(fake.count('initialize'), 2, '上游可能重启过，重发前先换新会话');
  assert.equal(resent, 1);

  const down = await setup(t, { answer: onCall(() => ({ status: 503 })) });
  await assert.rejects(down.mcp.callTool('get_quote'), (err) => err.status === 503);
  assert.equal(down.fake.count('tools/call'), 2);
});

test('连接中途被掐断时重发一次并计数', async (t) => {
  const { fake, mcp } = await setup(t, { answer: onCall((_rpc, info) => (info.seen === 1 ? 'reset' : envelope('好了'))) });
  let resent = 0;
  assert.equal(await mcp.callTool('get_quote', {}, { onResend: () => resent++ }), '好了');
  assert.equal(fake.count('tools/call'), 2);
  assert.equal(resent, 1);
});

test('上游没开机：归为 unreachable，重试不计数', async (t) => {
  const { fake, mcp } = await setup(t);
  await fake.close();
  let resent = 0;
  await assert.rejects(
    mcp.callTool('get_quote', {}, { onResend: () => resent++ }),
    (err) => err instanceof McpTransportError && err.kind === 'unreachable',
  );
  assert.equal(resent, 0);
});

test('HTTP 429 和 4xx 不重试，并带上 Retry-After', async (t) => {
  const later = (sec) => ({ status: 429, headers: { 'retry-after': new Date(Date.now() + sec * 1000).toUTCString() } });
  const replies = { busy: { status: 429, headers: { 'retry-after': '7' } }, dated: later(60), past: later(-60), invalid: { status: 400, body: 'bad arguments' }, other: { status: 422 } };
  const { fake, mcp } = await setup(t, { answer: onCall((rpc) => replies[rpc.params.name]) });
  await assert.rejects(mcp.callTool('busy'), (err) => err.status === 429 && err.retryAfterMs === 7_000 && !(err instanceof McpRateLimitError));
  await assert.rejects(mcp.callTool('dated'), (err) => err.retryAfterMs > 50_000 && err.retryAfterMs <= 60_000);
  await assert.rejects(mcp.callTool('past'), (err) => err.status === 429 && err.retryAfterMs === undefined);
  await assert.rejects(mcp.callTool('invalid'), (err) => err.status === 400);
  await assert.rejects(mcp.callTool('other'), (err) => err.status === 422);
  assert.equal(fake.count('tools/call'), Object.keys(replies).length);
  assert.equal(fake.count('initialize'), 1);
});

test('读不懂的响应只报错一次，不重发', async (t) => {
  for (const reply of [
    { status: 200, headers: { 'content-type': 'text/html' }, body: '<html>维护中</html>' },
    { status: 200, headers: { 'content-type': 'application/json' }, body: '' },
    { raw: 'data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n' },
    { result: null },
  ]) {
    const { fake, mcp } = await setup(t, { answer: onCall(() => reply) });
    await assert.rejects(mcp.callTool('get_quote'));
    assert.equal(fake.count('tools/call'), 1, JSON.stringify(reply));
  }
});

test('资源读取：正文缺失或不是 JSON 都给出明确错误', async (t) => {
  const texts = { 'quote://ok': '{"data":[{"code":"XAUUSD"}]}', 'quote://bare': '[1]', 'quote://bad': '<html>', 'quote://empty': '' };
  const { mcp } = await setup(t, {
    answer: (rpc) => (rpc.method === 'resources/read' ? { result: { contents: [{ uri: rpc.params.uri, text: texts[rpc.params.uri] }] } } : undefined),
  });
  assert.deepEqual(await mcp.readResource('quote://ok'), [{ code: 'XAUUSD' }]);
  assert.deepEqual(await mcp.readResource('quote://bare'), [1]);
  await assert.rejects(mcp.readResource('quote://bad'), McpToolError);
  await assert.rejects(mcp.readResource('quote://empty'), McpToolError);
});

test('推送流：派发通知，断线后带 Last-Event-ID 重连', async (t) => {
  const { fake, mcp } = await setup(t, {
    stream: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('id: 42\ndata: {"jsonrpc":"2.0","method":"notifications/resources/list_changed"}\n\n');
    },
  });
  const notified = [];
  mcp.on('notification', (method) => notified.push(method));
  mcp.openNotificationStream();
  mcp.openNotificationStream(); // 重复打开不能多起一条
  await until(() => fake.requests.filter((r) => r.http === 'GET').length === 2);
  const gets = fake.requests.filter((r) => r.http === 'GET');
  assert.equal(gets[0].headers['last-event-id'], undefined);
  assert.equal(gets[1].headers['last-event-id'], '42');
  assert.equal(notified[0], 'notifications/resources/list_changed');
});

test('上游只给个事件编号就断开：过一会儿凭编号取回答复，不重发、不多扣额度', async (t) => {
  for (const cut of ['end', 'reset']) {
    let resumed = 0;
    const { fake, mcp } = await setup(t, {
      answer: onCall(() => ({ primed: cut })),
      stream: (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // 第一次来取还没好，再给一个编号让它下次接着来
        if (++resumed === 1) return res.end('id: e-2\ndata:\n\n');
        const call = fake.requests.find((r) => r.method === 'tools/call').rpc;
        return res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: call.id, ...envelope({ from: req.headers['last-event-id'] }) })}\n\n`);
      },
    }, { requestTimeoutMs: 5_000 });
    let sent = 1;
    const data = await mcp.callTool('get_quote', {}, { onResend: () => sent++ });
    assert.equal(data.from, 'e-2');
    assert.deepEqual([fake.count('tools/call'), sent], [1, 1], cut);
    assert.deepEqual(fake.requests.filter((r) => r.http === 'GET').map((r) => r.headers['last-event-id']), ['e-1', 'e-2']);
  }
});

test('上游不支持续取、或一直取不到答复：不重发，到了时限就报错', async (t) => {
  const refused = await setup(t, { answer: onCall(() => ({ primed: 'end' })) }, { requestTimeoutMs: 5_000 });
  await assert.rejects(refused.mcp.callTool('get_quote'), (err) => err.kind === 'malformed');
  const never = await setup(t, {
    answer: onCall(() => ({ primed: 'end' })),
    stream: (_req, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('id: e-9\ndata:\n\n'),
  });
  await assert.rejects(never.mcp.callTool('get_quote'), (err) => err.kind === 'timeout');
  assert.ok(never.fake.requests.filter((r) => r.http === 'GET').length >= 2);
  assert.deepEqual([refused.fake.count('tools/call'), never.fake.count('tools/call')], [1, 1]);
});

test('上游发来的 ping 要应答，别的请求明说不支持，都不当成通知派发', async (t) => {
  const { fake, mcp } = await setup(t, {
    stream: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const msg of [{ id: 'p-1', method: 'ping' }, { id: 7, method: 'roots/list' }, { method: 'notifications/tools/list_changed' }]) {
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n\n`);
      }
    },
  });
  const seen = [];
  mcp.on('notification', (method) => seen.push(method));
  mcp.openNotificationStream();
  const replies = () => fake.requests.filter((r) => r.rpc && !r.method).map((r) => r.rpc);
  await until(() => replies().length === 2 && seen.length === 1);
  assert.deepEqual(replies().find((r) => r.id === 'p-1'), { jsonrpc: '2.0', id: 'p-1', result: {} });
  assert.equal(replies().find((r) => r.id === 7).error.code, -32601);
  assert.deepEqual(seen, ['notifications/tools/list_changed']);
  assert.ok(fake.requests.filter((r) => r.rpc && !r.method).every((r) => r.headers['mcp-session-id'] === 'session-1'));
});

for (const [name, body] of [['一连上就被关', ''], ['每送一条通知就被关', 'data: {"jsonrpc":"2.0","method":"notifications/message"}\n\n']]) {
  test(`推送流${name}：退避要越来越长，不能每秒重连一次`, async (t) => {
    const stream = (_req, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body);
    const { fake, mcp } = await setup(t, { stream }, { reconnectDelayMs: 100 });
    mcp.openNotificationStream();
    const gets = () => fake.requests.filter((r) => r.http === 'GET');
    await until(() => gets().length === 3, 5_000);
    const [a, b, c] = gets().map((r) => r.at);
    assert.ok(c - b > (b - a) * 1.5, `第二次等待 ${c - b}ms 应明显长于第一次 ${b - a}ms`);
  });
}

test('推送流一直 401，工具调用却好好的：只换一次会话，不一遍遍重新握手', async (t) => {
  const { fake, mcp } = await setup(t, { stream: (_req, res) => res.writeHead(401).end() });
  mcp.openNotificationStream();
  await until(() => fake.requests.filter((r) => r.http === 'GET').length === 5, 5_000);
  assert.equal(fake.count('initialize'), 2);
  await mcp.callToolRaw('get_quote');
  assert.equal(fake.count('initialize'), 2);
});

test('服务端不提供推送流（405）时不再重试；关闭客户端能立刻结束等待', async (t) => {
  const { fake, mcp } = await setup(t);
  const states = [];
  mcp.on('notifyStream', (s) => states.push(s));
  mcp.openNotificationStream();
  await until(() => states.length === 1);
  assert.deepEqual(states, ['unsupported']);
  assert.equal(fake.requests.filter((r) => r.http === 'GET').length, 1);
});

test('推送流地址是 404 的服务端：换过一次新会话就不再试，工具调用不受连累', async (t) => {
  const { fake, mcp } = await setup(t, { stream: (_req, res) => res.writeHead(404).end() });
  const states = [];
  mcp.on('notifyStream', (s) => states.push(s));
  mcp.openNotificationStream();
  await until(() => states.includes('unsupported'), 5_000);
  assert.equal(fake.requests.filter((r) => r.http === 'GET').length, 2);
  await mcp.callToolRaw('get_quote');
  assert.equal(fake.count('initialize'), 2, '第二个会话还是好的，不用再握手');
});

test('推送流连上过、后来报 404：是会话过期，换新会话接着连', async (t) => {
  let gets = 0;
  const { fake, mcp } = await setup(t, {
    stream: (_req, res) => {
      if (++gets === 2 || gets === 3) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return gets === 1 ? res.end('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n') : res.write(':ok\n\n');
    },
  });
  const states = [];
  mcp.on('notifyStream', (s) => states.push(s));
  mcp.openNotificationStream();
  await until(() => states.filter((s) => s === 'open').length === 2, 10_000);
  assert.ok(!states.includes('unsupported'));
  assert.equal(fake.count('initialize'), 2, '换过一次还是 404，就不是会话的问题，不再换');
});

test('关闭时通知上游释放会话，之后的调用直接失败', async (t) => {
  const { fake, mcp } = await setup(t);
  await mcp.callToolRaw('get_quote');
  await mcp.close();
  const last = fake.requests.at(-1);
  assert.equal(last.http, 'DELETE');
  assert.equal(last.headers['mcp-session-id'], 'session-1');
  await assert.rejects(mcp.callToolRaw('get_quote'), /已关闭/);
  assert.equal(fake.count('initialize'), 1);
});

test('握手到一半就关闭：等会话编号到手再释放，不留在上游；上游一直不答也不会卡住退出', async (t) => {
  let opening;
  const { fake, mcp } = await setup(t, {
    answer: async (rpc) => { if (rpc.method === 'initialize') await new Promise((r) => { opening = r; }); },
  });
  const call = assert.rejects(mcp.callToolRaw('get_quote'), /已关闭/);
  await until(() => opening);
  const closing = mcp.close();
  opening();
  await closing;
  await call;
  assert.equal(fake.requests.at(-1).http, 'DELETE');
  assert.equal(fake.requests.at(-1).headers['mcp-session-id'], 'session-1');
  assert.equal(fake.count('tools/call'), 0);

  const stuck = await setup(t, { answer: () => 'hang' }, { requestTimeoutMs: 10_000 });
  stuck.mcp.callToolRaw('get_quote').catch(() => {});
  await until(() => stuck.fake.count('initialize') === 1);
  const from = Date.now();
  await stuck.mcp.close();
  assert.ok(Date.now() - from < 3_000);
});

test('initialized 通知被网关吞掉时整个握手重来，不会从此每次调用都失败', async (t) => {
  const { fake, mcp } = await setup(t, {
    answer: (rpc, info) => (rpc.method === 'notifications/initialized' && info.seen === 1 ? { status: 502 } : undefined),
  });
  assert.equal((await mcp.listTools()).length, 1);
  assert.equal(fake.count('initialize'), 2);
  await until(() => fake.requests.some((r) => r.http === 'DELETE' && r.headers['mcp-session-id'] === 'session-1'));
});

test('会话失效只看文字里有没有说到会话：各种错误码都能恢复，-32001 表示超时时不重放', async (t) => {
  for (const code of [-32600, -32000, -32002, -32001]) {
    const lost = await setup(t, { answer: onCall((_rpc, info) => (info.seen === 1 ? { error: { code, message: 'Session not found' } } : envelope('好了'))) });
    assert.equal(await lost.mcp.callTool('get_quote'), '好了');
    assert.equal(lost.fake.count('initialize'), 2);
  }
  const slow = await setup(t, { answer: onCall(() => ({ error: { code: -32001, message: 'Request timed out' } })) });
  await assert.rejects(slow.mcp.callTool('get_quote'), McpProtocolError);
  assert.equal(slow.fake.count('tools/call'), 1);
});

test('调用没发出去就告诉账本退回：连接被拒、连接阶段超时、握手失败都算', async (t) => {
  const unsent = async (mcp) => {
    let n = 0;
    await assert.rejects(mcp.callTool('get_quote', {}, { onUnsent: () => n++ }));
    return n;
  };
  const off = await setup(t);
  await off.fake.close();
  assert.equal(await unsent(off.mcp), 1);
  const refused = await setup(t, { answer: (rpc) => (rpc.method === 'initialize' ? { status: 500 } : undefined) });
  assert.equal(await unsent(refused.mcp), 1);
  const denied = await setup(t, { answer: (rpc) => (rpc.method === 'initialize' ? { error: { code: -32603, message: 'internal' } } : undefined) });
  assert.equal(await unsent(denied.mcp), 1);
  const answered = await setup(t, { answer: onCall(() => ({ status: 422 })) });
  assert.equal(await unsent(answered.mcp), 0, '上游已经答复的不能退');

  const { mcp } = await setup(t);
  await mcp.listTools();
  const socket = (syscall) => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT', syscall } });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async () => { throw socket('connect'); };
  assert.equal(await unsent(mcp), 1);
  globalThis.fetch = async () => { throw socket('read'); };
  assert.equal(await unsent(mcp), 1, '会话已丢、重新握手也没成功，同样没发出去');
});

test('通知的监听方抛错，不影响已经到手的答复', async (t) => {
  const { fake, mcp } = await setup(t, {
    answer: onCall((rpc) => ({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: `data: {"jsonrpc":"2.0","method":"notifications/message"}\n\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...envelope('到手') })}\r\n\n`,
    })),
  });
  mcp.on('notification', () => { throw new Error('监听方坏了'); });
  assert.equal(await mcp.callTool('get_quote'), '到手');
  assert.equal(fake.count('tools/call'), 1);
});

test('不计额度的请求遇到 500 也重试；422 这类明确答复不必重新握手', async (t) => {
  const { fake, mcp } = await setup(t, {
    answer: (rpc, info) => {
      if (rpc.method === 'tools/list' && info.seen === 1) return { status: 500 };
      return rpc.method === 'tools/call' ? { status: 422 } : undefined;
    },
  });
  assert.equal((await mcp.listTools()).length, 1);
  const before = fake.count('initialize');
  for (let i = 0; i < 3; i++) await assert.rejects(mcp.callTool('get_quote'), (err) => err.status === 422);
  assert.equal(fake.count('initialize'), before);
});

test('上游说了要等一阵（503 带 Retry-After），计额度的调用不马上重发', async (t) => {
  const { fake, mcp } = await setup(t, { answer: onCall(() => ({ status: 503, headers: { 'retry-after': '120' } })) });
  await assert.rejects(mcp.callTool('get_quote'), (err) => err.retryAfterMs === 120_000);
  assert.equal(fake.count('tools/call'), 1);
});

test('HTTP 429 的正文写明当日上限时按额度用完处理', async (t) => {
  const { mcp } = await setup(t, { answer: onCall(() => ({ status: 429, body: '今日该工具调用次数已达上限' })) });
  await assert.rejects(mcp.callTool('get_quote'), McpRateLimitError);
});

test('会话换了一次还是失效：最多重放一次就报错，不会无限重来', async (t) => {
  const { fake, mcp } = await setup(t, { answer: onCall((_rpc, info) => (info.seen > 20 ? envelope('不该到这里') : { status: 404 })) });
  await assert.rejects(mcp.callTool('get_quote'), (err) => err.status === 404);
  assert.equal(fake.count('tools/call'), 2);
});

test('推送流：换了会话就不再带旧会话的事件编号；只传到一半的事件不算收到，断线后请上游补发', async (t) => {
  const event = (id) => `id: ${id}\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"id":${id}}}\n\n`;
  const replies = [
    (res) => res.end(event(41) + event(42).slice(0, -6)), // 第二条没传完
    (res) => res.end(event(42)),
    (res) => res.writeHead(404).end(),
    (res) => res.write(':ok\n\n'),
  ];
  let gets = 0;
  const { fake, mcp } = await setup(t, {
    stream: (_req, res) => {
      const reply = replies[gets++];
      if (gets !== 3) res.writeHead(200, { 'content-type': 'text/event-stream' });
      return reply(res);
    },
  });
  const seen = [];
  mcp.on('notification', (_method, params) => seen.push(params.id));
  mcp.openNotificationStream();
  await until(() => gets === 4, 5_000);
  assert.deepEqual(fake.requests.filter((r) => r.http === 'GET').map((r) => r.headers['last-event-id']), [undefined, '41', '42', undefined]);
  assert.deepEqual(seen, [41, 42]);
});

for (const [name, reply] of [
  ['普通答复', { status: 200, headers: { 'content-type': 'application/json' }, body: 'x'.repeat(17 * 1024 * 1024) }],
  ['流式答复', { raw: `data: ${'x'.repeat(17 * 1024 * 1024)}` }],
]) {
  test(`${name}大得离谱时中途就断开，不把内存撑爆，也不重发`, async (t) => {
    const { fake, mcp } = await setup(t, { answer: onCall(() => reply) }, { requestTimeoutMs: 20_000 });
    await assert.rejects(mcp.callTool('get_quote'), /响应过大/);
    assert.equal(fake.count('tools/call'), 1);
  });
}
