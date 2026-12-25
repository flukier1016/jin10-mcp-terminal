import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';

import { bjFileStamp, buildReport, renderHtml, renderMarkdown } from '../dist/core/report.js';
import { createReportRouter } from '../dist/routes/report.js';
import { listen } from '../test-support/http.mjs';
import { beijing } from '../test-support/sim.mjs';

const MIN = 60_000;
const NOW = beijing(14, 30);
const quote = (code, pct, extra = {}) => [code, { at: NOW, seededAt: NOW, quote: { code, name: code, time: new Date(NOW).toISOString(), open: '100', close: '101', high: '102', low: '99', volume: 1, ups_price: '1', ups_percent: pct, ...extra } }];
const event = (over) => ({ pub_time: '2026-12-25 21:30', star: 3, title: '美国GDP', previous: '1', consensus: '2', actual: null, revised: null, affect_txt: '', ...over });

function report(t, over = {}, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const scheduler = {
    quotes: new Map(over.quotes ?? [quote('XAUUSD', '1.00'), quote('USOIL', '-2.00')]),
    flashes: over.flashes ?? [], news: over.news ?? [], calendar: over.calendar ?? [],
    coverage: () => ({ scope: 'full', codes: 33, coreCodes: 9, charts: 0, coreCycleMs: 300_000, cycleMs: 600_000, quoteIntervalMs: 64_000, klineIntervalMs: 64_000, dailyCalls: 2_700 }),
  };
  const data = buildReport(scheduler, options);
  if (over.research) data.research = over.research;
  return { data, html: renderHtml(data), md: renderMarkdown(data) };
}

test('上游给出认不出的时间：显示占位，整份报告照样生成', (t) => {
  const { html, md } = report(t, {
    flashes: [{ content: '时间坏掉的快讯', time: '刚刚', url: '' }, { content: '正常快讯', time: '2026-12-25T14:20:00+08:00', url: '' }],
    news: [{ id: '1', title: '资讯', introduction: '', time: '', url: '' }],
    calendar: [event({ pub_time: '待定' }), event({})],
  });
  for (const out of [html, md]) {
    assert.match(out, /--:--/);
    assert.match(out, /14:20/);
    assert.match(out, /21:30/);
    assert.doesNotMatch(out, /Invalid Date|NaN|undefined|null/);
  }
});

test('资讯流的摘要太长就截短并加省略号，两种格式一样长，不切坏 emoji；短的一个字不动', (t) => {
  const item = (summary) => ({ id: '1', title: '研报', time: '2026-12-25T09:00:00+08:00', summary });
  const shown = (summary) => {
    const { md, html } = report(t, { research: { daily: [], feed: [item(summary)], missing: [] } });
    t.mock.timers.reset();
    const lines = md.split('\n');
    const [fromMd, fromHtml] = [lines[lines.findIndex((line) => line.includes('**研报**')) + 1].trim(), /<b>研报<\/b><p>(.*?)<\/p>/.exec(html)[1]];
    assert.equal(fromMd, fromHtml);
    return fromMd;
  };
  const long = '收益率曲线陡峭化，市场预期年内降息两次。'.repeat(30);
  const cut = shown(long);
  assert.ok(cut.endsWith('…') && long.startsWith(cut.slice(0, -1)));
  assert.ok(cut.length > 200 && cut.length <= 241, String(cut.length));
  for (const short of ['短的摘要原样写出来。', '满'.repeat(240)]) assert.equal(shown(short), short);
  // 不管切在哪个位置，国旗、带肤色的手势、全家福都是完整的一个
  for (const emoji of ['🚀', '🇨🇳', '👍🏽', '👨‍👩‍👧']) {
    for (let shift = 0; shift < emoji.length; shift++) {
      const rest = shown('一'.repeat(shift) + emoji.repeat(200)).slice(shift, -1);
      assert.equal(rest.split(emoji).join(''), '', `${emoji} 前面有 ${shift} 个字`);
    }
  }
});

test('一个报价都没有时写“—”，不写成 0% 或 0.00%', (t) => {
  const { html, md, data } = report(t, { quotes: [] });
  assert.equal(data.breadth.total, 0);
  assert.doesNotMatch(md, /多头占比 \*\*0%/);
  assert.match(md, /多头占比 \*\*—\*\*/);
  assert.doesNotMatch(html, /NaN|Infinity/);
});

