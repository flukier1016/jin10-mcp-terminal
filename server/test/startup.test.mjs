import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ResearchMatrix } from '../dist/matrix/store.js';
import { cleanup } from '../test-support/cleanup.mjs';
import { envelope, startFakeMcp } from '../test-support/fake-mcp.mjs';
import { openStream, until } from '../test-support/http.mjs';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

function temp(t) {
  return cleanup(t).dir(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-start-')));
}

/** 起一个真实的进程，收集它的输出。上游地址是本机废弃端口，不会碰到真实接口。 */
function run(t, script, args, env) {
  const child = spawn(process.execPath, [path.join(dist, script), ...args], { env: { ...process.env, HOST: '127.0.0.1', ...env } });
  const proc = { child, output: '', exit: once(child, 'exit').then(([code, signal]) => code ?? signal) };
  cleanup(t).stop(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await proc.exit;
  });
  for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', (chunk) => { proc.output += chunk; });
  proc.says = async (pattern, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!pattern.test(proc.output)) {
      if (Date.now() >= deadline) assert.fail(`等了 ${ms} 毫秒，没有等到 ${pattern}：\n${proc.output}`);
      const ended = await Promise.race([
        proc.exit.then(() => true),
        once(child.stdout, 'data').then(() => false),
        new Promise((resolve) => setTimeout(() => resolve(false), 250)),
      ]);
      if (ended && !pattern.test(proc.output)) assert.fail(`进程已退出，没有等到 ${pattern}：\n${proc.output}`);
    }
  };
  return proc;
}

