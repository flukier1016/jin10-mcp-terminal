import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';

import { ResearchMatrix } from '../dist/matrix/store.js';
import { cleanup } from '../test-support/cleanup.mjs';

const DOCS = [
  ['1', '美联储：降息预期升温', '鲍威尔讲话偏鸽，市场定价年内降息两次'],
  ['2', '美联储：按兵不动', '通胀粘性仍在，利率维持高位'],
  ['3', '黄金：100%对冲仓位', '央行购金_结构性需求'],
  ['4', '黄金：波动率回落', '实际利率上行压制金价'],
];

function library(t, docs = DOCS) {
  const matrix = new ResearchMatrix(':memory:');
  t.after(() => matrix.close());
  for (const [id, title, summary] of docs) {
    matrix.upsertWisburgItem('report:ib', { id, title, summary, time: '2026-07-01T00:00:00+08:00' });
  }
  return matrix;
}
const ids = (result) => result.items.map((i) => i.externalId).sort();

test('搜索：几个词要同时出现，两个字的词也能和长词一起用', (t) => {
  const matrix = library(t);
  assert.deepEqual(ids(matrix.search({ query: '美联储' })), ['1', '2']);
  assert.deepEqual(ids(matrix.search({ query: '美联储 降息' })), ['1']);
  assert.deepEqual(ids(matrix.search({ query: '  通胀   美联储 ' })), ['2']);
  assert.deepEqual(ids(matrix.search({ query: '黄金 美联储' })), []);
  assert.equal(matrix.search({ query: '' }).total, 4);
});

test('搜索：引号里的算一个词，引号本身不找；整句英文标题贴进来，后面的词也算数', (t) => {
  const matrix = library(t, [
    ['1', '高盛：2027年全球展望'],
    ['2', '全球市场展望'],
    ['3', 'Gold price target raised to 5000 dollars per ounce by year end'],
    ['4', 'Gold price target raised to 5000 dollars per ounce by next June'],
  ]);
  const found = (query) => ids(matrix.search({ query }));
  for (const query of ['"全球展望"', '“全球展望”', '「全球展望」', '全球展望', '“全球展望', '"高盛" "全球展望"']) assert.deepEqual(found(query), ['1'], query);
  assert.deepEqual(found('全球 展望'), ['1', '2']);
  assert.deepEqual(found('"price target"'), ['3', '4'], '引号里可以有空格');
  assert.deepEqual(found('"target price"'), []);
  assert.deepEqual(found('Gold price target raised to 5000 dollars per ounce by year end'), ['3']);
  assert.deepEqual(found('Gold price target raised to 5000 dollars per ounce by next June'), ['4']);
  assert.equal(found('“”').length, 4, '只有一对空引号，等于没写');
});

test('搜索：百分号、下划线、引号、运算符都按字面找，不会变成通配或语法错误', (t) => {
  const matrix = library(t);
  assert.deepEqual(ids(matrix.search({ query: '%' })), ['3']);
  assert.deepEqual(ids(matrix.search({ query: '_' })), ['3']);
  assert.deepEqual(ids(matrix.search({ query: '100%' })), ['3']);
  for (const nasty of ['"', '"""', "' OR 1=1 --", 'title:美联储', '美联储 AND', 'NEAR(美联储 降息)', '*', '(((', '\u0000\u0000', '美联储\u0000降息', '\\', '😀😀😀']) {
    assert.doesNotThrow(() => matrix.search({ query: nasty }), JSON.stringify(nasty));
  }
});

test('搜索：一两个字母的英文词按整词找，搜 AI 不会出来 Thailand', (t) => {
  const matrix = library(t, [
    ['1', 'AI算力：订单饱满', ''], ['2', 'Thailand retail said', ''], ['3', '海外周报', 'Capex on ai, again'], ['4', 'GenAI 与 Ai', ''], ['5', 'OpenAI 融资', ''], ['6', '美联储：U.S. CPI', ''],
  ]);
  assert.deepEqual(ids(matrix.search({ query: 'AI' })), ['1', '3', '4']);
  assert.deepEqual(ids(matrix.search({ query: 'ai 订单' })), ['1']);
  assert.deepEqual(ids(matrix.search({ query: 'S' })), ['6']);
  assert.deepEqual(ids(matrix.search({ query: 'CPI' })), ['6'], '三个字母起照常按包含找');
});