test('组内没有涨跌幅时平均值是“—”；有的才参与平均', (t) => {
  const { data, md } = report(t, { quotes: [quote('XAUUSD', ''), quote('XAGUSD', 'N/A'), quote('USOIL', '-2.00'), quote('UKOIL', '')] });
  const metals = data.assets.find((g) => g.rows.some((r) => r.code === 'XAUUSD'));
  const energy = data.assets.find((g) => g.rows.some((r) => r.code === 'USOIL'));
  assert.equal(metals.avg, null);
  assert.equal(energy.avg, -2);
  assert.equal(data.assets[0], energy, '没有数据的组排在后面');
  assert.doesNotMatch(md, /NaN/);
});

test('组内按涨跌幅从高到低排，组与组按平均排；资讯默认列十条，要几条给几条', (t) => {
  const pcts = { XAGUSD: '-0.50', XAUUSD: '1.00', XPTUSD: '3.00', UKOIL: '4.00', USOIL: '5.00', EURUSD: '-1.00' };
  const news = Array.from({ length: 14 }, (_, i) => ({ id: String(i), title: `资讯${i}`, introduction: '', time: '2026-12-25 14:00', url: '' }));
  const over = { quotes: Object.entries(pcts).map(([code, pct]) => quote(code, pct)), news };
  const { data, html } = report(t, over);
  const order = data.assets.map((g) => g.rows.map((r) => r.code));
  assert.deepEqual(order, [['USOIL', 'UKOIL'], ['XPTUSD', 'XAUUSD', 'XAGUSD'], ['EURUSD']]);
  assert.deepEqual(data.assets.map((g) => [g.up, g.down]), [[2, 0], [2, 1], [0, 1]]);
  const bars = [...html.matchAll(/bar-up" style="width:([\d.]+)%"><\/span><span class="bar-down" style="width:([\d.]+)%/g)].map((m) => [m[1], m[2]].map((n) => Math.round(n)));
  assert.deepEqual(bars.slice(-3), [[100, 0], [67, 33], [0, 100]], '分布条左边是涨，右边是跌');
  assert.equal(data.news.length, 10);
  t.mock.timers.reset();
  assert.equal(report(t, over, { newsLimit: 12 }).data.news.length, 12);
});

test('前值修正过就写修正后的；每个品种写明是多久前的价', (t) => {
  const old = (code, minutes) => { const [key, snap] = quote(code, '1.00'); return [key, { ...snap, at: NOW - minutes * MIN }]; };
  const { md, html } = report(t, {
    quotes: [old('XAUUSD', 0.5), old('XAGUSD', 5), old('USOIL', 130)],
    calendar: [event({ title: '修正过', actual: '3', previous: '7.1', revised: '7.2' }), event({ title: '没修正', actual: '3', previous: '8.1' }), event({ title: '待公布', previous: '6.1', revised: '6.2' })],
  });
  assert.match(md, /修正过 \| 7\.2 \|/);
  assert.match(md, /没修正 \| 8\.1 \|/);
  assert.match(md, /待公布 \| 6\.2 \|/);
  for (const out of [md, html]) for (const age of ['30秒前', '5分钟前', '2小时前']) assert.ok(out.includes(age), age);
});

test('文件名里的时间是北京时间', () => {
  assert.equal(bjFileStamp(Date.UTC(2026, 11, 24, 16, 5)), '20261225-0005');
});

test('正文里的标签和特殊字符：网页里不会被执行，Markdown 表格不会错位', (t) => {
  const nasty = '<img src=x onerror=alert(1)>突发|竖线\n换行 <b>加粗</b>&nbsp;A&amp;B <script>alert(2)</script>';
  const { html, md } = report(t, {
    flashes: [{ content: nasty, time: '2026-12-25T14:20:00+08:00', url: '' }],
    news: [
      { id: '1', title: nasty, introduction: nasty, time: '2026-12-25T14:00:00+08:00', url: 'javascript:alert(3)' },
      { id: '2', title: '带[方括号](链接)', introduction: '', time: '2026-12-25T14:00:00+08:00', url: 'https://x.example/a_(b)?q="><script>' },
      { id: '3', title: '正常', introduction: '', time: '2026-12-25T14:00:00+08:00', url: 'https://x.example/a_(b)' },
    ],
    calendar: [event({ title: nasty, actual: '3', affect_txt: '<b>利多</b>' })],
  });
  assert.doesNotMatch(html, /<img|onerror=alert\(1\)>|<script|javascript:/i);
  assert.match(html, /突发\|竖线 换行 加粗 A&amp;B/);
  assert.doesNotMatch(md, /javascript:|<script|<img/i);
  const calendarRow = md.split('\n').find((l) => l.startsWith('|') && l.includes('突发'));
  assert.equal(calendarRow.replace(/\\\|/g, '').split('|').length, md.split('\n').find((l) => l.includes('时间') && l.startsWith('|')).split('|').length);
  assert.match(md, /\[正常\]\(https:\/\/x\.example\/a_%28b%29\)/);
});

