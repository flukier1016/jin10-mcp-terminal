import assert from 'node:assert/strict';
import test from 'node:test';

import { extractCompanies } from '../dist/core/topics.js';
import { analyzeResearch, cleanResearchText, extractConclusion } from '../dist/matrix/extract.js';

test('大于小于号中间的原文不会被当成标签删掉，真正的标签和注释照删', () => {
  for (const text of ['收益率<3.5%，减仓；若>4.5%，加仓', '若CPI<3%则降息，若CPI>5%则加息', '利率<Fed目标>预期', '若a<b且b>c则不变', 'if a <b and b> c', '苹果<AAPL>涨2%']) {
    assert.equal(cleanResearchText(text), text);
  }
  assert.equal(cleanResearchText('<p class="lead">上调</p><!-- 编辑：略 -->至<b>买入</b><br/>评级<img src=x onerror=alert(1)>'), '上调 至 买入 评级');
  // 不带值的属性、名字后面直接跟斜杠，也是真标签
  assert.equal(cleanResearchText('<table border=0><tr><td nowrap>维持</td></tr></table><script async src="x"></script><svg/onload=alert(1)>增持'), '维持 增持');
  assert.equal(extractConclusion('', `## 结论\n若10年期收益率<3.5%，我们减仓；若>4.5%，我们加仓并上调久期。\n\n## 背景\n${'背景介绍。'.repeat(20)}`), '若10年期收益率<3.5%，我们减仓；若>4.5%，我们加仓并上调久期。');
});

test('网址后面不空格接着写的中文不会跟着网址一起消失', () => {
  assert.equal(cleanResearchText('详见https://x.example/a?b=1，维持增持评级。'), '详见 ，维持增持评级。');
  assert.equal(cleanResearchText('见[附录](https://x.example/a_(b))和![图](https://x.example/c.png)下文'), '见附录和 下文');
});

test('短文没有小节标题时，公开的结论最多给一半，并且停在句末；长文和列表摘要不受影响', () => {
  const short = '公司上调全年指引，毛利率改善。我们维持买入评级，目标价上调。风险在于需求走弱和汇率波动，关注下季度订单。';
  assert.equal(extractConclusion('', short), '公司上调全年指引，毛利率改善。…');

  const bodies = [short, `${short}\n\n${short}`, `### 结论\n${short}`, `结论：\n\n${short}`, '维持买入评级，长期增长。', `${short}\n\n`.repeat(12)];
  for (const body of bodies) {
    const conclusion = extractConclusion('', body);
    assert.ok(conclusion && conclusion.length <= body.length / 2 + 1, `${conclusion.length}/${body.length}`);
  }

  assert.equal(extractConclusion('', '略'), '', '短到截完什么都不剩，就留空，不写一个孤零零的省略号');

  for (const shift of [0, 1]) assert.ok(extractConclusion('一'.repeat(shift) + '🚀'.repeat(900), '').isWellFormed(), '一句标点都没有时硬截，也不能把 emoji 切成两半');

  const summary = '这是列表里本来就公开的摘要，足够长，可以直接当结论使用。';
  assert.equal(extractConclusion(summary, '正文很短。'), summary);
  const section = '收益率曲线陡峭化，市场预期年内降息两次。'.repeat(8);
  assert.equal(extractConclusion('', `## 背景\n${section.repeat(10)}\n\n## 核心结论\n${section}\n\n## 风险\n无`), section);
});

