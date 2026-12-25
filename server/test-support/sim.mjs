import { mock } from 'node:test';

import { Scheduler } from '../dist/core/scheduler.js';
import { QuotaLedger } from '../dist/core/quota.js';
import { StreamBus } from '../dist/core/bus.js';
import { Jin10Service } from '../dist/mcp/jin10.js';
import { UNIVERSE } from '../dist/core/universe.js';
import { McpTransportError } from '../dist/mcp/client.js';

/** 北京时间 2026-12-25 的某个钟点。 */
export const beijing = (hour, minute = 0) => Date.UTC(2026, 11, 24, 16 + hour, minute);

export const offline = () => new McpTransportError('unreachable', 'connect ECONNREFUSED 10.0.0.7:443');

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 真实的调度器、账本和推送总线，配上假的上游和模拟时钟，几百毫秒跑完一整天。
 *
 * `reply(tool, args)` 可以抛错或返回自定义数据；返回 undefined 时给一份正常数据。
 */
export async function simulate({ start = beijing(0), reply = () => undefined, limit = 1500, reserve = 0.1, sustainHours = 24, demandRatio = 0.3, latency = 0, stateFile } = {}) {
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const calls = [];
  const logs = [];
  const client = {
    async callTool(tool, args = {}) {
      calls.push({ tool, code: args.code, args, at: Date.now() });
      if (latency) await new Promise((resolve) => setTimeout(resolve, latency));
      return (await reply(tool, args)) ?? sample(tool, args);
    },
    async readResource() {
      calls.push({ tool: 'codes', at: Date.now() });
      return (await reply('codes', {})) ?? UNIVERSE.map(({ code, label }) => ({ code, name: label }));
    },
  };
  const ledger = new QuotaLedger(limit, reserve, sustainHours, stateFile, demandRatio);
  const bus = new StreamBus();
  const service = new Jin10Service(client, ledger);
  const scheduler = new Scheduler(service, ledger, bus, (msg) => logs.push(msg));
  scheduler.start();
  await flush();

  return {
    scheduler, ledger, bus, service, calls, logs,
    /** 从开始到现在过去的毫秒数。 */
    elapsed: () => Date.now() - start,
    async advance(ms, step = 1_000) {
      for (let left = ms; left > 0; left -= step) {
        mock.timers.tick(Math.min(step, left));
        await flush();
      }
    },
    flush,
    /** 把系统时钟往回拨。定时器走的是另一套单调时钟，不受影响。 */
    turnBack(ms) {
      const now = Date.now;
      Date.now = () => now() - ms;
    },
    count: (tool, since = 0) => calls.filter((c) => c.tool === tool && c.at >= since).length,
    /** 模拟一个浏览器连上来，events 里是它收到的全部事件。admit 是这个访客的限速，抛错就是被拦下。 */
    connect(codes = ['XAUUSD'], focus = null, visitor = '', admit = undefined) {
      const events = [];
      const res = {
        writableLength: 0,
        destroyed: false,
        write(frame) { events.push(JSON.parse(frame.slice(frame.indexOf('data: ') + 6))); return true; },
        end() {},
        destroy() { this.destroyed = true; },
      };
      const id = bus.add(res, codes, focus, visitor);
      const open = (list, chart) => {
        if (chart) scheduler.openChart(chart, admit);
        void scheduler.openQuotes(visitor, list, admit);
      };
      open(codes, focus);
      return {
        id, res, events,
        of: (type) => events.filter((e) => e.type === type),
        /** 不断线改订阅。 */
        watch(list, chart = null) { bus.update(id, list, chart); open(list, chart); },
        close: () => bus.remove(id),
      };
    },
    stop() {
      scheduler.stop();
      mock.timers.reset();
    },
  };
}

function sample(tool, args) {
  const now = new Date().toISOString();
  switch (tool) {
    case 'get_quote':
      return { code: args.code, name: args.code, time: now, open: '100.00', close: '101.00', high: '102.00', low: '99.00', volume: 1, ups_price: '1.00', ups_percent: '1.00' };
    case 'get_kline':
      return { code: args.code, name: args.code, klines: recentBars(args.count ?? 1) };
    case 'list_calendar':
      return [];
    default:
      return { items: [], next_cursor: null, has_more: false };
  }
}

/** 真实接口一次给最近 100 根、从新到旧、逐分钟连续；只给一根会被当成中间停过盘。 */
const recentBars = (count) => {
  const latest = Math.floor(Date.now() / 60_000) * 60;
  return Array.from({ length: count }, (_, i) => bar(latest - i * 60));
};

export const bar = (time, close = '101.00', extra = {}) => ({ time, open: '101.00', high: '101.50', low: '100.50', close, volume: 5, ...extra });