test('搜索框里贴进来几千个词：照样能查，不报错', (t) => {
  const matrix = library(t);
  const words = Array.from({ length: 5_000 }, (_, i) => `词${i}`);
  assert.equal(matrix.search({ query: ['美联储', ...words].join(' ') }).total, 0);
  assert.equal(matrix.search({ query: Array(5_000).fill('美联储').join(' ') }).total, 2);
});

test('没有正文权限时，只搜得到看得见的文字；有权限的连正文一起搜', (t) => {
  const matrix = library(t, []);
  const summary = `${'摘'.repeat(1_199)}😀截掉的尾巴`;
  matrix.upsertWisburgItem('report:company', { id: '1', title: '某公司：点评', summary, time: '2026-07-01' });
  matrix.upsertDetail('report:company:1', {
    id: '1', title: '某公司：点评', time: '', url: 'https://files.example/1.pdf?sign=abc', fields: { note: '原始字段' },
    content: `## 结论\n维持增持评级，盈利有望改善，回调就是买点。\n\n## 细节\n${'背景介绍。'.repeat(40)}管理层尚未对外披露的毛利率测算。`,
  });
  const hits = (query, includeContent) => matrix.search({ query, ...(includeContent ? { includeContent } : {}) }).total;
  for (const query of ['增持评级', '某公司 增持评级', '评级', '摘摘摘 盈利有望']) assert.deepEqual([hits(query), hits(query, true)], [1, 1], query);
  for (const query of ['尚未对外披露', '某公司 毛利率', '截掉的尾巴', '摘😀截']) assert.deepEqual([hits(query), hits(query, true)], [0, 1], query);
  assert.deepEqual([hits('尾巴'), hits('尾巴', true)], [0, 1], '两个字的词也一样');

  const [open] = matrix.search({ query: '某公司' }).items;
  const [full] = matrix.search({ query: '某公司', includeContent: true }).items;
  assert.deepEqual([open.url, open.summary], ['', `${'摘'.repeat(1_199)}😀…`]);
  assert.deepEqual([full.url, full.summary], ['https://files.example/1.pdf?sign=abc', summary]);
  const { tags, ...document } = matrix.getDocument('report:company:1');
  assert.deepEqual([document.url, document.summary, document.content, document.fields], ['', open.summary, undefined, undefined]);
  assert.ok(tags.length > 0);
  assert.equal(matrix.getDocument('report:company:1', true).fields.note, '原始字段');
});

test('翻页稳定：发布时间全部相同也不重不漏', (t) => {
  const matrix = library(t, Array.from({ length: 25 }, (_, i) => [String(i + 1), `第${i + 1}篇`, '']));
  const seen = [];
  for (let offset = 0; offset < 25; offset += 10) {
    if (offset === 10) matrix.upsertWisburgItem('report:ib', { id: '3', title: '第3篇', time: '2026-07-01T00:00:00+08:00' }); // 翻页途中有一篇被同步刷新
    seen.push(...ids(matrix.search({ limit: 10, offset })));
  }
  assert.equal(new Set(seen).size, 25);
  assert.equal(seen.length, 25);
});

test('可以按期限和地区筛选', (t) => {
  const matrix = library(t, [['1', '日本股市短期承压', ''], ['2', '美国经济长期向好', '']]);
  assert.deepEqual(ids(matrix.search({ region: '日本' })), ['1']);
  assert.deepEqual(ids(matrix.search({ horizon: '长期' })), ['2']);
  assert.deepEqual(ids(matrix.search({ horizon: '长期', region: '日本' })), []);
});

test('重复同步同一篇：不产生第二条，补到的正文不会被列表信息冲掉', (t) => {
  const matrix = library(t);
  matrix.upsertDetail('report:ib:1', { id: '1', title: '美联储：降息预期升温', time: '', content: '## 结论\n维持超配评级，盈利有望改善，建议逢低布局。', fields: {} });
  matrix.upsertWisburgItem('report:ib', { id: '1', title: '美联储：降息预期升温（更正）', time: '' });
  const doc = matrix.getDocument('report:ib:1', true);
  assert.equal(doc.title, '美联储：降息预期升温（更正）');
  assert.equal(doc.detailStatus, 'complete');
  assert.match(doc.content, /逢低布局/);
  assert.equal(doc.publishedAt, '2026-07-01T00:00:00+08:00', '新数据没带时间时保留原来的');
  assert.equal(matrix.search({ query: '逢低布局', includeContent: true }).total, 1);
  assert.equal(matrix.stats().documents, 4);
});

