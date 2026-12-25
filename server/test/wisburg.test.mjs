import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { toPublicError } from '../dist/core/errors.js';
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
  for (const text of [LIST, LIST.replace(/^  (?=\[)/gm, '')]) { // 脚注有没有缩进都一样
    const page = parseList(text);
    assert.deepEqual(page.items.map((i) => i.id), ['97090', '97089']);
    assert.equal(page.items[0].summary, '央行购金仍是主线。\n[1] 数据来源：世界黄金协会\n[2] 另见上月报告');
    assert.equal(page.items[1].summary, undefined);
    assert.deepEqual([page.next_cursor, page.has_more, page.total], ['2', true, 2]);
  }
  // 引用别的研报时编号一样长，靠“有日期的已经凑够总数”认出来
  const cited = parseList(LIST.replace('[2] 另见上月报告', '\n[96001] 高盛：上月的黄金报告'));
  assert.deepEqual(cited.items.map((i) => i.id), ['97090', '97089']);
});

test('列表：没有 date 行也能认；换行符是 \\r\\n 也能认', () => {
  assert.deepEqual(parseList('Found 1:\n\n[5] 只有标题').items, [{ id: '5', title: '只有标题', time: '' }]);
  assert.equal(parseList(LIST.replace(/\n/g, '\r\n')).items[0].time, '2026-07-23T12:34:56+08:00');
  assert.deepEqual(parseList('Found 0 reports:').items, []);
});

