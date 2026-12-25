import assert from 'node:assert/strict';
import test from 'node:test';

import { TOPICS, TOPIC_BY_KEY, buildCompanyFacets, extractCompanies, mentions, topicHits } from '../dist/core/topics.js';
import { analyzeResearch, extractConclusion } from '../dist/matrix/extract.js';

const hits = (key, text) => topicHits(TOPIC_BY_KEY.get(key), text);
const tags = (dimension, ...args) => analyzeResearch(...args).tags.filter((t) => t.dimension === dimension).map((t) => t.value);

test('英文关键词按整词认，不会从别的单词里拆出来', () => {
  assert.equal(mentions('Thailand said again', 'AI'), false);
  assert.equal(mentions('Hawaii retail', 'AI'), false);
  assert.equal(mentions('生成式AI需求', 'AI'), true);
  assert.equal(mentions('AI-driven capex', 'AI'), true);
  assert.equal(mentions('美国cpi超预期', 'CPI'), true);
  assert.equal(hits('ai', 'Taiwan exports rose in May'), 0);
});

test('央行：欧洲、日本等央行的内容不再算到中国央行头上', () => {
  for (const foreign of ['欧洲央行维持利率不变', '日本央行会议纪要', '多国央行购金', '英国央行意外降息']) {
    assert.equal(hits('pboc', foreign), 0, foreign);
  }
  for (const domestic of ['央行下调存款准备金率', '中国央行开展逆回购', '中国人民银行公告', '本月LPR报价持平', '今日，央行公告']) {
    assert.equal(hits('pboc', domestic), 1, domestic);
  }
});

test('欧元区宏观不算欧元汇率，美元计价不算美元主题', () => {
  assert.equal(hits('eur', '欧元区通胀回落'), 0);
  assert.equal(hits('eur', '欧元兑美元升破1.17'), 1);
  assert.equal(hits('usd', '目标价上调至108美元'), 0);
  assert.equal(hits('usd', '美元走弱利好新兴市场'), 1);
});

test('每个主题都能被自己的名字命中，发给上游的搜索词不为空', () => {
  for (const topic of TOPICS) {
    assert.ok(topic.keywords[0].trim(), topic.key);
    assert.ok(topicHits(topic, `${topic.keywords[0]}走强`) > 0, topic.label);
  }
});

test('公司名：基点、普通英文单词不会被当成公司', () => {
  for (const title of ['欧央行料再降25BP', '利差收窄 10 BP', '收益率上行5个BP', 'Artificial Intelligence outlook', 'Base Metals weekly', 'Optical networks 需求', 'Armed conflict 升级']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  assert.deepEqual(extractCompanies('BP减产计划'), ['BP']);
  assert.deepEqual(extractCompanies('Alphabet云加速但资本开支承压'), ['谷歌']);
});

test('公司名：同一家的长短写法、中英文写法只算一家', () => {
  assert.deepEqual(extractCompanies('阿里巴巴云业务提速'), ['阿里巴巴']);
  assert.deepEqual(extractCompanies('阿里上调资本开支'), ['阿里巴巴']);
  assert.deepEqual(extractCompanies('西屋制动（Wabtec）2026年第二季度业绩电话会'), ['西屋制动']);
  assert.deepEqual(extractCompanies('NVIDIA 与英伟达供应链'), ['英伟达']);
  assert.deepEqual(extractCompanies('Stifel Financial 2026年第二季度业绩电话会'), ['Stifel']);
  assert.deepEqual(new Set(extractCompanies('英伟达与AMD：谁的份额更稳')), new Set(['英伟达', 'AMD']));
});

test('冒号前面是主题、地区、行业时不算公司；真公司照常认出来', () => {
  for (const title of ['黄金：涨势未尽', '美联储：九月见', '中国：出口韧性', '原油市场：供需再平衡', '全球宏观：波动回归', '美国经济：软着陆', '美国2026年第二季度GDP前瞻']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  assert.deepEqual(extractCompanies('富国银行：不良贷款下降'), ['富国银行']);
  assert.deepEqual(extractCompanies('America Movil：2026年第二季度业绩电话会'), ['America Movil']);
});

test('公司分面：长短名合并、同号不同类不互相覆盖、同一篇不重复计数、按篇数排序', () => {
  const facets = buildCompanyFacets([
    { id: '1', title: 'Teck：上调评级', time: '', category: 'company' },
    { id: '1', title: 'Teck Resources 2026年第二季度业绩电话会', time: '', category: 'ec' },
    { id: '2', title: 'Metaplanet：增持比特币', time: '', category: 'company' },
    { id: '3', title: 'Meta加码AI', time: '', category: 'company' },
    { id: '3', title: 'Meta加码AI', time: '', category: 'company' },
  ]);
  const byName = Object.fromEntries(facets.map((f) => [f.name, f.count]));
  assert.equal(byName['Teck Resources'], 2);
  assert.equal(byName.Metaplanet, 1, 'Meta 不能并进 Metaplanet');
  assert.equal(byName.Meta, 1, '同一篇出现两次只算一篇');
  assert.equal(facets[0].name, 'Teck Resources');
});

test('矩阵标签：英文研报不再一律打上 AI 标签，观点和期限照常识别', () => {
  assert.ok(!tags('topic', 'Thailand: tourism said to recover', '', 'Air travel again gains').includes('AI 算力'));
  assert.ok(tags('topic', '生成式 AI 拉动算力投资').includes('AI 算力'));
  assert.ok(!tags('topic', '欧洲央行：按兵不动').includes('中国央行'));
  assert.ok(tags('topic', '欧洲央行：按兵不动').includes('欧洲央行'));
  assert.deepEqual(tags('stance', '下调评级，需求疲弱'), ['偏空']);
  assert.deepEqual(tags('stance', '上调目标价但下调盈利预测'), ['分歧']);
  assert.deepEqual(tags('horizon', '未来3个月偏强'), ['短期']);
});

test('结论只取原文：优先结论小节，其次摘要，去掉图片和链接标记', () => {
  const body = '## 背景\n很长的背景介绍文字很长的背景介绍文字\n\n## 核心结论\n**维持增持**，见[附录](https://x.example)。产能利用率改善，利润率有望修复。\n\n## 风险\n无';
  const conclusion = extractConclusion('', body);
  assert.equal(conclusion, '维持增持，见附录。产能利用率改善，利润率有望修复。');
  assert.equal(extractConclusion('这是一段足够长的摘要文字，用来当结论使用。', '正文没有小节'), '这是一段足够长的摘要文字，用来当结论使用。');
  assert.ok(extractConclusion('', `## 结论\n${'很长的一句话。'.repeat(400)}`).length <= 1_201);
  assert.equal(extractConclusion('', ''), '');
});
