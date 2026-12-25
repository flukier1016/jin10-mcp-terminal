import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { QuotaLedger, beijingDayKey, msUntilBeijingMidnight } from '../dist/core/quota.js';
import { beijing } from '../test-support/sim.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const LIMITS = [30_000, 300_000];

const at = (t, now) => t.mock.timers.enable({ apis: ['Date'], now });
const spend = (ledger, tool, n, onDemand) => { for (let i = 0; i < n; i++) ledger.record(tool, onDemand); };
const tempFile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state', 'quota.json');
};

test('日界线按北京时间算，和服务器所在时区无关', () => {
  assert.equal(beijingDayKey(Date.UTC(2026, 11, 25, 15, 59, 59)), '2026-12-25');
  assert.equal(beijingDayKey(Date.UTC(2026, 11, 25, 16, 0, 0)), '2026-12-26');
  assert.equal(msUntilBeijingMidnight(Date.UTC(2026, 11, 25, 15, 59, 0)), MIN);
  assert.equal(msUntilBeijingMidnight(Date.UTC(2026, 11, 25, 16, 0, 0)), 24 * HOUR);
});

test('安全垫不能花；花到底就停，过零点自动恢复', (t) => {
  at(t, beijing(12));
  const ledger = new QuotaLedger(100, 0.1, 24);
  spend(ledger, 'get_quote', 89);
  assert.equal(ledger.canSpend('get_quote'), true);
  assert.equal(ledger.spendable('get_quote'), 1);
  ledger.record('get_quote');
  assert.equal(ledger.canSpend('get_quote'), false);
  assert.equal(ledger.remaining('get_quote'), 10);
  assert.equal(ledger.canSpend('get_kline'), true, '每个工具各算各的');

  t.mock.timers.tick(12 * HOUR);
  assert.equal(ledger.used('get_quote'), 0);
  assert.equal(ledger.canSpend('get_quote'), true);
});

test('间隔：按计划花时全天不变；超支就放慢，省下来就加快；始终在上下限之内', (t) => {
  at(t, beijing(0));
  const ledger = new QuotaLedger(1500, 0.1, 24);
  const pace = () => ledger.suggestIntervalMs('get_quote', ...LIMITS);
  assert.equal(pace(), 64_000);

  t.mock.timers.tick(12 * HOUR);
  assert.equal(pace(), 32_000, '半天没用，剩下半天可以快一倍');
  spend(ledger, 'get_quote', 675);
  assert.equal(pace(), 64_000, '正好花掉一半，回到计划速度');
  spend(ledger, 'get_quote', 337);
  assert.ok(pace() > 120_000, '花超了就放慢');
  spend(ledger, 'get_quote', 338);
  assert.equal(pace(), 300_000, '花光了用最长间隔');

  t.mock.timers.tick(12 * HOUR - 1_000);
  assert.equal(ledger.suggestIntervalMs('list_news', ...LIMITS), 30_000, '临近零点也不能快过下限');
});

test('SUSTAIN_HOURS 小于 24 起步更快但不会提前花光；大于 24 只用掉相应比例', (t) => {
  at(t, beijing(0));
  const run = (sustain) => {
    t.mock.timers.setTime(beijing(0));
    const ledger = new QuotaLedger(1500, 0.1, sustain);
    const first = ledger.suggestIntervalMs('get_quote', 1_000, 3_600_000);
    let last = first;
    while (Date.now() < beijing(23, 30)) {
      assert.ok(ledger.canSpend('get_quote'), `SUSTAIN_HOURS=${sustain} 在 ${new Date().toISOString()} 就断供了`);
      ledger.record('get_quote');
      last = ledger.suggestIntervalMs('get_quote', 1_000, 3_600_000);
      t.mock.timers.tick(last);
    }
    return { first, last, used: ledger.used('get_quote') };
  };
  const half = run(12);
  assert.equal(half.first, 32_000);
  assert.ok(half.last > half.first);
  assert.ok(half.used > 1_300);

  const double = run(48);
  assert.equal(double.first, 128_000);
  assert.ok(double.used >= 640 && double.used <= 675, `48 小时档位一天应用掉约一半，实际 ${double.used}`);
});

