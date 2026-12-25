import { cleanup, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Research, ResearchModal } from '../src/components/Research';
import { stubApi } from './support';

/** 打开一篇正文是 content 的研报，取出标题和时间之后的部分。 */
const body = async (content: string): Promise<string> => {
  stubApi(() => ({ id: '7', title: '周报', time: '', content, fields: {} }));
  render(<ResearchModal target={{ kind: 'report', id: '7' }} onClose={() => undefined} />);
  await screen.findByRole('heading', { name: '周报' });
  const html = document.querySelector('.article')!.innerHTML.replace(/^[^]*?<div class="meta">.*?<\/div>/, '');
  cleanup();
  return html;
};

const link = (href: string, text = href) => `<a href="${href}" target="_blank" rel="noreferrer noopener">${text}</a>`;

describe('研报正文：数字一个都不能改', () => {
  const STARTS = [
    '-0.3% 环比',
    '−0.3% 环比',
    '+0.2% 同比',
    '2.5% 是预期',
    '12.5 万桶',
    '2026.12 之后再看',
    '3.0 版模型',
    '-5bp 到 -10bp',
    '1.5-2.0 倍',
    '&gt;3.5% 就减仓',
    '&gt; 3.5% 就减仓',
    '&gt;=2 次降息',
    '*口径不含黄金',
    '#1 供应商',
    '1、美国',
    '1.美国',
    '(2) 日本',
    '50% 的概率',
    '10**6 桶和 10**7 桶',
    '5*3*2 种情形',
    '3%~5% 区间',
    'net_income_yoy 口径',
  ];

  it.each(STARTS)('以“%s”开头的一行，单独一段、夹在列表里、跟在标题后面都原样显示', async (line) => {
    const raw = line.replaceAll('&gt;', '>');
    expect(await body(raw)).toBe(`<p>${line}</p>`);
    expect(await body(`前一行\n${raw}\n后一行`)).toBe(`<p>前一行\n${line}\n后一行</p>`);
    expect(await body(`## 风险\n${raw}`)).toBe(`<h3>风险</h3><p>${line}</p>`);
    expect(await body(`- 甲\n${raw}\n- 乙`)).toBe(`<ul><li>甲</li></ul><p>${line}</p><ul><li>乙</li></ul>`);
    expect(await body(`1. 甲\n   ${raw}\n2. ${raw}`)).toBe(
      `<ol><li value="1">甲\n${line}</li><li value="2">${line}</li></ol>`,
    );
    expect(await body(`| 指标 | 数 |\n|---|---|\n| 甲 | ${raw} |`)).toContain(`<td>${line}</td>`);
  });
});