test('列表里截断的标题不盖掉正文里的完整标题；真改了标题照改', (t) => {
  const matrix = library(t, []);
  const listed = (title) => { matrix.upsertWisburgItem('report:ib', { id: '1', title, time: '' }); return matrix.getDocument('report:ib:1').title; };
  listed('美联储：九月会议之前需要看到…');
  matrix.upsertDetail('report:ib:1', { id: '1', title: '美联储：九月会议之前需要看到哪些数据', time: '', content: '正文', fields: {} });
  assert.equal(listed('美联储：九月会议之前需要看到…'), '美联储：九月会议之前需要看到哪些数据');
  assert.equal(listed('美联储：九月会议之前需要看到...'), '美联储：九月会议之前需要看到哪些数据');
  assert.equal(listed('美联储：十月会议之前…'), '美联储：十月会议之前…');
  assert.equal(listed('美联储：十月会议'), '美联储：十月会议');
});

test('图片地址里的签名每次都变，还是同一张图；签名和地址都不给访客', (t) => {
  const matrix = library(t, []);
  const add = (address) => matrix.upsertWisburgItem('image', { id: address, title: '收益率曲线', time: '', image: address });
  for (const sign of ['Expires=1&Signature=aaa', 'Expires=2&Signature=bbb']) add(`https://img.example/a.png?w=800&${sign}`);
  add('https://img.example/show?id=1');
  add('https://img.example/show?id=2');
  assert.equal(matrix.stats().documents, 3, '不是签名的参数要留着，那可能就是图片的编号');
  const [seen] = matrix.search({ kind: 'image' }).items.filter((item) => item.docKey === matrix.search({ kind: 'image', includeContent: true }).items.find((i) => i.image.includes('a.png')).docKey);
  assert.deepEqual([seen.image, seen.externalId, seen.title], ['', '', '收益率曲线']);
  assert.match(matrix.getDocument(seen.docKey, true).image, /Signature=bbb$/, '存的是最新的地址');
  assert.doesNotMatch(JSON.stringify([matrix.search(), matrix.getDocument(seen.docKey)]), /img\.example/);
});

test('详情自带标题就用它的，没带就留着列表里的；图片按地址认，换了标题也不会多出一条', (t) => {
  const matrix = library(t);
  const titleAfter = (title) => { matrix.upsertDetail('report:ib:1', { id: '1', title, time: '', content: '正文', fields: {} }); return matrix.getDocument('report:ib:1', true).title; };
  assert.equal(titleAfter(' '), '美联储：降息预期升温');
  assert.equal(titleAfter('美联储：降息预期升温（完整版）'), '美联储：降息预期升温（完整版）');

  const image = { id: 'https://img.example/a.png', time: '2026-07-01', image: 'https://img.example/a.png' };
  matrix.upsertWisburgItem('image', { ...image, title: '收益率曲线' });
  matrix.upsertWisburgItem('image', { ...image, title: '收益率曲线（更新）' });
  matrix.upsertWisburgItem('daily', { id: '1', title: '市场日报', time: '2026-07-01' });
  assert.deepEqual(matrix.search({ kind: 'image' }).items.map((i) => i.title), ['收益率曲线（更新）']);
  const moved = { id: '5', title: '配图的研报', time: '' };
  for (const image of ['https://img.example/old.png', 'https://img.example/new.png']) matrix.upsertWisburgItem('report:ib', { ...moved, image });
  assert.equal(matrix.getDocument('report:ib:5', true).image, 'https://img.example/new.png', '只换了图也要更新');
  assert.equal(matrix.search({ kind: 'daily' }).total, 1);
  assert.throws(() => matrix.upsertWisburgItem('podcast', { id: '1', title: 'x', time: '' }), /未知矩阵来源/);
});

