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

  const summary = '这是列表里本来就公开的摘要，足够长，可以直接当结论使用。';
  assert.equal(extractConclusion(summary, '正文很短。'), summary);
  const section = '收益率曲线陡峭化，市场预期年内降息两次。'.repeat(8);
  assert.equal(extractConclusion('', `## 背景\n${section.repeat(10)}\n\n## 核心结论\n${section}\n\n## 风险\n无`), section);
});

test('结论截短之后，观点仍按完整的结论判断', () => {
  const { conclusion, tags } = analyzeResearch('某公司点评', '', '### 结论\n季度收入与预期大体一致，费用率平稳。综合考虑，我们给予买入评级。');
  assert.doesNotMatch(conclusion, /买入/);
  assert.ok(tags.some((t) => t.dimension === 'stance' && t.value === '偏多'));
});

test('正文里有上万个空行、空格或没闭合的括号时，抽取不会卡住整个服务', () => {
  for (const junk of ['\n', ' ', ' \n', '\t\n', 'a<b ', '<b ', '<!--', '[a ', '![a](', '#\n', '- ', '结论 ']) {
    const started = performance.now();
    analyzeResearch('标题', '', `开头\n${junk.repeat(30_000)}结尾`);
    const spent = performance.now() - started;
    assert.ok(spent < 800, `${JSON.stringify(junk)} 用了 ${spent.toFixed(0)} 毫秒`);
  }
  // 没写完的标签后面跟着一大片空白
  for (const open of ['<p style=', '<a href="x"', '<b', '<img src=', '</u', '<!-- ']) {
    for (const blank of ['\n', ' ', '\t']) {
      const started = performance.now();
      cleanResearchText(`${open}${blank.repeat(60_000)}`);
      const spent = performance.now() - started;
      assert.ok(spent < 800, `${open}后面跟着${JSON.stringify(blank)}，用了 ${spent.toFixed(0)} 毫秒`);
    }
  }
  // 打标签的词后面跟着一大片空白或数字，判断也不能越来越慢
  for (const word of ['美元', '人民币', '美', '美国', '国内', '央行', '日经', '未来']) {
    for (const junk of [' ', '1', '一', '年']) {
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