test('Markdown 解码完才转义：藏在实体里的标签不会复活，正文自带的链接只放行 http 和 https', (t) => {
  const cases = [
    ['&lt;img src=x onerror=alert(1)&gt;一次编码', '&lt;img src=x onerror=alert(1)>一次编码'],
    ['&amp;lt;img src=x onerror=alert(1)&amp;gt;两次编码', '&amp;lt;img src=x onerror=alert(1)&amp;gt;两次编码'],
    ['详见[公告](javascript:alert(2))', '详见\\[公告\\](javascript:alert(2))'],
    ['详见&#91;公告](data:text/html,1)', '详见\\[公告\\](data:text/html,1)'],
    ['详见[公告](https://x.example/a?b=1)全文', '详见[公告](https://x.example/a?b=1)全文'],
    ['![图](https://evil.example/p.png)配图', '配图'],
    ['若收益率<3.5%，减仓；若>4.5%，加仓', '若收益率<3.5%，减仓；若>4.5%，加仓'],
    ['利率<Fed目标>预期', '利率&lt;Fed目标>预期'],
    ['&ldquo;引号&rdquo;&mdash;&#8226;&#x27;', '“引号”—•\''],
    ['第一点<br>第二点</li><li>第三点', '第一点 第二点 第三点'],
    ['*星号*、_下划线_、3%~5%和2%~4%', '\\*星号\\*、\\_下划线\\_、3%\\~5%和2%\\~4%'],
  ];
  const { html, md } = report(t, { flashes: cases.map(([content]) => ({ content, time: '2026-12-25T14:20:00+08:00', url: '' })) });
  const lines = md.split('\n').filter((line) => line.startsWith('- `14:20` ')).map((line) => line.slice(10));
  assert.deepEqual(lines, cases.map(([, expected]) => expected));
  assert.match(html, /<\/time>&lt;img src=x onerror=alert\(1\)&gt;一次编码<\/li>/);
  assert.match(html, /<\/time>利率&lt;Fed目标&gt;预期<\/li>/);
  assert.match(html, /<\/time>第一点 第二点 第三点<\/li>/);
  assert.match(html, /<\/time>详见<a href="https:\/\/x\.example\/a\?b=1">公告<\/a>全文<\/li>/, '网页里也能点，不露出方括号');
  assert.match(html, /<\/time>详见\[公告]\(javascript:alert\(2\)\)<\/li>/);
});

test('品种名和标题里的语法字符：两种格式都转义，表格不会多出一格', (t) => {
  const name = 'A|B\\|C <i>"黄金"</i>&lt;b&gt;';
  const { html, md } = report(t, {
    quotes: [quote('XAUUSD', '1.00', { name }), quote('USOIL', '-1.00', { name })],
    news: [{ id: '1', title: '1. [标题]*重点*<x-card onclick=alert(1)>', introduction: '# 不是标题', time: '2026-12-25T14:00:00+08:00', url: 'https://x.example/a' }],
  });
  const escaped = 'A\\|B\\\\\\|C "黄金"&lt;b>';
  assert.ok(md.includes(`| 涨 | ${escaped} | 101 | **+1.00%** |`) && md.includes(`| 跌 | ${escaped} | 101 | **-1.00%** |`), md);
  assert.ok(md.includes(`| ${escaped} | \`XAUUSD\` | 101 | 100 | 102 | 99 | 1 | +1.00% | 0秒前 |`));
  assert.ok(md.includes('- **[1\\. \\[标题\\]\\*重点\\*&lt;x-card onclick=alert(1)>](https://x.example/a)**　`14:00`\n  \\# 不是标题'));
  assert.doesNotMatch(html, /<i>|<x-card/);
  assert.match(html, /<td>A\|B\\\|C &lt;i&gt;&quot;黄金&quot;/);
});

