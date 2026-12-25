import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { QuotaLedger } from '../dist/core/quota.js';
import { McpRateLimitError, McpToolError, McpTransportError } from '../dist/mcp/client.js';
import {
  LocalBudgetError, WISBURG_TOOLS, WisburgService, isAccountLimit, isCursorLimit, parseDetail, parseImages, parseList,
} from '../dist/mcp/wisburg.js';

const LIST = `Found 2 institutional reports:

[97090] 高盛：黄金目标价上调
  date: 2026-07-23T12:34:56+08:00
  央行购金仍是主线。
  [1] 数据来源：世界黄金协会
  [2] 另见上月报告

[97089] 原油：库存回落
  date: 2026-07-23T11:00:00+08:00

--- Page Info ---
Next cursor: 2`;

test('列表：摘要里的脚注不会变成凭空多出来的研报', () => {
  const page = parseList(LIST);
  assert.deepEqual(page.items.map((i) => i.id), ['97090', '97089']);
  assert.equal(page.items[0].summary, '央行购金仍是主线。\n[1] 数据来源：世界黄金协会\n[2] 另见上月报告');
  assert.equal(page.items[1].summary, undefined);
  assert.deepEqual([page.next_cursor, page.has_more, page.total], ['2', true, 2]);
});

test('列表：没有 date 行也能认；换行符是 \\r\\n 也能认', () => {
  assert.deepEqual(parseList('Found 1:\n\n[5] 只有标题').items, [{ id: '5', title: '只有标题', time: '' }]);
  assert.equal(parseList(LIST.replace(/\n/g, '\r\n')).items[0].time, '2026-07-23T12:34:56+08:00');
  assert.deepEqual(parseList('Found 0 reports:').items, []);
});

test('翻到底：游标写成 null、none 或干脆不写，都不再继续翻', () => {
  for (const end of ['Next cursor: null', 'Next cursor: None', 'Next cursor: -', 'No more pages']) {
    const page = parseList(`[1] 甲\n  date: 2026-07-23\n\n--- Page Info ---\n${end}`);
    assert.deepEqual([page.next_cursor, page.has_more], [null, false], end);
  }
});

test('摘要里提到 Next cursor 不影响翻页', () => {
  const page = parseList('[1] 甲\n  date: 2026-07-23\n  文中写着 Next cursor: 999\n\n--- Page Info ---\nNext cursor: 3');
  assert.equal(page.next_cursor, '3');
});

test('图表：标题、日期、图片、描述各归各位', () => {
  const page = parseImages('title: 美债收益率曲线\n  date: 2026-07-23T10:00:00+08:00\n  image: https://img.example/a.png\n  10年期减2年期\n\ntitle: 无图\n  date: 2026-07-22\n\n--- Page Info ---\nNext cursor: 2');
  assert.deepEqual(page.items[0], {
    id: 'https://img.example/a.png', title: '美债收益率曲线', time: '2026-07-23T10:00:00+08:00', category: 'image',
    image: 'https://img.example/a.png', summary: '10年期减2年期',
  });
  assert.equal(page.items[1].id, 'img-1');
});

test('详情：正文里的 “- Date:” 之类的列表项不会覆盖发布时间，也不会混进字段', () => {
  const detail = parseDetail(
    '# 联储观察\n\n- ID: 97090\n- Date: 2026-07-23T12:34:56+08:00\n\n## Summary\n会议安排：\n- Date: 下周二\n- Secret Source: 内部渠道\n\n## 风险\n通胀反复',
    '1',
  );
  assert.equal(detail.time, '2026-07-23T12:34:56+08:00');
  assert.deepEqual(detail.fields, { id: '97090', date: '2026-07-23T12:34:56+08:00' });
  assert.equal(detail.content, '会议安排：\n- Date: 下周二\n- Secret Source: 内部渠道\n\n## 风险\n通胀反复');
});

test('详情：没有小节标题、没有编号时也有正文和编号', () => {
  assert.deepEqual(parseDetail('# 短讯\n\n一句话正文', '42'), { id: '42', title: '短讯', time: '', content: '一句话正文', fields: {} });
  assert.equal(parseDetail('只有正文', '42').content, '只有正文');
});

test('分清三种“限制”：账户限流、翻页到底、本地额度不足', () => {
  for (const err of [new Error('429 Too Many Requests'), new McpRateLimitError('x', '调用次数已达上限'), new McpTransportError('http', 'x', { status: 429 }), new Error('请求过于频繁，请稍后再试')]) {
    assert.equal(isAccountLimit(err), true, err.message);
  }
  for (const err of [new Error('分页游标超出限制'), new Error('API error [1004]'), new LocalBudgetError('x', '本地额度保护'), new Error('研报 14290 不存在'), new McpTransportError('timeout', 'x')]) {
    assert.equal(isAccountLimit(err), false, err.message);
  }
  assert.equal(isCursorLimit(new Error('cursor out of range')), true);
});

function service(reply, limit = 100) {
  const ledger = new QuotaLedger(limit, 0, 24);
  const asked = [];
  const client = {
    async callToolRaw(tool, args, options) {
      asked.push({ tool, args });
      return reply({ tool, args, options });
    },
  };
  return { wisburg: new WisburgService(client, ledger), ledger, asked };
}
const say = (text, isError = false) => ({ isError, content: [{ type: 'text', text }] });

test('上游限流后，整个账户的入口一起停；翻页超限只是普通错误', async () => {
  const limited = service(() => say('今日调用次数已达上限', true));
  await assert.rejects(limited.wisburg.listFeed(), McpRateLimitError);
  assert.ok(WISBURG_TOOLS.every((tool) => !limited.ledger.canSpend(tool)));
  await assert.rejects(limited.wisburg.getReport('1', 'ib'), LocalBudgetError);
  assert.equal(limited.asked.length, 1, '停了之后不再碰上游');

  const deep = service(() => say('分页游标超出限制', true));
  await assert.rejects(deep.wisburg.listFeed({ after: '9999' }), (err) => err instanceof McpToolError && !(err instanceof McpRateLimitError));
  assert.ok(deep.ledger.canSpend('list-feed'));
});

test('重发的调用补记额度；空响应按失败算', async () => {
  const { wisburg, ledger } = service(({ options }) => { options.onResend(); return say('[1] 甲\n  date: 2026-07-23'); });
  await wisburg.listArticles();
  assert.equal(ledger.used('list-articles'), 2);
  await assert.rejects(service(() => ({ content: [] })).wisburg.listFeed(), McpToolError);
});