test('空库的统计是 0 而不是 null；交叉统计有条数上限', (t) => {
  const empty = library(t, []);
  assert.deepEqual([empty.stats().documents, empty.stats().complete, empty.stats().characters], [0, 0, 0]);
  const matrix = library(t);
  assert.equal(matrix.grid('topic', 'stance', 1).length, 1);
});

test('写一篇的耗时不随库变大：更新索引时直接定位，不扫整张表', (t) => {
  const matrix = library(t);
  const { db } = matrix;
  const prepare = db.prepare.bind(db);
  const plans = [];
  db.prepare = (sql) => {
    if (/matrix_/.test(sql)) {
      const blanks = Array(sql.split('?').length - 1).fill('x');
      plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...blanks).map((p) => p.detail));
    }
    return prepare(sql);
  };
  matrix.upsertWisburgItem('report:ib', { id: '1', title: '改了标题', time: '' });
  matrix.upsertWisburgItem('report:ib', { id: '99', title: '新的一篇', time: '' });
  matrix.upsertDetail('report:ib:1', { id: '1', title: '改了标题', time: '', content: '正文', fields: {} });
  delete db.prepare;
  assert.ok(plans.length > 5);
  // “INDEX 0:=” 是按行号定位，“INDEX 0:” 后面什么都没有就是全表扫描
  assert.deepEqual(plans.filter((p) => /^SCAN/.test(p) && !/VIRTUAL TABLE INDEX 0:=/.test(p)), []);
  assert.deepEqual(ids(matrix.search({ query: '降息预期升温' })), [], '旧标题不该再搜得到');
  assert.deepEqual(ids(matrix.search({ query: '改了标题' })), ['1']);
});

test('没变化的旧文档原样跳过：不重写索引，也不改更新时间', (t) => {
  const matrix = library(t);
  const before = matrix.getDocument('report:ib:1', false);
  const changes = () => matrix.db.prepare('SELECT total_changes() AS n').get().n;
  const start = changes();
  matrix.upsertWisburgItem('report:ib', { id: '1', title: ' 美联储：降息预期升温 ', summary: '', time: '' });
  assert.equal(changes(), start);
  assert.deepEqual(matrix.getDocument('report:ib:1', false), before);
});

const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`jin10-matrix-${process.pid}-`));

test('只读模式打开损坏或传错的文件：说清楚原因，而且不在临时目录留下副本', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-bad-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = leftovers().length;

  const garbage = path.join(dir, 'garbage.sqlite');
  fs.writeFileSync(garbage, '这不是数据库'.repeat(1_000));
  assert.throws(() => new ResearchMatrix(garbage, { readOnly: true }), /not a database/);

  const other = path.join(dir, 'other.sqlite');
  const raw = new Database(other);
  raw.exec('CREATE TABLE something (id INTEGER)');
  raw.close();
  assert.throws(() => new ResearchMatrix(other, { readOnly: true }), /matrix_documents/);

  assert.throws(() => new ResearchMatrix(path.join(dir, 'missing.sqlite'), { readOnly: true }), /不存在/);
  assert.equal(leftovers().length, before);
});

test('数据库所在的目录还没有时自动建好', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-new-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const matrix = new ResearchMatrix(path.join(dir, 'a/b/matrix.sqlite'));
  assert.equal(matrix.stats().documents, 0);
  matrix.close();
});

test('只读模式正常关闭后，临时副本一并删掉；拷贝来的“进行中”不当真', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-ro-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'matrix.sqlite');
  const source = new ResearchMatrix(file);
  source.startRun({});
  source.close();
  const before = leftovers().length;
  const matrix = new ResearchMatrix(file, { readOnly: true });
  assert.equal(leftovers().length, before + 1);
  assert.equal(matrix.stats().lastRun.status, 'interrupted');
  matrix.close();
  assert.equal(leftovers().length, before);
});

