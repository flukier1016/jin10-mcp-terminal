import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildReport, renderHtml, renderMarkdown } from '../dist/core/report.js';
import { beijing } from '../test-support/sim.mjs';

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

test('今日日历按北京时间的今天取，按时间排序，可以按星级筛', (t) => {
  const calendar = [event({ title: '晚', pub_time: '2026-12-25 21:30' }), event({ title: '早', pub_time: '2026-12-25 09:00', star: 1, actual: '3' }), event({ title: '昨天', pub_time: '2026-12-24 21:30' }), event({ title: '跨区', pub_time: '2026-12-24T18:00:00Z' })];
  const titles = ({ data }) => [data.calendar.released, data.calendar.upcoming].map((list) => list.map((e) => e.title));
  assert.deepEqual(titles(report(t, { calendar })), [['早'], ['跨区', '晚']]);
  t.mock.timers.reset();
  assert.deepEqual(titles(report(t, { calendar }, { minStar: 2 })), [[], ['跨区', '晚']]);
});
