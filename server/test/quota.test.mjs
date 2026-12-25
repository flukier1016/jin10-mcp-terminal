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
const FASTEST = 30_000;

const at = (t, now) => t.mock.timers.enable({ apis: ['Date'], now });
const spend = (ledger, tool, n) => { for (let i = 0; i < n; i++) ledger.record(tool); };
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
  const pace = () => ledger.suggestIntervalMs('get_quote', FASTEST);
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
  assert.equal(ledger.suggestIntervalMs('list_news', FASTEST), 30_000, '临近零点也不能快过下限');
});

test('SUSTAIN_HOURS 小于 24 起步更快但不会提前花光；大于 24 只用掉相应比例', (t) => {
  at(t, beijing(0));
  const run = (sustain) => {
    t.mock.timers.setTime(beijing(0));
    const ledger = new QuotaLedger(1500, 0.1, sustain);
    const first = ledger.suggestIntervalMs('get_quote', 1_000);
    let last = first;
    while (Date.now() < beijing(23, 30)) {
      assert.ok(ledger.canSpend('get_quote'), `SUSTAIN_HOURS=${sustain} 在 ${new Date().toISOString()} 就断供了`);
      ledger.record('get_quote');
      last = ledger.suggestIntervalMs('get_quote', 1_000);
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

/** 从现在一直花到零点，返回一共花了多少、几点花光的（没花光就是 null）。 */
const drain = (t, ledger, used = 0) => {
  const end = Date.now() + msUntilBeijingMidnight();
  while (Date.now() < end) {
    if (used >= ledger.budget || !ledger.canSpend('get_quote')) return { used, ranOut: new Date(Date.now() + 8 * HOUR).toISOString().slice(11, 16) };
    ledger.record('get_quote');
    used++;
    t.mock.timers.tick(ledger.suggestIntervalMs('get_quote', FASTEST));
  }
  return { used, ranOut: null };
};

test('丢了账本，按这一档原本的花法预记：SUSTAIN_HOURS 调小时上午就花得多，不能按匀速少记', (t) => {
  at(t, beijing(0));
  for (const [sustain, hour] of [[24, 14], [12, 10], [6, 8], [6, 20]]) {
    t.mock.timers.setTime(beijing(0));
    const before = new QuotaLedger(1500, 0.1, sustain);
    while (Date.now() < beijing(hour)) {
      before.record('get_quote');
      t.mock.timers.tick(before.suggestIntervalMs('get_quote', FASTEST));
    }
    const after = new QuotaLedger(1500, 0.1, sustain, tempFile(t));
    assert.equal(drain(t, after, before.used('get_quote')).ranOut, null, `SUSTAIN_HOURS=${sustain}，${hour} 点丢账本`);
  }
});

test('SUSTAIN_HOURS 调小时，没人手动查过的话，手动查询白天一直可用', (t) => {
  at(t, beijing(0));
  for (const sustain of [1, 6, 12, 24]) {
    t.mock.timers.setTime(beijing(0));
    const ledger = new QuotaLedger(1500, 0.1, sustain, undefined, 0.3);
    while (Date.now() < beijing(20)) {
      ledger.record('get_kline');
      t.mock.timers.tick(ledger.suggestIntervalMs('get_kline', FASTEST));
      assert.ok(ledger.canSpend('get_kline', true), `SUSTAIN_HOURS=${sustain}，${new Date(Date.now() + 8 * HOUR).toISOString().slice(11, 16)} 被拒`);
    }
  }
});

test('每天只有几十次额度时，开机铺满一屏之后省着用到零点，不在中午断供', (t) => {
  at(t, beijing(0));
  const ledger = new QuotaLedger(50, 0.1, 24);
  spend(ledger, 'get_quote', 33);
  const { used, ranOut } = drain(t, ledger, 33);
  assert.equal(ranOut, null);
  assert.ok(used >= 43, `一天只用了 ${used} 次`);
});

test('上游说用完了：先停五分钟再探，之后越隔越久，最长一小时；探通之前界面一直按已用完显示', (t) => {
  at(t, beijing(10));
  const ledger = new QuotaLedger(1500, 0.1, 24);
  const shown = () => {
    const [{ used, remaining, spendable }] = ledger.snapshot([{ tool: 'get_quote', intervalMs: 0 }]).tools;
    return [used, remaining, spendable];
  };
  spend(ledger, 'get_quote', 400); // 同一个 token 还在别处用，本地只数到 400
  ledger.markExhausted('get_quote');
  assert.equal(ledger.canSpend('get_quote'), false);
  assert.equal(ledger.suggestIntervalMs('get_quote', FASTEST), 300_000);
  assert.deepEqual(shown(), [1500, 0, 0]);
  ledger.markAvailable('get_quote'); // 封停前就发出去的请求这时才答，不算恢复
  assert.equal(ledger.canSpend('get_quote'), false);

  const restsFor = (minutes) => {
    t.mock.timers.tick(minutes * MIN - 1);
    assert.equal(ledger.canSpend('get_quote'), false);
    t.mock.timers.tick(1);
    assert.equal(ledger.canSpend('get_quote'), true, `这次该停 ${minutes} 分钟`);
    assert.deepEqual(shown(), [1500, 0, 0]);
  };
  for (const minutes of [5, 10, 20, 40, 60]) {
    restsFor(minutes);
    ledger.markExhausted('get_quote');
  }
  restsFor(60);
  assert.equal(ledger.used('get_quote'), 400);
  ledger.markAvailable('get_quote');
  assert.deepEqual(shown(), [400, 1100, 950]);

  for (let i = 0; i < 4; i++) ledger.markExhausted('get_quote'); // 四路同时在调，一起被拒
  restsFor(5); // 只算一次；中间通过过，从头算起

  ledger.markExhausted('get_quote'); // 第二次，要停十分钟
  t.mock.timers.setTime(beijing(34));
  ledger.markExhausted('get_quote');
  restsFor(5); // 到了第二天也从头算
});

test('间隔随用量平滑变长：不会用到某一次就从几分钟一下子变成几小时', (t) => {
  at(t, beijing(0));
  for (const sustain of [0.5, 1, 6, 12, 24, 48, 168]) {
    for (const hour of [0, 9, 14, 20, 23]) {
      t.mock.timers.setTime(beijing(hour));
      const ledger = new QuotaLedger(1500, 0.1, sustain);
      const paces = [];
      for (let used = 0; used < ledger.budget; used++) {
        paces.push(ledger.suggestIntervalMs('get_quote', FASTEST));
        ledger.record('get_quote');
      }
      const jump = paces.slice(1).findIndex((pace, i) => pace < paces[i] || pace > Math.max(6 * MIN, paces[i] * 2));
      assert.equal(jump, -1, `SUSTAIN_HOURS=${sustain}，${hour} 点，用到第 ${jump + 1} 次：${paces[jump]} 变成 ${paces[jump + 1]}`);
    }
  }
});

test('有人集中手动查询一小时：不管哪个档位，轮询都还能跑到零点，不会停上几小时', (t) => {
  at(t, beijing(0));
  for (const sustain of [1, 2, 3, 4, 6, 12, 24]) {
    for (const hour of [9, 14, 20]) {
      t.mock.timers.setTime(beijing(0));
      const ledger = new QuotaLedger(1500, 0.1, sustain, undefined, 0.3);
      let slowest = 0;
      while (Date.now() < beijing(23, 45)) {
        assert.ok(ledger.canSpend('get_kline'), `SUSTAIN_HOURS=${sustain}，${hour} 点查的，${new Date(Date.now() + 8 * HOUR).toISOString().slice(11, 16)} 断供`);
        ledger.record('get_kline');
        const busy = Date.now() >= beijing(hour) && Date.now() < beijing(hour + 1);
        while (busy && ledger.canSpend('get_kline', true)) ledger.record('get_kline');
        const pace = ledger.suggestIntervalMs('get_kline', FASTEST);
        slowest = Math.max(slowest, pace);
        t.mock.timers.tick(pace);
      }
      assert.ok(slowest <= 8 * MIN, `SUSTAIN_HOURS=${sustain}，${hour} 点查的，之后最慢 ${(slowest / MIN).toFixed(0)} 分钟一次`);
    }
  }
});

test('刚过零点就被拒，多半是两边时钟差几秒：两分钟后就再试，不能丢掉一整天', (t) => {
  at(t, beijing(0));
  t.mock.timers.tick(3_000);
  const ledger = new QuotaLedger(1500, 0.1, 24);
  ledger.markExhausted('get_quote');
  t.mock.timers.tick(2 * MIN);
  assert.equal(ledger.canSpend('get_quote'), true);
});

test('手动查询只能动用剩余额度的一部分：越晚剩得越少，能查的也越少', (t) => {
  at(t, beijing(0));
  const ledger = new QuotaLedger(100, 0.1, 24, undefined, 0.3);
  const burst = () => {
    let n = 0;
    for (; ledger.canSpend('get_kline', true); n++) ledger.record('get_kline');
    return n;
  };
  assert.equal(burst(), 27, '零点时是全天 90 次的三成');
  assert.equal(ledger.canSpend('get_kline'), true, '常规轮询不受影响');
  assert.equal(ledger.canSpend('get_quote', true), true, '各工具分开算');

  t.mock.timers.tick(24 * HOUR);
  t.mock.timers.tick(16 * HOUR);
  spend(ledger, 'get_kline', 60); // 正常节奏走到 16 点
  assert.equal(burst(), 9, '还剩 30 次，只能动其中三成');
});

test('没发出去的调用可以退回，但不会退成负数', () => {
  const ledger = new QuotaLedger(100, 0.1, 24);
  ledger.record('get_quote');
  ledger.refund('get_quote');
  ledger.refund('get_quote');
  assert.equal(ledger.used('get_quote'), 0);
});

test('找不到账本：按已经过去的时间预记，只影响节奏，不改显示的已用数；重启后仍然记得', (t) => {
  at(t, beijing(12));
  const file = tempFile(t);
  const first = new QuotaLedger(1500, 0.1, 24, file);
  assert.equal(first.suggestIntervalMs('get_quote', FASTEST), 64_000, '不知道上午用了多少，就不能加速');
  assert.equal(first.used('get_quote'), 0);
  first.record('get_quote');
  assert.ok(new QuotaLedger(1500, 0.1, 24, file).suggestIntervalMs('get_quote', FASTEST) >= 64_000);
  const saved = fs.readFileSync(file);
  t.mock.timers.tick(12 * HOUR);
  assert.equal(first.suggestIntervalMs('get_quote', FASTEST), 64_000, '新的一天重新算');

  fs.writeFileSync(file, saved);
  t.mock.timers.tick(6 * HOUR);
  assert.ok(new QuotaLedger(1500, 0.1, 24, file).suggestIntervalMs('get_quote', FASTEST) < 50_000, '昨天的预记不带到今天');
});

for (const [name, limit, sustain] of [['SUSTAIN_HOURS=1', 1500, 1], ['SUSTAIN_HOURS=3', 1500, 3], ['每天只有 200 次', 200, 24]]) {
  test(`余额少的时候放慢，不会提前断供：${name}`, (t) => {
    at(t, beijing(0));
    const ledger = new QuotaLedger(limit, 0.1, sustain);
    for (let left = 24 * HOUR - MIN; left > 0; ) {
      assert.ok(ledger.canSpend('get_quote'), `离零点还有 ${(left / HOUR).toFixed(1)} 小时就用光了`);
      ledger.record('get_quote');
      const wait = Math.min(left, ledger.suggestIntervalMs('get_quote', FASTEST));
      t.mock.timers.tick(wait);
      left -= wait;
    }
  });
}

test('重启后接着当天的计数和封停时间', (t) => {
  at(t, beijing(9));
  const file = tempFile(t);
  const first = new QuotaLedger(100, 0.1, 24, file, 0.3);
  spend(first, 'get_kline', 27);
  first.markExhausted('get_quote');
  assert.deepEqual(first.persistenceStatus, { enabled: true, ok: true, error: null });
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, '不留临时文件');

  t.mock.timers.tick(3 * MIN);
  const second = new QuotaLedger(100, 0.1, 24, file, 0.3);
  assert.equal(second.used('get_kline'), 27);
  assert.equal(second.suggestIntervalMs('get_kline', FASTEST), first.suggestIntervalMs('get_kline', FASTEST), '用了多少是知道的，节奏不变');
  assert.equal(second.canSpend('get_quote'), false);
  t.mock.timers.tick(2 * MIN);
  assert.equal(second.canSpend('get_quote'), true);

  t.mock.timers.tick(24 * HOUR);
  assert.equal(new QuotaLedger(100, 0.1, 24, file, 0.3).used('get_kline'), 0, '隔天的旧账作废');
});

test('系统时钟跳到明天又跳回来：接着今天的账记，不会当成一次没用过再加速跑', (t) => {
  at(t, beijing(18));
  const file = tempFile(t);
  const ledger = new QuotaLedger(1500, 0.1, 24, file);
  spend(ledger, 'get_quote', 200);
  ledger.markExhausted('get_news');
  t.mock.timers.setTime(beijing(42));
  assert.equal(ledger.used('get_quote'), 0, '到了明天是新的一天');
  ledger.record('get_quote');
  t.mock.timers.setTime(beijing(18, 1));
  assert.equal(ledger.used('get_quote'), 200);
  assert.equal(ledger.isBlocked('get_news'), true);
  assert.equal(new QuotaLedger(1500, 0.1, 24, file).used('get_quote'), 200, '写进文件的也是今天的');
});

test('账本写着将来的日子，或者没有次数：等于不知道用了多少，按已经过去的时间预记', (t) => {
  at(t, beijing(18));
  const pace = (file) => new QuotaLedger(1500, 0.1, 24, file).suggestIntervalMs('get_quote', FASTEST);
  assert.equal(pace(tempFile(t)), 64_000);
  for (const odd of [{ day: '2099-01-01', counts: { get_quote: 1300 } }, { day: '2026-12-25', counts: null }]) {
    const file = tempFile(t);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ version: 1, blocked: [], ...odd }));
    assert.equal(pace(file), 64_000, JSON.stringify(odd));
  }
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
    if (!junk.endsWith('}')) assert.ok(ledger.suggestIntervalMs('get_quote', FASTEST) >= 900_000, '读不出来就当今天已经用掉一部分，不加速');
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

test('两个进程记同一本账：次数加在一起，封停和退回也互相看得见，谁都不盖掉谁', (t) => {
  at(t, beijing(10));
  const file = tempFile(t);
  const open = () => new QuotaLedger(1500, 0.1, 24, file);
  const cli = open();
  spend(cli, 'list-feed', 3);
  const server = open();
  assert.equal(server.used('list-feed'), 3);
  spend(cli, 'list-feed', 800);
  cli.markExhausted('get-report-detail');
  server.record('list-feed');
  assert.equal(server.used('list-feed'), 804);
  assert.equal(server.isBlocked('get-report-detail'), true);
  cli.refund('list-feed');
  assert.equal(cli.used('list-feed'), 803);
  assert.equal(open().used('list-feed'), 803);

  t.mock.timers.tick(HOUR);
  server.markAvailable('get-report-detail');
  assert.equal(open().snapshot([{ tool: 'get-report-detail', intervalMs: 0 }]).tools[0].remaining, 1500, '探通之后马上重启也记得');
  cli.record('list-feed'); // 命令行还留着旧的封停，写回去也不能让服务端重新显示用完
  server.record('list-feed');
  assert.equal(server.snapshot([{ tool: 'get-report-detail', intervalMs: 0 }]).tools[0].remaining, 1500);

  t.mock.timers.setTime(beijing(24, 1));
  server.record('list-feed');
  cli.record('list-feed');
  assert.equal(open().used('list-feed'), 2, '零点之后各记各的第一笔，也要加得起来');
});