test('只读部署拷贝数据库时，还没并进主文件的最新内容也带上', (t) => {
  const owned = cleanup(t);
  const dir = owned.dir(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-wal-')));
  const file = path.join(dir, 'matrix.sqlite');
  const writer = new ResearchMatrix(file);
  owned.stop(() => writer.close());
  writer.upsertWisburgItem('report:ib', { id: '1', title: '刚写进去的一篇', time: '' });
  assert.ok(fs.statSync(`${file}-wal`).size > 0);
  const copy = new ResearchMatrix(file, { readOnly: true });
  owned.stop(() => copy.close());
  assert.equal(copy.stats().documents, 1);
});

test('只读部署抄库的时候正好有同步在写：抄到一半变了就重抄；一直在变就说清楚，不拿拼起来的坏库凑合', (t) => {
  const owned = cleanup(t);
  const dir = owned.dir(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-live-')));
  const file = path.join(dir, 'matrix.sqlite');
  const writer = new ResearchMatrix(file);
  owned.stop(() => writer.close());
  let id = 0;
  const write = (count) => { for (let i = 0; i < count; i++) writer.upsertWisburgItem('report:ib', { id: String(++id), title: `第${id}篇`, summary: '黄金与美元实际利率。'.repeat(40), time: '' }); };
  write(60);
  const copyFile = fs.copyFileSync.bind(fs);
  let interruptions = 1;
  t.mock.method(fs, 'copyFileSync', (from, to) => {
    copyFile(from, to);
    // 主文件抄完、日志还没抄，同步那边正好把日志并进主文件，又接着往下写
    if (from === file && interruptions-- > 0) { write(60); writer.db.pragma('wal_checkpoint(TRUNCATE)'); write(5); }
  });
  const copy = new ResearchMatrix(file, { readOnly: true });
  assert.equal(copy.db.pragma('quick_check', { simple: true }), 'ok');
  assert.equal(copy.stats().documents, 125);
  copy.close();

  const before = leftovers().length;
  interruptions = Infinity;
  assert.throws(() => new ResearchMatrix(file, { readOnly: true }), /一直有别的进程在写/);
  assert.equal(leftovers().length, before);

  // 同步刚好跑完：主文件抄好了，正要抄日志，日志已经并掉删了
  fs.copyFileSync.mock.mockImplementation((from, to) => { copyFile(from, to); if (from === file && writer.db.open) { write(3); writer.close(); } });
  const last = new ResearchMatrix(file, { readOnly: true });
  assert.equal(last.stats().documents, id);
  last.close();
});

test('上次被强行结束时留下的临时副本，下次启动清掉；别的进程正在用的、不是我们建的都不碰', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-orphan-')), 'matrix.sqlite');
  new ResearchMatrix(file).close();
  const mine = new ResearchMatrix(file, { readOnly: true });
  const { pid: gone } = spawnSync(process.execPath, ['-e', '']);
  const leave = (name) => { const dir = path.join(os.tmpdir(), name); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'matrix.sqlite'), 'x'); return dir; };
  const orphans = [leave(`jin10-matrix-${gone}-aaaaaa`), leave(`jin10-matrix-${process.pid}-bbbbbb`)];
  const others = [leave(`jin10-matrix-${process.ppid}-cccccc`), leave(`jin10-matrix-backup-${gone}`), leave(`jin10-matrix-${gone}-aaaaaa-old`)];
  t.after(() => { mine.close(); for (const dir of [path.dirname(file), ...orphans, ...others]) fs.rmSync(dir, { recursive: true, force: true }); });

  new ResearchMatrix(file, { readOnly: true }).close();
  assert.deepEqual(orphans.filter((dir) => fs.existsSync(dir)), []);
  assert.deepEqual(others.filter((dir) => !fs.existsSync(dir)), []);
  assert.ok(fs.existsSync(mine.runtimeDir), '本进程还开着的那份也不能删');
});

test('搜索按发布时间从新到旧；按公司筛选；没有日期的排最后', (t) => {
  const matrix = library(t, []);
  const add = (id, title, time) => matrix.upsertWisburgItem('report:company', { id, title, time });
  add('1', '特斯拉：交付量回落', '2026-07-01T00:00:00+08:00');
  add('2', '特斯拉：毛利率改善', '2026-07-03T00:00:00+08:00');
  add('3', '英伟达：需求强劲', '2026-07-02T00:00:00+08:00');
  add('4', '特斯拉：日期不详', '');
  assert.deepEqual(matrix.search().items.map((i) => i.externalId), ['2', '3', '1', '4']);
  assert.deepEqual(matrix.search({ company: '特斯拉' }).items.map((i) => i.externalId), ['2', '1', '4']);
});