test('结论那一节是空的，就去找别的，不拿紧跟着的“风险提示”充数', () => {
  const risk = '地缘冲突升级可能令油价大幅波动，需求疲弱、流动性收紧，增长下行。';
  const view = '产能利用率回升，库存去化接近尾声，下半年利润有望修复。';
  const pad = `\n\n## 附录\n${'数据表格说明。'.repeat(30)}`;
  for (const body of [
    `## 结论\n## 风险提示\n${risk}\n\n## 核心观点\n${view}${pad}`,
    `## 结论\n\n## 风险提示\n\n${risk}\n\n## 核心观点\n${view}${pad}`,
    `### 结论\n### 二、风险提示及免责声明\n${risk}\n\n### 核心观点\n${view}${pad}`,
    `结论：\n风险提示：\n${risk}\n\n核心观点：\n${view}\n\n附录：\n${pad}`,
    `结论\n\n风险因素：${risk}\n\n核心观点\n${view}\n\n附录：\n${pad}`,
    // 别的小节也没有，就从剩下的段落里挑
    `## 结论\n## 风险提示\n${risk}\n\n${view.repeat(3)}`,
    `结论：\n\n风险提示：\n\n${risk}\n\n${view.repeat(3)}`,
  ]) {
    const conclusion = extractConclusion('', body);
    assert.ok(conclusion.startsWith(view.slice(0, 10)), `${JSON.stringify(body)} → ${conclusion}`);
    assert.doesNotMatch(conclusion, /地缘冲突/);
  }
  assert.equal(extractConclusion('', `## 结论\n## 风险提示\n${risk}`), '', '只有风险提示，就是没有结论');

  // 下一级的小标题、以冒号结尾的一句话，仍然是结论的一部分；开头提到风险的正文也不是“风险提示”
  assert.equal(extractConclusion('', `## 结论\n### 利率\n${view}${pad}`), `利率\n${view}`);
  assert.equal(extractConclusion('', `## 结论\n\n### 利率\n${view}${pad}`), `利率\n${view}`);
  assert.equal(extractConclusion('', `结论：\n\n我们的判断如下：\n${view}\n\n附录：\n${'数据表格说明。'.repeat(30)}`), `我们的判断如下：\n${view}`);
  assert.equal(extractConclusion('', `## 摘要\n背景：近期波动加大。\n${view}${pad}`), `背景：近期波动加大。\n${view}`);
  assert.match(extractConclusion('', `风险因素正在消退，${view.repeat(3)}`), /^风险因素正在消退/);
});

test('太短的小节和摘要不当结论；没有小节时，小标题和“事实依据”不来占段落的位置', () => {
  const view = '产能利用率回升，库存去化接近尾声，下半年利润有望修复。';
  const pad = `\n\n## 附录\n${'数据表格说明。'.repeat(30)}`;
  const [short, enough] = ['维持增持评级，目标价不变。', '维持增持评级，目标价上调至十二元整。'];
  assert.deepEqual([short.length, enough.length], [13, 18]);
  assert.equal(extractConclusion('', `## 结论\n${short}\n\n## 核心观点\n${view}${pad}`), view);
  assert.equal(extractConclusion('', `## 结论\n${enough}\n\n## 核心观点\n${view}${pad}`), enough);
  assert.doesNotMatch(extractConclusion(short, `${view.repeat(3)}${pad}`), /维持增持/);
  assert.equal(extractConclusion(enough, `${view}\n\n${'数据表格说明。'.repeat(10)}`), enough);

  const plain = (i) => `第${i}部分只是交代背景，介绍样本的来源、口径和处理办法，没有任何判断。`;
  const best = '我们上调全年盈利预测 12%，需求强劲，毛利率改善 3 个百分点，订单增长 20%，维持买入评级，目标价上调 15%。';
  for (const body of [
    ['一、行情', plain(1), '二、数据', plain(2), '三、方法', plain(3), '四、观点', best],
    [plain(1), `事实依据\n${best.repeat(2)}`, best, plain(2), plain(3)],
  ]) assert.ok(extractConclusion('', body.join('\n\n')).startsWith(best.slice(0, 20)), body[0]);
  assert.doesNotMatch(extractConclusion('', [plain(1), `事实依据\n${best}`, plain(2), plain(3)].join('\n\n')), /上调全年/);
});

test('标签看正文前一万两千字，再往后的不看', () => {
  const topics = (count) => analyzeResearch('某公司点评', '', `${'产能利用率平稳。'.repeat(count)}黄金`).tags.filter((t) => t.dimension === 'topic').map((t) => t.value);
  assert.deepEqual(topics(1_490), ['黄金']);
  assert.deepEqual(topics(1_500), []);
});

test('脚本和样式里的代码、看不见的控制字符，都不留在文字里，也不影响标签', () => {
  assert.equal(cleanResearchText('<style>.a > b{color:red}</style>维持<script>var usd="美元"; if (a<b) track()</script>超配<SCRIPT type="x">\nmore()\n</SCRIPT >评级'), '维持 超配 评级');
  assert.equal(cleanResearchText('没闭合的<script>只去掉标签，正文还在'), '没闭合的 只去掉标签，正文还在');
  assert.equal(cleanResearchText('目标\u200b价\u0000上调\u202e，倒过来\u202c👨‍👩‍👧\r\n\r\n下一段'), '目标价上调，倒过来👨‍👩‍👧\n\n下一段');
  const topics = analyzeResearch('某公司点评', '', `<script>var topic="黄金"</script>见 https://x.example/AI/CPI.html ，产能利用率改善。`).tags.filter((t) => t.dimension === 'topic');
  assert.deepEqual(topics, []);
});

