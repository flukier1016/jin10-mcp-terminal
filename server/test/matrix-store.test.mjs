import '../test-support/env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import { ResearchMatrix } from '../dist/matrix/store.js';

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

test('搜索：百分号、下划线、引号、运算符都按字面找，不会变成通配或语法错误', (t) => {
  const matrix = library(t);
  assert.deepEqual(ids(matrix.search({ query: '%' })), ['3']);
  assert.deepEqual(ids(matrix.search({ query: '_' })), ['3']);
  assert.deepEqual(ids(matrix.search({ query: '100%' })), ['3']);
  for (const nasty of ['"', '"""', "' OR 1=1 --", 'title:美联储', '美联储 AND', 'NEAR(美联储 降息)', '*', '(((', '\u0000\u0000', '美联储\u0000降息', '\\', '😀😀😀']) {
    assert.doesNotThrow(() => matrix.search({ query: nasty }), JSON.stringify(nasty));
  }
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
  assert.equal(matrix.search({ query: '逢低布局' }).total, 1);
  assert.equal(matrix.stats().documents, 4);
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

const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('jin10-matrix-'));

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