test('发布时间写法不一也按真正的先后排：别的时区换成北京时间，只有日期的不编钟点，认不出的排最后；旧库打开时一并整理', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-time-')), 'matrix.sqlite');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const times = ['2026-07-02T07:00:00+08:00', '2026-07-01T23:30:00.000Z', '待定', '2026/7/3', '2026-07-01 08:05', ''];
  const sorted = ['2026-07-03', '2026-07-02T07:30:00+08:00', '2026-07-02T07:00:00+08:00', '2026-07-01T08:05:00+08:00', '', ''];
  const shown = (matrix) => matrix.search().items.map((i) => i.publishedAt);

  const matrix = new ResearchMatrix(file);
  times.forEach((time, i) => matrix.upsertWisburgItem('feed', { id: String(i), title: `第${i}条`, time }));
  assert.deepEqual(shown(matrix), sorted);
  matrix.upsertDetail('feed:2', { id: '2', title: '', time: '2026-07-04T00:00:00Z', content: '正文', fields: {} });
  assert.equal(shown(matrix)[0], '2026-07-04T08:00:00+08:00');
  matrix.close();

  const raw = new Database(file);
  times.forEach((time, i) => raw.prepare('UPDATE matrix_documents SET published_at = ? WHERE doc_key = ?').run(time, `feed:${i}`));
  raw.exec('PRAGMA user_version = 2');
  raw.close();
  for (const readOnly of [true, false]) {
    const old = new ResearchMatrix(file, { readOnly });
    assert.deepEqual(shown(old), sorted);
    old.close();
  }
});

test('上游改了摘要，结论跟着换，取过正文的也一样', (t) => {
  const matrix = library(t, [['1', '美联储：按兵不动', '通胀粘性仍在，利率维持高位，年内不会降息。']]);
  const detail = (content) => matrix.upsertDetail('report:ib:1', { id: '1', title: '', time: '', content, fields: {} });
  const revise = (summary) => { matrix.upsertWisburgItem('report:ib', { id: '1', title: '美联储：按兵不动', summary, time: '' }); return matrix.getDocument('report:ib:1').conclusion; };
  detail(`${'背景介绍。'.repeat(30)}`);
  assert.equal(revise('更正：就业转弱，预计九月起连续三次降息。'), '更正：就业转弱，预计九月起连续三次降息。');
  assert.equal(matrix.search({ query: '连续三次降息' }).total, 1);
  detail(`## 结论\n维持高利率更久，年内不会降息，长端承压。\n\n## 背景\n${'背景介绍。'.repeat(30)}`);
  assert.equal(revise('又改了一次摘要，和正文里写的结论没有关系。'), '维持高利率更久，年内不会降息，长端承压。', '正文里写明的结论优先');
});

test('一篇的正文、标签、索引要么一起写成，要么一个都不变', (t) => {
  const matrix = library(t);
  const before = matrix.getDocument('report:ib:1', true);
  matrix.refreshFts = () => { throw new Error('database or disk is full'); };
  assert.throws(() => matrix.upsertDetail('report:ib:1', { id: '1', title: '改了标题', time: '', content: '## 结论\n特斯拉维持买入评级，盈利改善。', fields: {} }), /disk is full/);
  delete matrix.refreshFts;
  assert.deepEqual(matrix.getDocument('report:ib:1', true), before);
});

test('公司标签按来源判断：同一个标题，企业研究里算公司，投行研报里要看得出确实是公司才算', (t) => {
  const matrix = library(t, []);
  const companies = () => matrix.db.prepare("SELECT doc_key, value FROM matrix_tags WHERE dimension = 'company' ORDER BY doc_key").all().map((r) => `${r.doc_key} ${r.value}`);
  const expected = ['report:company:1 泡泡玛特', 'report:ec:1 泡泡玛特'];
  for (const source of ['report:ib', 'report:company', 'report:ec', 'feed']) matrix.upsertWisburgItem(source, { id: '1', title: '泡泡玛特：海外门店提速', time: '' });
  assert.deepEqual(companies(), expected, '列表入库');
  for (const category of ['ib', 'company', 'ec']) matrix.upsertDetail(`report:${category}:1`, { id: '1', title: '泡泡玛特：海外门店提速', time: '', content: '门店数量继续增加。', fields: {} });
  assert.deepEqual(companies(), expected, '补上正文');
  matrix.db.exec('DELETE FROM matrix_tags');
  matrix.reindex();
  assert.deepEqual(companies(), expected, '重建');
});