test('观点：带否定的不判反，原来的评级不算，英文评级也认得', () => {
  const stance = (title) => analyzeResearch(title).tags.find((t) => t.dimension === 'stance').value;
  for (const [expected, ...titles] of [
    ['偏空', '我们不看好黄金', '形势不容乐观', '不建议买入', '评级由买入下调至中性', '从看多转向看空', 'Downgrade to Underweight', 'Downgraded from Overweight to Neutral', 'SELL rating maintained', 'We are not bullish on gold'],
    ['偏多', '看空转看多', '评级由“增持”上调至“买入”', '前景并不悲观', '要不要买入黄金', '需求不断改善', '未来增长可期', '不改上行趋势', '看多转债', 'Upgrade to Overweight', '给予Buy评级', 'maintain our buy rating', 'Outperform：strong pipeline'],
    ['中性', '并未下调评级', '没有上调评级', '利率不会继续上行', '盈利难以改善', '尚未看到改善', '买入返售金融资产下降', 'Best Buy：业绩点评', 'Buy-side survey', 'Global sell-off deepens', 'Investors buy more bonds', 'Obesity and overweight drugs：market review'],
    ['分歧', '上调目标价但下调盈利预测', '目标价上调、盈利改善，但需求疲弱'],
    ['偏多', '目标价上调、盈利改善、出口强劲，只是需求疲弱'],
  ]) for (const title of titles) assert.equal(stance(title), expected, title);
});

test('期限：“长期借款”“长期国债”是品种，不是看多久', () => {
  const horizon = (title) => analyzeResearch(title).tags.find((t) => t.dimension === 'horizon').value;
  assert.equal(horizon('长期借款增加，短期承压'), '短期');
  assert.equal(horizon('超长期特别国债本周发行'), '短期');
  assert.equal(horizon('长期看好，短期波动'), '长期');
});

test('结论截短之后，观点仍按完整的结论判断', () => {
  const { conclusion, tags } = analyzeResearch('某公司点评', '', '### 结论\n季度收入与预期大体一致，费用率平稳。综合考虑，我们给予买入评级。');
  assert.doesNotMatch(conclusion, /买入/);
  assert.ok(tags.some((t) => t.dimension === 'stance' && t.value === '偏多'));
});

test('正文里有上万个空行、空格或没闭合的括号时，抽取不会卡住整个服务', () => {
  for (const junk of ['\n', ' ', ' \n', '\t\n', 'a<b ', '<b ', '<!--', '[a ', '![a](', '#\n', '- ', '结论 ', '<script>', '<style></style ', '风险提示\n', '不会', 'from ']) {
    const started = performance.now();
    analyzeResearch('标题', '', `开头\n${junk.repeat(30_000)}结尾`);
    const spent = performance.now() - started;
    assert.ok(spent < 800, `${JSON.stringify(junk)} 用了 ${spent.toFixed(0)} 毫秒`);
  }
  // 没写完的标签后面跟着一大片空白
  for (const open of ['<p style=', '<a href="x"', '<b', '<img src=', '</u', '<!-- ', '<script', '<style>', '<script></script']) {
    for (const blank of ['\n', ' ', '\t']) {
      const started = performance.now();
      cleanResearchText(`${open}${blank.repeat(60_000)}`);
      const spent = performance.now() - started;
      assert.ok(spent < 800, `${open}后面跟着${JSON.stringify(blank)}，用了 ${spent.toFixed(0)} 毫秒`);
    }
  }
  // 打标签的词后面跟着一大片空白或数字，判断也不能越来越慢
  for (const word of ['美元', '人民币', '美', '美国', '国内', '央行', '日经', '未来', '中美', '日本']) {
    for (const junk of [' ', '1', '一', '年', '美', '日']) {
      const started = performance.now();
      analyzeResearch('标题', `${word}${junk.repeat(40_000)}${word}`);
      const spent = performance.now() - started;
      assert.ok(spent < 800, `${word}后面跟着${JSON.stringify(junk)}，用了 ${spent.toFixed(0)} 毫秒`);
    }
  }
  const started = performance.now();
  extractCompanies('2026年第二季度业绩 '.repeat(20_000));
  assert.ok(performance.now() - started < 800, '标题再长，认公司也不能越来越慢');
});