async function startUpstream(t) {
  const upstream = await startFakeMcp();
  cleanup(t).stop(() => upstream.close());
  return upstream;
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

test('端口被占用：立刻退出并说明原因，不会留在后台白花额度', async (t) => {
  const taken = net.createServer().listen(0, '127.0.0.1');
  await once(taken, 'listening');
  t.after(() => taken.close());
  const upstream = await startFakeMcp();
  cleanup(t).stop(() => upstream.close());
  const server = run(t, 'index.js', [], { PORT: String(taken.address().port), STATE_DIR: temp(t), JIN10_MCP_URL: upstream.url });
  assert.equal(await server.exit, 1);
  assert.match(server.output, /EADDRINUSE/);
  assert.doesNotMatch(server.output, /已启动/);
  assert.equal(upstream.requests.length, 0);
});

test('配置缺了或写错了：启动就退出，并说清楚是哪一项', async (t) => {
  const refused = async (env) => {
    const server = run(t, 'index.js', [], { PORT: '1', STATE_DIR: temp(t), ...env });
    return [await server.exit, server.output];
  };
  const cases = [
    [{ JIN10_TOKEN: '' }, /缺少 JIN10_TOKEN/],
    [{ JIN10_MCP_URL: 'mcp.jin10.com' }, /JIN10_MCP_URL/],
    [{ WISBURG_LIVE_ENABLED: 'true' }, /WISBURG_TOKEN/],
    [{ CORS_ORIGIN: 'example.com' }, /CORS_ORIGIN/],
  ];
  const results = await Promise.all(cases.map(([env]) => refused(env)));
  for (const [i, [code, output]] of results.entries()) {
    assert.equal(code, 1, output);
    assert.match(output, cases[i][1]);
  }
});

test('看不懂的配置项、写不进的状态目录：照常启动，日志里逐条说明', async (t) => {
  const dir = temp(t);
  const file = path.join(dir, '是个文件');
  fs.writeFileSync(file, '');
  const upstream = await startUpstream(t);
  const server = run(t, 'index.js', [], {
    PORT: String(await freePort()), STATE_DIR: path.join(file, 'state'), MATRIX_DB_PATH: path.join(dir, 'matrix.sqlite'), JIN10_MCP_URL: upstream.url,
    DAILY_TOOL_LIMIT: '1,000', QUOTA_ON_DEMAND_RATIO: '30', POLL_WHEN_IDLE: 'flase', COVERAGE_SCOPE: 'all', DEFAULT_WATCHLIST: '黄金',
    SUSTAIN_HOURS: '12', TRUST_PROXY_HOPS: '0', ALWAYS_ON_UNIVERSE: 'on',
  });
  await server.says(/1500\/天，保留 10%，铺满 12h/);
  assert.deepEqual([...server.output.matchAll(/(\w+) 填的值用不了，按默认的 (\S+) 运行/g)].map((m) => [m[1], m[2]]), [
    ['DAILY_TOOL_LIMIT', '1500'], ['QUOTA_ON_DEMAND_RATIO', '0.3'], ['POLL_WHEN_IDLE', 'true'], ['COVERAGE_SCOPE', 'full'],
    ['DEFAULT_WATCHLIST', 'XAUUSD,XAGUSD,USOIL,UKOIL,USDCNH,USDJPY,EURUSD,COPPER'],
  ]);
  await server.says(/额度状态写入失败，重启后计数可能丢失/);
});

test('上游连不上、研究矩阵文件损坏：页面和接口照样能用，收到停止信号后干净退出', async (t) => {
  const dir = temp(t);
  const broken = path.join(dir, 'matrix.sqlite');
  fs.writeFileSync(broken, '不是数据库'.repeat(500));
  const port = await freePort();
  const server = run(t, 'index.js', [], { PORT: String(port), STATE_DIR: dir, MATRIX_DB_PATH: broken, MATRIX_READ_ONLY: 'true' });
  await server.says(/已启动/);
  assert.match(server.output, /研究矩阵打不开/);

  const base = `http://127.0.0.1:${port}`;
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const { data } = await health.json();
  assert.equal(data.matrix, 'unavailable');
  assert.notEqual(data.upstream, 'up');
  assert.equal((await fetch(`${base}/api/universe`)).status, 200);

  // 有人还连着推送，也不能拖住退出
  const page = await openStream(`${base}/api/stream`);
  await page.until((events) => events.some((e) => e.type === 'hello'));
  const asked = Date.now();
  server.child.kill('SIGTERM');
  // Windows 没有能接住的停止信号，进程只会被直接结束，谈不上干净退出
  assert.equal(await server.exit, process.platform === 'win32' ? 'SIGTERM' : 0);
  assert.ok(Date.now() - asked < 5_000, `退出花了 ${Date.now() - asked} 毫秒`);
  await page.close();
});

test('演示模式不打开真实的研究库：给人看的是演示内容，旧库也不会被顺手升级', async (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'wisburg-matrix.sqlite');
  const real = new ResearchMatrix(file);
  real.upsertWisburgItem('report:ib', { id: '1', title: '真实研报', time: '2026-07-01T00:00:00+08:00' });
  real.close();
  const before = fs.readFileSync(file);

  const port = await freePort();
  const server = run(t, 'index.js', [], { DEMO_MODE: 'true', JIN10_TOKEN: '', PORT: String(port), STATE_DIR: dir, MATRIX_DB_PATH: file });
  await server.says(/已启动/);
  const get = async (url) => (await (await fetch(`http://127.0.0.1:${port}/api/matrix${url}`)).json()).data;
  assert.equal((await get('/search?q=真实研报')).total, 0);
  const { total, items } = await get('/search?q=黄金&limit=100');
  assert.ok(total >= 3 && items.every((item) => item.title.endsWith('（演示）')), JSON.stringify(items.map((i) => i.title)));
  const { cells } = await get('/grid');
  assert.ok(new Set(cells.map((c) => c.row)).size >= 20, '二维矩阵不该是空的');
  for (const stance of ['偏多', '中性', '偏空']) assert.ok(cells.some((c) => c.column === stance), `没有${stance}的`);
  server.child.kill('SIGTERM');
  // Windows 没有能接住的停止信号，进程只会被直接结束
  assert.equal(await server.exit, process.platform === 'win32' ? 'SIGTERM' : 0);
  assert.ok(fs.readFileSync(file).equals(before), '真实的库被动过');
});