test('重建索引：重新抽标签，并清掉旧版本留下的重复索引', (t) => {
  const matrix = library(t);
  const rows = () => matrix.db.prepare('SELECT COUNT(*) FROM matrix_fts').pluck().get();
  matrix.db.exec("INSERT INTO matrix_fts (doc_key, title) SELECT doc_key, title FROM matrix_documents; DELETE FROM matrix_tags; UPDATE matrix_documents SET conclusion = '旧规则抽的'");
  assert.equal(rows(), 8, '先造出重复');
  assert.deepEqual(ids(matrix.search({ query: '降息预期升温' })), ['1'], '有重复索引时也只出现一次');
  assert.equal(matrix.reindex(), 4);
  assert.equal(rows(), 4);
  assert.deepEqual(ids(matrix.search({ query: '降息预期升温' })), ['1']);
  assert.deepEqual(ids(matrix.search({ topic: '黄金' })), ['3', '4']);
  assert.equal(matrix.db.prepare("SELECT COUNT(*) FROM matrix_documents WHERE conclusion = '旧规则抽的'").pluck().get(), 0);
  matrix.upsertWisburgItem('report:ib', { id: '1', title: '改了标题', time: '' });
  assert.equal(matrix.search({ query: '降息预期升温' }).total, 0, '重建之后还能定位到要换掉的那一行');
});

test('旧库里存的结论就是全文：打开时重抽一遍，看得到和搜得到的都最多一半；只读部署不动源文件', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-old-')), 'matrix.sqlite');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const short = '央行连续十八个月增持黄金。实际利率见顶回落。我们维持超配评级。目标价上调至每盎司四千五百美元。';
  const long = `## 结论\n维持超配评级，央行购金仍是主线，回调就是买点。\n\n## 背景\n${'背景介绍。'.repeat(300)}`;
  const writer = new ResearchMatrix(file);
  for (const [id, content] of [['1', short], ['2', `**${short}**\n![图](https://img.example.com/${'a'.repeat(150)}.png)`], ['3', long]]) {
    writer.upsertWisburgItem('report:ib', { id, title: `第${id}篇`, time: '' });
    writer.upsertDetail(`report:ib:${id}`, { id, title: `第${id}篇`, time: '', content, fields: {} });
  }
  writer.close();
  const raw = new Database(file);
  raw.prepare(`UPDATE matrix_documents SET conclusion = ? WHERE external_id != '3'`).run(short);
  raw.prepare(`UPDATE matrix_fts SET conclusion = ? WHERE doc_key != 'report:ib:3'`).run(short);
  raw.exec('PRAGMA user_version = 2');
  raw.close();
  const source = fs.readFileSync(file);

  for (const readOnly of [true, false]) {
    const matrix = new ResearchMatrix(file, { readOnly });
    const listed = new Map(matrix.search().items.map((i) => [i.externalId, i]));
    for (const id of ['1', '2']) {
      for (const { conclusion } of [listed.get(id), matrix.getDocument(`report:ib:${id}`)]) {
        assert.ok(conclusion.length > 0 && conclusion.length <= short.length / 2 + 1, `${id}：${conclusion}`);
      }
    }
    assert.equal(listed.get('3').conclusion, '维持超配评级，央行购金仍是主线，回调就是买点。');
    const pieces = short.split('。').filter(Boolean);
    const found = pieces.filter((query) => matrix.search({ query }).total > 0);
    assert.ok(found.length < pieces.length, `全文每一句都搜得到：${found}`);
    assert.equal(matrix.search({ query: pieces.at(-1), includeContent: true }).total, 2);
    matrix.close();
    if (readOnly) assert.ok(fs.readFileSync(file).equals(source), '源文件被改过');
  }
});