test('上游说用完了：停一小时再探，不等到明天；界面按已用完显示', (t) => {
  at(t, beijing(10));
  const ledger = new QuotaLedger(1500, 0.1, 24);
  spend(ledger, 'get_quote', 400); // 同一个 token 还在别处用，本地只数到 400
  ledger.markExhausted('get_quote');
  assert.equal(ledger.canSpend('get_quote'), false);
  assert.equal(ledger.suggestIntervalMs('get_quote', ...LIMITS), 300_000);
  const [shown] = ledger.snapshot([{ tool: 'get_quote', intervalMs: 0 }]).tools;
  assert.deepEqual([shown.used, shown.remaining, shown.spendable], [1500, 0, 0]);

  t.mock.timers.tick(HOUR - 1);
  assert.equal(ledger.canSpend('get_quote'), false);
  t.mock.timers.tick(1);
  assert.equal(ledger.canSpend('get_quote'), true);
  assert.equal(ledger.used('get_quote'), 400);
});

test('刚过零点就被拒，多半是两边时钟差几秒：两分钟后就再试，不能丢掉一整天', (t) => {
  at(t, beijing(0));
  t.mock.timers.tick(3_000);
  const ledger = new QuotaLedger(1500, 0.1, 24);
  ledger.markExhausted('get_quote');
  t.mock.timers.tick(2 * MIN);
  assert.equal(ledger.canSpend('get_quote'), true);
});

test('手动查询有单独的份额，用完不影响常规轮询', (t) => {
  at(t, beijing(9));
  const ledger = new QuotaLedger(100, 0.1, 24, undefined, 0.3);
  spend(ledger, 'get_kline', 27, true);
  assert.equal(ledger.canSpend('get_kline', true), false);
  assert.equal(ledger.canSpend('get_kline'), true);
  assert.equal(ledger.canSpend('get_quote', true), true);
  assert.equal(ledger.used('get_kline'), 27, '手动查询也计入总用量');
});

test('重启后接着当天的计数，包括手动份额和封停时间', (t) => {
  at(t, beijing(9));
  const file = tempFile(t);
  const first = new QuotaLedger(100, 0.1, 24, file, 0.3);
  spend(first, 'get_kline', 27, true);
  first.markExhausted('get_quote');
  assert.deepEqual(first.persistenceStatus, { enabled: true, ok: true, error: null });
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, '不留临时文件');

  t.mock.timers.tick(30 * MIN);
  const second = new QuotaLedger(100, 0.1, 24, file, 0.3);
  assert.equal(second.used('get_kline'), 27);
  assert.equal(second.canSpend('get_kline', true), false);
  assert.equal(second.canSpend('get_quote'), false);
  t.mock.timers.tick(30 * MIN);
  assert.equal(second.canSpend('get_quote'), true);

  t.mock.timers.tick(24 * HOUR);
  assert.equal(new QuotaLedger(100, 0.1, 24, file, 0.3).used('get_kline'), 0, '隔天的旧账作废');
});

test('能读旧版本写下的状态文件', (t) => {
  at(t, beijing(9));
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, day: '2026-12-25', counts: { get_quote: 12, get_kline: 30 }, blocked: ['get_kline'] }));
  const ledger = new QuotaLedger(100, 0.1, 24, file);
  assert.equal(ledger.used('get_quote'), 12);
  assert.equal(ledger.canSpend('get_kline'), false);
  t.mock.timers.tick(HOUR);
  assert.equal(ledger.canSpend('get_kline'), true);
});

test('状态文件损坏不影响启动，下次写入时重建', (t) => {
  at(t, beijing(9));
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const junk of ['{"version":1,"day":', 'null', '[]', '{"version":1,"day":"2026-12-25","counts":{"get_quote":-5,"get_kline":"x"},"blocked":7}']) {
    fs.writeFileSync(file, junk);
    const ledger = new QuotaLedger(100, 0.1, 24, file);
    assert.equal(ledger.used('get_quote'), 0, junk);
    ledger.record('get_quote');
    assert.equal(ledger.persistenceStatus.ok, true, junk);
    assert.equal(new QuotaLedger(100, 0.1, 24, file).used('get_quote'), 1, junk);
  }
});

test('写不进磁盘时照常计数，并把问题报出来', (t) => {
  at(t, beijing(9));
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.dirname(file), '这里本该是个目录');
  const ledger = new QuotaLedger(100, 0.1, 24, file);
  ledger.record('get_quote');
  assert.equal(ledger.used('get_quote'), 1);
  assert.equal(ledger.persistenceStatus.ok, false);
  assert.match(ledger.persistenceStatus.error, /写入失败/);
});