test('连上上游正常启动：行情推到页面，上游说品种变了就重取，研究矩阵自动同步，退出时释放会话', async (t) => {
  const sse = { 'content-type': 'text/event-stream' };
  let codes = [{ code: 'XAUUSD', name: '现货黄金' }];
  let push;
  const jin10 = await startFakeMcp({
    format: 'sse',
    stream: (_req, res) => { push = (msg) => res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n\n`); res.writeHead(200, sse).write(':ok\n\n'); },
    answer: ({ method, params }) => {
      if (method === 'resources/read') return { result: { contents: [{ uri: params.uri, text: JSON.stringify({ data: codes }) }] } };
      if (method !== 'tools/call') return undefined;
      const { name, arguments: { code } = {} } = params;
      if (name === 'get_quote') return envelope({ code, name: code, time: new Date().toISOString(), open: '100', close: '103', high: '104', low: '99', volume: 1, ups_price: '3', ups_percent: '3.00' });
      if (name === 'get_kline') return envelope({ code, name: code, klines: [] });
      return envelope(name === 'list_calendar' ? [] : { items: [], next_cursor: null, has_more: false });
    },
  });
  const wisburg = await startFakeMcp({
    answer: ({ method, params }) => {
      if (method !== 'tools/call') return undefined;
      const first = params.name === 'list-institutional-reports' ? 'Found 1 reports:\n\n[7] 黄金：央行购金\n  date: 2026-12-01T09:00:00+08:00' : 'Found 0 reports:';
      const text = params.name.startsWith('get-') ? '# 黄金：央行购金\n\n- ID: 7\n\n正文' : `${first}\n\n--- Page Info ---\nNo more pages`;
      return { result: { content: [{ type: 'text', text }] } };
    },
  });
  cleanup(t).stop(() => Promise.all([jin10.close(), wisburg.close()]));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = run(t, 'index.js', [], {
    PORT: String(port), STATE_DIR: temp(t), JIN10_MCP_URL: jin10.url,
    WISBURG_LIVE_ENABLED: 'true', WISBURG_MATRIX_AUTO_SYNC: 'true', WISBURG_TOKEN: 'test-token', WISBURG_MCP_URL: wisburg.url,
  });
  await server.says(/已启动/);
  const page = await openStream(`${base}/api/stream?codes=XAUUSD&focus=XAUUSD`);
  await page.until(() => page.of('quote').some((e) => e.quote.code === 'XAUUSD' && e.quote.close === '103'), 10_000);
  await server.says(/金十 MCP 推送流: open/);

  codes = [...codes, { code: 'NEWCODE', name: '新品种' }];
  push({ method: 'notifications/resources/list_changed' });
  await page.until(() => page.of('codes').some((e) => e.codes.some((c) => c.code === 'NEWCODE')), 5_000);

  await server.says(/Matrix 自动同步结束/);
  const search = await (await fetch(`${base}/api/matrix/search?q=${encodeURIComponent('央行购金')}`)).json();
  assert.equal(search.data.total, 1);
  assert.equal((await (await fetch(`${base}/api/health`)).json()).data.upstream, 'up');

  server.child.kill('SIGTERM');
  await server.exit;
  await page.close();
  if (process.platform === 'win32') return; // 被直接结束，来不及告诉上游
  assert.deepEqual([jin10, wisburg].map((fake) => fake.requests.at(-1).http), ['DELETE', 'DELETE']);
});

test('矩阵命令行：只读时不许改库；没开实时连接时说清楚原因；失败返回非零', async (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'matrix.sqlite');
  new ResearchMatrix(file).close();
  const cli = async (args, env = {}) => {
    const proc = run(t, 'matrix/cli.js', args, { STATE_DIR: dir, MATRIX_DB_PATH: file, ...env });
    return [await proc.exit, proc.output.replaceAll('\r\n', '\n')];
  };
  const readOnly = { MATRIX_READ_ONLY: 'true' };
  const wrong = [[['--sources='], /要写明同步哪几个来源/], [['--page-size='], /不小于 1 的数/], [['--concurrency=0'], /不小于 1 的数/], [['--max-pages='], /不小于 0 的数/], [['--stats', '--reset-lists'], /不能和 --reset-lists 一起用/]];
  for (const [i, [code, output]] of (await Promise.all(wrong.map(([args]) => cli(args)))).entries()) {
    assert.equal(code, 1, output);
    assert.match(output, wrong[i][1]);
  }
  assert.deepEqual(await cli(['--reindex']), [0, '重建索引完成：0 篇文档\n'], '只重建索引，不接着去同步');

  const [stats, reindex, refused, offline, typo, unreachable] = await Promise.all([
    cli(['--stats'], readOnly),
    cli(['--reindex', '--stats'], readOnly),
    cli([], readOnly),
    cli([]),
    cli(['--statz']),
    cli([], { WISBURG_LIVE_ENABLED: 'true', WISBURG_TOKEN: 'test-token' }),
  ]);
  assert.equal(stats[0], 0);
  assert.equal(JSON.parse(stats[1]).documents, 0);

  // 路径写错时不能建个空库出来，看着像是“0 篇”
  const typed = path.join(dir, 'typo.sqlite');
  for (const [args, reason] of [[['--stats'], /数据库不存在.*typo\.sqlite/], [['--reindex'], /数据库不存在/], [[], /实时连接已关闭/]]) {
    const [code, output] = await cli(args, { MATRIX_DB_PATH: typed });
    assert.deepEqual([code, fs.existsSync(typed)], [1, false], output);
    assert.match(output, reason);
  }
  for (const [code, output, reason] of [[...reindex, /只能用 --stats/], [...refused, /只能用 --stats/], [...offline, /实时连接已关闭/], [...typo, /未知参数 --statz/], [...unreachable, /失败：/]]) {
    assert.equal(code, 1, output);
    assert.match(output, reason);
    assert.doesNotMatch(output, /\n\s+at /, '不甩一屏堆栈');
  }
});

test('矩阵同步一次都没成功时返回非零，定时任务才知道要报警；只坏一部分不算', async (t) => {
  let broken = () => true;
  const wisburg = await startFakeMcp({
    answer: ({ method, params }) => {
      if (method !== 'tools/call') return undefined;
      return { result: { isError: broken(params.name), content: [{ type: 'text', text: broken(params.name) ? '内部错误' : '[7] 高盛：黄金\n\n--- Page Info ---\nNo more pages' }] } };
    },
  });
  cleanup(t).stop(() => wisburg.close());
  const sync = async () => {
    const dir = temp(t);
    const proc = run(t, 'matrix/cli.js', ['--sources=feed,daily'], { STATE_DIR: dir, MATRIX_DB_PATH: path.join(dir, 'matrix.sqlite'), WISBURG_LIVE_ENABLED: 'true', WISBURG_TOKEN: 'test-token', WISBURG_MCP_URL: wisburg.url });
    return proc.exit;
  };
  assert.equal(await sync(), 1);
  broken = (tool) => tool === 'list-feed';
  assert.equal(await sync(), 0);
});

const posixOnly = { skip: process.platform === 'win32' && 'Windows 上发不出这个信号' };
const live = (dir, wisburg) => ({
  STATE_DIR: dir, MATRIX_DB_PATH: path.join(dir, 'matrix.sqlite'),
  WISBURG_LIVE_ENABLED: 'true', WISBURG_MATRIX_AUTO_SYNC: 'true', WISBURG_TOKEN: 'test-token', WISBURG_MCP_URL: wisburg.url,
});
function lastStatus(dir) {
  const matrix = new ResearchMatrix(path.join(dir, 'matrix.sqlite'));
  try {
    return matrix.stats().lastRun.status;
  } finally {
    matrix.close();
  }
}

test('同步时中断：按一次 Ctrl-C 等手上的请求做完，再按一次、关掉终端、服务退出都会记下是被中断的', posixOnly, async (t) => {
  /** 上游一直不答，进程停在第一次请求上。 */
  const hanging = async (script, args = [], env = {}) => {
    const wisburg = await startFakeMcp({ answer: ({ method }) => (method === 'tools/call' ? 'hang' : undefined) });
    cleanup(t).stop(() => wisburg.close());
    const dir = temp(t);
    const proc = run(t, script, args, { ...live(dir, wisburg), ...env });
    await until(() => wisburg.count('tools/call') > 0, 10_000);
    return { ...proc, dir };
  };
  const [pressed, closed, server] = await Promise.all([
    hanging('matrix/cli.js', ['--sources=feed']),
    hanging('matrix/cli.js', ['--sources=feed']),
    hanging('index.js', [], { PORT: String(await freePort()), JIN10_MCP_URL: (await startUpstream(t)).url }),
  ]);
  server.child.kill('SIGTERM');

  closed.child.kill('SIGHUP');
  assert.equal(await closed.exit, 129);

  pressed.child.kill('SIGINT');
  await pressed.says(/再按一次立即退出/);
  pressed.child.kill('SIGINT'); // 有的 npm 会把一次 Ctrl-C 转成两次发过来
  assert.equal(await Promise.race([pressed.exit, new Promise((resolve) => setTimeout(resolve, 700, '还在等'))]), '还在等');
  pressed.child.kill('SIGINT');
  assert.equal(await pressed.exit, 130);

  assert.equal(await server.exit, 0);
  assert.deepEqual([closed, pressed, server].map(({ dir }) => lastStatus(dir)), ['interrupted', 'interrupted', 'interrupted']);
});

test('服务退出时，自动同步翻完手上这一页就停，不用等到被强制结束', posixOnly, async (t) => {
  let page = 0;
  const wisburg = await startFakeMcp({
    answer: async ({ method, params }) => {
      if (method !== 'tools/call') return undefined;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const text = params.name === 'list-feed' ? `Found 1 items:\n\n[${++page}] 快评\n  date: 2026-12-01T09:00:00+08:00\n\n--- Page Info ---\nNext cursor: ${page + 1}` : 'Found 0 items:';
      return { result: { content: [{ type: 'text', text }] } };
    },
  });
  cleanup(t).stop(() => wisburg.close());
  const dir = temp(t);
  const server = run(t, 'index.js', [], { ...live(dir, wisburg), PORT: String(await freePort()), JIN10_MCP_URL: (await startUpstream(t)).url });
  await until(() => page >= 5, 10_000);
  server.child.kill('SIGTERM');
  assert.equal(await server.exit, 0);
  assert.match(server.output, /同步已安全停止/);
  assert.equal(lastStatus(dir), 'partial');
});