test('今开、最高、最低、涨跌额还不知道时写“—”，和涨跌幅的口径一致', (t) => {
  const { html, md } = report(t, { quotes: [quote('XAUUSD', '', { name: '黄金', open: '', high: '', low: '', ups_price: '' })] });
  assert.ok(md.includes('| 黄金 | `XAUUSD` | 101 | — | — | — | — | — | 0秒前 |'));
  const row = /<tr>\s*<td>黄金<\/td>[\s\S]*?<\/tr>/.exec(html)[0];
  assert.deepEqual([...row.matchAll(/<td[^>]*>(?:<b>)?([^<]*)/g)].map((m) => m[1]), ['黄金', 'XAUUSD', '101', '—', '—', '—', '—', '—', '0秒前']);
});

test('涨跌幅四舍五入后是零就写“0.00%”，不带正负号、箭头和涨跌色', (t) => {
  const { data, html, md } = report(t, { quotes: [quote('XAUUSD', '0.01'), quote('XAGUSD', '-0.01'), quote('XPTUSD', '-0.01'), quote('USOIL', '0.00'), quote('UKOIL', '-0.00')] });
  assert.ok(data.assets.some((g) => g.avg < 0 && g.avg > -0.005), '要有一组的平均值舍入后才是零');
  for (const out of [html, md]) {
    assert.match(out, /0\.00%/);
    assert.doesNotMatch(out, /[+-]0\.00%/);
  }
  assert.doesNotMatch(md, /[▲▼] 0\.00%/);
  assert.doesNotMatch(html, /class="[^"]*\b(?:up|down)"><b>0\.00%/);
});

test('不是当天的快讯和资讯带上日期，当天的只写钟点', (t) => {
  const at = (time) => ({ content: `快讯 ${time}`, time, url: '' });
  const { html, md } = report(t, {
    flashes: [at('2026-12-25T00:01:00+08:00'), at('2026-12-24T23:50:00+08:00')],
    news: [{ id: '1', title: '资讯', introduction: '', time: '2026-12-22T14:00:00+08:00', url: '' }],
    research: { daily: [{ title: '日报', time: '2026-12-24T18:00:00+08:00' }], feed: [{ title: '研报', time: '2026-12-25T09:00:00+08:00', summary: '' }], missing: [] },
  });
  assert.deepEqual([...md.matchAll(/`((?:\d\d-\d\d )?\d\d:\d\d)`/g)].map((m) => m[1]), ['00:01', '12-24 23:50', '12-22 14:00', '12-24 18:00', '09:00']);
  assert.deepEqual([...html.matchAll(/<time>([^<]*)<\/time>/g)].map((m) => m[1]), ['00:01', '12-24 23:50', '12-22 14:00', '12-24 18:00', '09:00']);
});

test('领涨领跌和多头占比：平盘不进榜，没有涨跌幅的不计入分母', (t) => {
  const pcts = { XAUUSD: '0.50', XAGUSD: '3.10', USOIL: '-2.00', UKOIL: '1.20', EURUSD: '0.00', USDJPY: '-0.30', GBPUSD: '0.10', USDCNH: '', SPX: '2.40', DJI: '0.90', HSI: '-4.50' };
  const { data, md } = report(t, { quotes: Object.entries(pcts).map(([code, pct]) => quote(code, pct)) });
  const { bullPct, ...counts } = data.breadth;
  assert.deepEqual(counts, { up: 6, down: 3, flat: 1, total: 10 });
  assert.equal(Math.round(bullPct), 60);
  assert.deepEqual(data.movers.top.map((r) => r.code), ['XAGUSD', 'SPX', 'UKOIL', 'DJI', 'XAUUSD']);
  assert.deepEqual(data.movers.bottom.map((r) => r.code), ['HSI', 'USOIL', 'USDJPY']);
  assert.match(md, /6 涨 \/ 1 平 \/ 3 跌（共 10 个品种），多头占比 \*\*60%\*\*/);
});

