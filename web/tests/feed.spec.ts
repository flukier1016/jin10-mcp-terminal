import { describe, expect, it } from 'vitest';
import { flashKey, joinFeed, nextCursor, splitMatches, timeCursor, uniqueBy } from '../src/lib/feed';
import { flash, minutesAgo } from './support';

const at = (time: string) => ({ time });
const T1130 = String(Date.UTC(2026, 6, 23, 3, 30));

describe('快讯的身份', () => {
  it('依次用 id、链接、时间加正文；空串不算有', () => {
    expect(flashKey(flash('甲', { id: '7' }))).toBe('7');
    expect(flashKey(flash('甲', { id: '', url: 'https://a.example.com' }))).toBe('https://a.example.com');
    expect(flashKey(flash('甲', { url: '', time: 't' }))).not.toBe(flashKey(flash('乙', { url: '', time: 't' })));
  });

  it('开头一样、后面不同的长快讯不会混成一条', () => {
    const head = '美国至7月18日当周初请失业金人数公布，市场此前预期为二十二万人，前值为二十一万七千人，';
    const [a, b] = [flash(`${head}实际二十三万`, { url: '' }), flash(`${head}实际二十万`, { url: '' })];
    expect(flashKey(a)).not.toBe(flashKey(b));
  });

  it('去重时保留先出现的那条，顺序不变', () => {
    const items = [{ id: 'b', n: 1 }, { id: 'a', n: 2 }, { id: 'b', n: 3 }];
    expect(uniqueBy(items, (i) => i.id).map((i) => i.n)).toEqual([1, 2]);
  });
});

describe('接上新推来的一批', () => {
  /** 一个字母是一条，字母越靠后越新；小写是同一条被上游更正之后的样子。 */
  const list = (letters: string) =>
    [...letters].map((id) => ({ id, time: minutesAgo(90 - id.toUpperCase().charCodeAt(0)) }));
  const spell = (items: Array<{ id: string }>) => items.map((item) => item.id).join('');
  const join = (held: ReturnType<typeof list>, batch: string, mayMiss = false) =>
    joinFeed(held, list(batch), (item) => item.id.toUpperCase(), mayMiss);

  it.each([
    ['平常的增量接在前面', 'BA', 'C', false, 'CBA', 'C', false],
    ['可能断档，但有重叠，照常合并', 'BA', 'DCB', true, 'DCBA', 'DC', false],
    ['可能断档，一条都不重叠，整个换掉', 'BA', 'ZY', true, 'ZY', 'ZY', true],
    ['手上本来就空，谈不上断档', '', 'BA', true, 'BA', 'BA', false],
    ['推来空的一批，手上的不能丢', 'BA', '', true, 'BA', '', false],
    ['更正过的在原位换掉，不挪到前面，也不算新的', 'CBA', 'b', false, 'CbA', '', false],
    ['更正和新的一起来，各归各位', 'CBA', 'Db', false, 'DCbA', 'D', false],
    ['可能断档，但有一条是手上的更正，就不算断', 'BA', 'DCb', true, 'DCbA', 'DC', false],
    ['更正的是手上没有的旧内容，不能当成新的放到最前面', 'DC', 'a', false, 'DC', '', false],
  ])('%s', (_name, held, batch, mayMiss, items, fresh, broken) => {
    const joined = join(list(held), batch, mayMiss);
    expect([spell(joined.items), spell(joined.fresh), joined.broken]).toEqual([items, fresh, broken]);
  });

  it('没变的还是原来那个对象；一条都没变，连列表都原样返回', () => {
    const held = list('CBA');
    expect(join(held, 'CB', true).items).toBe(held);
    expect(join(held, 'b').items.map((item, i) => item === held[i])).toEqual([true, false, true]);
  });
});

describe('翻页游标', () => {
  it('用最后一条看得懂的时间，绝不产生 NaN', () => {
    expect(timeCursor([at('2026-07-23 11:50:00'), at('2026-07-23 11:30:00')])).toBe(T1130);
    expect(timeCursor([at('2026-07-23 11:30:00'), at('刚刚'), at('')])).toBe(T1130);
    expect(timeCursor([at('刚刚')])).toBeUndefined();
    expect(timeCursor([])).toBeUndefined();
  });

  it.each([
    ['服务端明说到底', { items: [at('2026-07-23 11:30:00')], next_cursor: 'c2', has_more: false }, undefined, null],
    ['给了游标就用它的', { items: [], next_cursor: 1753, has_more: true }, undefined, '1753'],
    ['没给游标就用最后一条的时间', { items: [at('2026-07-23 11:30:00')], next_cursor: null, has_more: true }, 'x', T1130],
    ['算出来和这次的一样，说明没有更早的了', { items: [at('2026-07-23 11:30:00')], next_cursor: null, has_more: true }, T1130, null],
    ['空页又没有游标', { items: [], next_cursor: null, has_more: true }, 'x', null],
  ])('%s', (_name, page, current, expected) => {
    expect(nextCursor(page, current)).toBe(expected);
  });
});

describe('关键词切分', () => {
  it('奇数位是命中的片段，拼回去和原文一字不差', () => {
    const text = 'Fed 官员：fed 不急于降息';
    const parts = splitMatches(text, 'FED');
    expect(parts.filter((_, i) => i % 2)).toEqual(['Fed', 'fed']);
    expect(parts.join('')).toBe(text);
  });

  it('没有关键词时原样返回', () => {
    expect(splitMatches('原文', '')).toEqual(['原文']);
  });
});