describe('研报正文的写法', () => {
  it.each([
    ['标题下一行直接跟正文', '## 风险\n通胀反复', '<h3>风险</h3><p>通胀反复</p>'],
    ['标题下一行直接跟列表', '### 一、美国\n- 就业放缓\n- 通胀回落', '<h4>一、美国</h4><ul><li>就业放缓</li><li>通胀回落</li></ul>'],
    ['井号后面没空格，或者前后都有', '##风险\n# 总论 #\n## 用 C#', '<h3>风险</h3><h2>总论</h2><h3>用 C#</h3>'],
    ['只剩井号、星号和横线的行不显示', '甲\n##\n---\n* * *\n乙', '<p>甲</p><p>乙</p>'],
    ['段落里换行就是换行', '评级：买入\n目标价：120 美元\n\n下一段', '<p>评级：买入\n目标价：120 美元</p><p>下一段</p>'],
    ['段落后面直接跟列表，三种圆点都认', '会议安排：\n- 甲\n* 乙\n•丙', '<p>会议安排：</p><ul><li>甲</li><li>乙</li><li>丙</li></ul>'],
    ['列表中间空一行还是同一个列表', '- 甲\n\n- 乙', '<ul><li>甲</li><li>乙</li></ul>'],
    [
      '编号照原文，中间夹着没缩进的圆点也接得上',
      '1. 甲\n- 子\n2) 乙\n\n12. 丙',
      '<ol><li value="1">甲</li></ol><ul><li>子</li></ul><ol><li value="2">乙</li><li value="12">丙</li></ol>',
    ],
    [
      '缩进的列表归在上一条下面',
      '- 甲\n  - 子一\n  - 子二\n\t1. 孙\n- 乙',
      '<ul><li>甲<ul><li>子一</li><li>子二<ol><li value="1">孙</li></ol></li></ul></li><li>乙</li></ul>',
    ],
    ['引用', '> **要点**\n>第二行\n> - 甲\n正文', '<blockquote><p><strong>要点</strong>\n第二行</p><ul><li>甲</li></ul></blockquote><p>正文</p>'],
    [
      '表格，单元格里的“-”和转义的竖线照留',
      '说明\n| 指标 | 前值 |\n|:---|---:|\n| CPI \\| 核心 | **3.1%** |\n| - | - |\n完',
      '<p>说明</p><div class="article-table"><table><thead><tr><th>指标</th><th>前值</th></tr></thead><tbody>' +
        '<tr><td>CPI | 核心</td><td><strong>3.1%</strong></td></tr><tr><td>-</td><td>-</td></tr></tbody></table></div><p>完</p>',
    ],
    ['两头没有竖线的表格', '指标 | 前值\n--- | ---\nCPI | 3.1%', '<div class="article-table"><table><thead><tr><th>指标</th><th>前值</th></tr></thead><tbody><tr><td>CPI</td><td>3.1%</td></tr></tbody></table></div>'],
    ['只有数据行、没有横线', '| CPI | 3.1% |', '<div class="article-table"><table><tbody><tr><td>CPI</td><td>3.1%</td></tr></tbody></table></div>'],
    ['正文里的竖线不是表格', '买入 | 目标价 120', '<p>买入 | 目标价 120</p>'],
    ['加粗、斜体、代码', '**核心观点**：`CPI` *初步判断*，__不变__', '<p><strong>核心观点</strong>：<code>CPI</code> <em>初步判断</em>，<strong>不变</strong></p>'],
    ['加粗的里面有数字、换行和前后空格', '同比增长**5.2%**。** 上调\n评级 **', '<p>同比增长<strong>5.2%</strong>。<strong> 上调\n评级 </strong></p>'],
    ['没有收尾的星号不显示', '**核心观点：降息', '<p>核心观点：降息</p>'],
    ['转义的符号照字面显示', '\\- 不是列表 \\*\\*不加粗\\*\\*\n1\\. 也不是', '<p>- 不是列表 **不加粗**\n1. 也不是</p>'],
    ['尖括号里的比较不是标签', '收益率<3.5%，减仓；若>4.5%，加仓', '<p>收益率&lt;3.5%，减仓；若&gt;4.5%，加仓</p>'],
    ['br 换行，别的标签当文字，不当成网页代码', '甲<br/>乙<img src=x onerror=alert(1)>', '<p>甲\n乙&lt;img src=x onerror=alert(1)&gt;</p>'],
  ])('%s', async (_name, content, html) => {
    expect(await body(content)).toBe(html);
  });

  it.each([
    ['带文字的', '见[原文](https://a.example.com/x "标题")。', `见${link('https://a.example.com/x', '原文')}。`],
    ['文字里带加粗，网址里带括号', '[**黄金**](https://a.example.com/wiki/Gold_(metal))', link('https://a.example.com/wiki/Gold_(metal)', '黄金')],
    ['图片给成链接', '![收益率曲线](https://a.example.com/1.png)![](https://a.example.com/2.png)', `${link('https://a.example.com/1.png', '收益率曲线')}${link('https://a.example.com/2.png', '图片')}`],
    ['尖括号里的', '见<https://a.example.com/x?a=1>。', `见${link('https://a.example.com/x?a=1')}。`],
    ['裸的，紧跟着中文和标点', '见https://a.example.com/x，另见(http://b.example.com/y).', `见${link('https://a.example.com/x')}，另见(${link('http://b.example.com/y')}).`],
    ['裸的，网址自己带括号、后面紧跟加粗', 'https://a.example.com/Gold_(metal)**重点**', `${link('https://a.example.com/Gold_(metal)')}<strong>重点</strong>`],
    ['不安全的只留文字', '[点我](javascript:alert(1))和[这里](/etc/passwd)、[那里](data:text/html,x)', '点我和这里、那里'],
  ])('链接：%s', async (_name, content, html) => {
    expect(await body(content)).toBe(`<p>${html}</p>`);
  });

  // 正则写得不好时，这种内容会让页面卡上几分钟
  it('几万个没收尾的符号，照样很快打开', async () => {
    for (const odd of ['*', '**a ', '1**1', '***a**', '_a', '__a ', '`', '[', '[a](', '> ', '- ', ' ', '|', 'https://a.example.com/)']) {
      await body(`甲${odd.repeat(20_000)}乙`);
      await body(`${odd.repeat(20_000)}乙`);
    }
  }, 20_000);
});

describe('列表卡片的摘要', () => {
  const summaryOf = async (summary: string) => {
    stubApi(() => ({ items: [{ id: '1', title: '周报', time: '', summary }], next_cursor: null, has_more: false }));
    render(<Research onOpen={() => undefined} />);
    await screen.findByRole('heading', { name: '周报' });
    return document.querySelector('.res-card p')!.textContent;
  };

  it.each([
    ['标记去掉，数字照留', '**核心观点**：降息路径不变\n## 风险\n-0.3% 环比', '核心观点：降息路径不变\n\n风险\n\n-0.3% 环比'],
    ['半截被截断的加粗', '**核心观点：降息', '核心观点：降息'],
    ['圆点和编号留着，不然几条会连成一句', '- 甲\n- 乙\n\n1. 丙\n  - 丁', '• 甲\n• 乙\n\n1. 丙\n• 丁'],
    ['引用、表格和链接只留文字', '> 见[原文](https://a.example.com)\n\n| CPI | 3.1% |\n|---|---|\n| PPI | -0.4% |', '见原文\n\nCPI 3.1%\nPPI -0.4%'],
  ])('%s', async (_name, summary, text) => {
    expect(await summaryOf(summary)).toBe(text);
  });
});