test('/api/report：网页、Markdown、JSON 三种格式都能导出，类型和文件名对得上', async (t) => {
  const now = Date.now();
  const scheduler = {
    quotes: new Map([quote('XAUUSD', '1.00', { name: '现货黄金' })].map(([code, snap]) => [code, { ...snap, at: now }])),
    flashes: [{ content: '一条快讯', time: new Date(now).toISOString(), url: '' }], calendar: [],
    news: [{ id: '1', title: '一篇资讯', introduction: '', time: new Date(now).toISOString(), url: '' }],
    coverage: () => ({ scope: 'full', codes: 33, coreCodes: 9, charts: 0, coreCycleMs: 300_000, cycleMs: 600_000, quoteIntervalMs: 64_000, klineIntervalMs: 64_000, dailyCalls: 2_700 }),
  };
  const base = await listen(t, express().use('/api', createReportRouter(scheduler, null, () => {})));
  for (const [format, type, ext, body] of [
    ['html', 'text/html', 'html', /^<!doctype html>[\s\S]*现货黄金[\s\S]*一条快讯/],
    ['md', 'text/markdown', 'md', /^# 市场日报 · \d{4}-\d\d-\d\d\n[\s\S]*现货黄金[\s\S]*一条快讯/],
    ['json', 'application/json', 'json', /^\{"ok":true,"data":\{[\s\S]*现货黄金/],
  ]) {
    const res = await fetch(`${base}/api/report?format=${format}`);
    assert.equal(res.status, 200, format);
    assert.ok(res.headers.get('content-type').startsWith(type), format);
    assert.match(res.headers.get('content-disposition'), new RegExp(`^inline; filename="market-report-[\\d-]+\\.${ext}"`));
    const text = await res.text();
    assert.match(text, body);
    assert.match(text, /一篇资讯/);
    assert.doesNotMatch(await (await fetch(`${base}/api/report?format=${format}&news=0`)).text(), /一篇资讯/, '不要资讯就一条都不写');
  }
  const download = await fetch(`${base}/api/report?format=md&download=1`);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);

  const colors = async (query) => /--up:(#\w+);--down:(#\w+);/.exec(await (await fetch(`${base}/api/report${query}`)).text())?.slice(1);
  const [red, green] = await colors('');
  assert.deepEqual([red, green], ['#d81e3c', '#06865c'], '默认红涨绿跌');
  assert.deepEqual(await colors('?scheme=western'), [green, red], '页面切成绿涨红跌的，导出的也一样');
});

test('“影响较小”不标涨跌色；利多、利空各归各', (t) => {
  const { html } = report(t, { calendar: ['影响较小', '利空', '利多'].map((affect_txt) => event({ actual: '3', affect_txt })) });
  assert.match(html, /tag flat">影响较小/);
  assert.match(html, /tag down">利空/);
  assert.match(html, /tag up">利多/);
});

test('章节编号连续：中间缺了哪一节，后面的跟着往前补', (t) => {
  const research = { feed: [{ id: '1', title: '投研', time: '2026-12-25T10:00:00+08:00', category: 'feed' }], daily: [], missing: ['市场日报'] };
  const { html, md } = report(t, { research });
  for (const headings of [[...md.matchAll(/^## ([一二三四五六七八九])、/gm)], [...html.matchAll(/<h2>([一二三四五六七八九])、/g)]]) {
    const got = headings.map((m) => m[1]).join('');
    assert.equal(got, '一二三四五六七八九'.slice(0, got.length));
    assert.ok(got.length >= 3);
  }
  for (const out of [html, md]) assert.match(out, /市场日报这次没有取到/);
});

test('智堡一条都没有时整节省略，不留一个空标题', (t) => {
  const { html, md } = report(t, { research: { feed: [], daily: [], missing: [] } });
  for (const out of [html, md]) assert.doesNotMatch(out, /智堡/);
});

test('今日日历按北京时间的今天取，按时间排序，可以按星级筛', (t) => {
  const calendar = [event({ title: '晚', pub_time: '2026-12-25 21:30' }), event({ title: '早', pub_time: '2026-12-25 09:00', star: 1, actual: '3' }), event({ title: '昨天', pub_time: '2026-12-24 21:30' }), event({ title: '跨区', pub_time: '2026-12-24T18:00:00Z' })];
  const titles = ({ data }) => [data.calendar.released, data.calendar.upcoming].map((list) => list.map((e) => e.title));
  assert.deepEqual(titles(report(t, { calendar })), [['早'], ['跨区', '晚']]);
  t.mock.timers.reset();
  for (const minStar of [2, 3]) {
    assert.deepEqual(titles(report(t, { calendar }, { minStar })), [[], ['跨区', '晚']], `${minStar} 星以上，正好 3 星的也要`);
    t.mock.timers.reset();
  }
  assert.deepEqual(titles(report(t, { calendar }, { minStar: 4 })), [[], []]);
});