test('列表和统计只读索引，不把每篇正文过一遍；旧库打开时补上索引，只读部署也一样', (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jin10-index-')), 'matrix.sqlite');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const seed = new ResearchMatrix(file);
  for (const [id, title, summary] of DOCS) seed.upsertWisburgItem('report:ib', { id, title, summary, time: `2026-07-0${id}` });
  seed.close();
  const raw = new Database(file);
  raw.exec('DROP INDEX idx_matrix_documents_time; DROP INDEX idx_matrix_documents_totals; PRAGMA user_version = 2');
  raw.close();

  for (const readOnly of [true, false]) {
    const matrix = new ResearchMatrix(file, { readOnly });
    const { db } = matrix;
    const prepare = db.prepare.bind(db);
    const plans = [];
    db.prepare = (sql) => {
      if (/FROM matrix_documents/.test(sql) && !/WHERE doc_key = \?/.test(sql)) plans.push(...prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((p) => p.detail));
      return prepare(sql);
    };
    assert.deepEqual(matrix.search({ limit: 2, offset: 1 }).items.map((i) => i.externalId), ['3', '2']);
    assert.equal(matrix.stats().documents, 4);
    delete db.prepare;
    matrix.close();
    assert.ok(plans.length >= 4);
    assert.deepEqual(plans.filter((p) => /^(?:SCAN|SEARCH) (?:d|matrix_documents)/.test(p) && !/COVERING INDEX/.test(p)), []);
  }
});

test('记下的索引行号过期了，也不会误删别的文档的索引', (t) => {
  const matrix = library(t);
  matrix.db.exec("UPDATE matrix_documents SET fts_rowid = (SELECT fts_rowid FROM matrix_documents WHERE external_id = '2') WHERE external_id = '1'");
  matrix.upsertWisburgItem('report:ib', { id: '1', title: '改了标题', time: '' });
  assert.deepEqual(ids(matrix.search({ query: '按兵不动' })), ['2']);
});

test('两个进程同时写同一个库，谁都不会报 database is locked；同时打开旧库也都能升级成功', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-two-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'matrix.sqlite');
  const seed = new ResearchMatrix(file);
  for (let i = 0; i < 300; i++) seed.upsertWisburgItem('feed', { id: `old-${i}`, title: `旧文档第${i}篇`, time: '' });
  seed.close();
  const raw = new Database(file);
  raw.exec('ALTER TABLE matrix_documents DROP COLUMN fts_rowid; ALTER TABLE matrix_runs DROP COLUMN heartbeat_at; PRAGMA user_version = 0');
  raw.close();

  const code = `
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.store).then(({ ResearchMatrix }) => {
      const matrix = new ResearchMatrix(workerData.file);
      for (let i = 0; i < 300; i++) matrix.upsertWisburgItem('feed', { id: workerData.name + i, title: '第' + i + '篇', time: '' });
      matrix.close();
      parentPort.postMessage('ok');
    });`;
  const store = new URL('../dist/matrix/store.js', import.meta.url).href;
  const work = (name) => new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, workerData: { store, file, name } });
    worker.once('message', resolve).once('error', reject);
  });
  assert.deepEqual(await Promise.all([work('a'), work('b')]), ['ok', 'ok']);
  const matrix = new ResearchMatrix(file);
  assert.equal(matrix.stats().documents, 900);
  matrix.close();
});

test('正文按企业、投行、经济、资管、存档的顺序补，同一类里新的在前；试过没成的每三篇夹一篇', (t) => {
  const matrix = library(t, []);
  const add = (category, id, time) => matrix.upsertWisburgItem(`report:${category}`, { id, title: id, time: `2026-07-0${time}T00:00:00+08:00` });
  for (const category of ['archive', 'am', 'ec', 'ib', 'company']) add(category, `${category}-旧`, 1);
  add('company', 'company-新', 2);
  for (const [id, time] of [['坏1', 3], ['坏2', 4], ['坏3', 5]]) {
    add('company', id, time);
    matrix.markDetailError(`report:company:${id}`, '取不到');
  }
  const order = matrix.pendingDetails('report').map((d) => d.external_id);
  assert.deepEqual(order, ['company-新', 'company-旧', 'ib-旧', '坏3', 'ec-旧', 'am-旧', 'archive-旧', '坏2', '坏1']);
});