test('列表：个别条目没写日期也是一篇，不会并进上一篇的摘要；日期写成 null 当作没有', () => {
  const missing = LIST.replace('Found 2', 'Found 3').replace('[97089] 原油：库存回落\n  date: 2026-07-23T11:00:00+08:00', '[97089] 原油：库存回落\n  库存下降\n\n[97088] 铜：供应收紧\n  date: null');
  for (const text of [missing, missing.replace('Found 3', 'Found 300')]) {
    const page = parseList(text);
    assert.deepEqual(page.items.map((i) => [i.id, i.time]), [['97090', '2026-07-23T12:34:56+08:00'], ['97089', ''], ['97088', '']]);
    assert.equal(page.items[1].summary, '库存下降');
  }
  const shorter = parseList('Found 2:\n\n[10000] 甲\n  date: 2026-07-23\n\n[9999] 乙');
  assert.deepEqual(shorter.items.map((i) => i.id), ['10000', '9999'], '编号少一位，但总数对得上');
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
  assert.equal(page.items[1].id, '无图|2026-07-22');
  assert.deepEqual([page.has_more, page.next_cursor], [true, '2']);
  const next = parseImages('title: 另一页的无图\n  date: 2026-07-21');
  assert.notEqual(next.items[0].id, page.items[1].id, '每页都从头编号的话，后一页会盖掉前一页');
  assert.equal(next.has_more, false);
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
  for (const err of [new Error('429 Too Many Requests'), new McpRateLimitError('x', '调用次数已达上限'), new McpTransportError('http', 'x', { status: 429 }), new Error('请求过于频繁，请稍后再试'), new Error('API error [429]'), new Error('HTTP/1.1 429'), new Error('Rate limit exceeded')]) {
    assert.equal(isAccountLimit(err), true, err.message);
  }
  for (const err of [new Error('分页游标超出限制'), new Error('API error [1004]'), new LocalBudgetError('x', '本地额度保护'), new Error('研报 14290 不存在'), new Error('report 429 not found'), new Error('Corporate Limited not found'), new McpTransportError('timeout', 'x')]) {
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

test('看不懂的列表按失败算，不当成翻到底；明说没有内容的才是空页', async () => {
  const broken = ['服务繁忙，请稍后\n\n--- Page Info ---\nNext cursor: null', 'Found 20 reports:\n\n(97090) 格式变了\n\n--- Page Info ---\nNext cursor: 3', '服务繁忙，请刷新页面', '<html><body>502</body></html>', 'Found 100 reports:\n\n(97090) 格式变了', '{"error":"internal"}'];
  const denied = ['您没有权限访问该接口', '暂无访问权限，请升级套餐', '服务暂时没有响应，请稍后重试', '当前账号没有开通研报服务', 'No permission to access this data', 'No response from data source', 'Internal error: no more connections'];
  for (const text of [...broken, ...denied]) {
    await assert.rejects(service(() => say(text)).wisburg.listReports('ib', { after: '5' }), (err) => err instanceof McpToolError && !(err instanceof McpRateLimitError), text);
    await assert.rejects(service(() => say(text)).wisburg.listImages(), McpToolError, text);
  }
  for (const text of ['Found 0 reports:', 'Found 0 reports for "黄金".\nTry another keyword', 'No reports found.', 'No more data', '没有更多内容', '没有更多了。', '暂无数据', '未找到相关研报', '没有找到符合条件的报告', '--- Page Info ---\nNext cursor: null']) {
    assert.deepEqual((await service(() => say(text)).wisburg.listReports('ib')).items, [], text);
  }
});

test('详情只收真正的那一篇：提示语、别的编号都不能存成正文', async () => {
  const reply = (text) => service(() => say(text)).wisburg.getReport('97090', 'ib');
  assert.equal((await reply('# 联储观察\n\n- ID: 97090\n\n正文')).content, '正文');
  assert.equal((await reply('# 没写编号的\n\n正文')).id, '97090');
  await assert.rejects(reply('服务维护中'), McpToolError);
  await assert.rejects(reply('# 别的文章\n\n- ID: 97091\n\n正文'), /要的是 97090，返回的却是 97091/);
  await assert.rejects(reply('# 联储观察\n\n- ID: 97090\n\n## Content\n'), /还没有正文/);
  for (const notice of ['暂无权限，请升级会员', '您的会员等级不支持查看该内容', '登录后查看全文', 'Please upgrade your plan to view this report.']) {
    await assert.rejects(reply(`# 联储观察\n\n- ID: 97090\n\n## Content\n${notice}`), new RegExp(notice.slice(0, 8)), '存成正文的话，开通之后也不会再去取');
  }
  assert.equal((await reply('# 联储观察\n\n- ID: 97090\n\n会员国央行继续购金。')).content, '会员国央行继续购金。');
  assert.equal((await reply('# 联储观察\n\n- ID: 97090\n- URL: https://files.example/a.pdf\n')).url, 'https://files.example/a.pdf', '只有原文地址的也算完整');
});

test('看不懂的原文只进日志，不给访客看；上游写给人看的报错保留原话', async () => {
  const failure = (text, isError) => service(() => say(text, isError)).wisburg.listFeed().catch((err) => err);
  const odd = await failure('系统维护中，值班：某工 分机 8000，库 pg-main-02 主从切换');
  assert.match(odd.message, /pg-main-02/);
  assert.equal(toPublicError(odd).message, '数据源返回的内容看不懂，请稍后再试');
  assert.equal(toPublicError(await failure('关键词太短', true)).message, '关键词太短');
});

test('限流提示就算是一句普通文本，也按限流处理', async () => {
  const { wisburg, ledger, asked } = service(() => say('请求过于频繁，请稍后再试'));
  await assert.rejects(wisburg.getArticle('1'), McpRateLimitError);
  assert.equal(ledger.canSpend('list-feed'), false);
  assert.equal(asked.length, 1);
});

test('发给上游的参数：分类、编号、翻页游标、每页条数都对', async () => {
  const { wisburg, asked } = service(({ tool }) => say(tool.startsWith('get-') ? '# 标题\n\n正文' : LIST));
  await wisburg.listReports('ec', { first: 500, after: '7' });
  await wisburg.getReport('12', 'ec');
  await wisburg.getArticle('34');
  await wisburg.listImages({ after: '3' }).catch(() => undefined);
  assert.deepEqual(asked, [
    { tool: 'list-earning-calls', args: { first: 100, after: '7' } },
    { tool: 'get-report-detail', args: { id: 12, category: 'ec' } },
    { tool: 'get-article-detail', args: { id: 34 } },
    { tool: 'list-images', args: { after: '3' } },
  ]);
});

test('重发的调用补记额度；空响应按失败算', async () => {
  const { wisburg, ledger } = service(({ options }) => { options.onResend(); return say('[1] 甲\n  date: 2026-07-23'); });
  await wisburg.listArticles();
  assert.equal(ledger.used('list-articles'), 2);
  await assert.rejects(service(() => ({ content: [] })).wisburg.listFeed(), McpToolError);
});
