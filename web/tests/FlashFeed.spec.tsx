import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FlashFeed } from '../src/components/FlashFeed';
import type { FlashItem, Paged } from '../src/types';
import { NOW, apiError, deferred, flash, minutesAgo, settle, stubApi } from './support';

const page = (items: FlashItem[], extra: Partial<Paged<FlashItem>> = {}): Paged<FlashItem> => ({
  items,
  next_cursor: null,
  has_more: true,
  ...extra,
});

const show = (live: FlashItem[], fresh = new Set<string>()) =>
  render(<FlashFeed live={live} fresh={fresh} now={NOW} />);

const search = async (keyword: string) => {
  const box = screen.getByLabelText('搜索快讯');
  const user = userEvent.setup();
  await user.clear(box);
  await user.type(box, `${keyword}{Enter}`);
};

const contents = () => [...document.querySelectorAll('.flash-text')].map((el) => el.textContent);
const moreButton = () => screen.queryByRole('button', { name: /加载更早快讯|加载中/ }) as HTMLButtonElement | null;

describe('快讯搜索', () => {
  it('请求还没回来就清空搜索，“加载更早快讯”立刻恢复可用', async () => {
    stubApi(() => deferred().promise);
    show([flash('现货黄金走高')]);
    await search('黄金');
    await userEvent.click(screen.getByRole('button', { name: '清空快讯搜索' }));

    expect(moreButton()?.textContent).toBe('加载更早快讯');
    expect(moreButton()?.disabled).toBe(false);
    expect(contents()).toEqual(['现货黄金走高']);
    expect(document.activeElement).toBe(screen.getByLabelText('搜索快讯'));
  });

  it('搜索框里的字删光，结果回到实时列表', async () => {
    stubApi(() => page([flash('黄金搜索结果')]));
    show([flash('现货黄金走高')]);
    await search('黄金');
    expect(await screen.findByText('搜索结果')).toBeTruthy();
    await userEvent.clear(screen.getByLabelText('搜索快讯'));
    expect(contents()).toEqual(['现货黄金走高']);
  });

  it('连着换两个关键词，只显示后一个的结果和条数', async () => {
    const gold = deferred();
    stubApi((url) => (url.searchParams.get('keyword') === '黄金' ? gold.promise : page([flash('原油库存下降')])));
    show([flash('盘面平稳')]);
    await search('黄金');
    await search('原油');
    await settle(() => gold.resolve(page([flash('黄金甲'), flash('黄金乙')])));

    expect(contents()).toEqual(['原油库存下降']);
    expect(screen.getByText(/命中 1 条/).textContent).toContain('原油');
  });

  it('新关键词的结果没到之前，不拿上一次的结果冒充', async () => {
    const oil = deferred();
    stubApi((url) => (url.searchParams.get('keyword') === '黄金' ? page([flash('黄金甲')]) : oil.promise));
    show([flash('盘面平稳')]);
    await search('黄金');
    expect(await screen.findByText(/命中 1 条/)).toBeTruthy();

    await search('原油');
    expect(contents()).toEqual([]);
    expect(screen.queryByText(/命中/)).toBeNull();
  });

  it('高亮不分大小写，并保留原文的写法', async () => {
    stubApi(() => page([flash('OPEC+ 同意增产，opec 将于下月开会')]));
    show([]);
    await search('Opec');
    await screen.findByText(/命中 1 条/);
    expect([...document.querySelectorAll('mark')].map((el) => el.textContent)).toEqual(['OPEC', 'opec']);
    expect(contents()).toEqual(['OPEC+ 同意增产，opec 将于下月开会']);
  });

  it('关键词里带正则符号也按字面匹配', async () => {
    stubApi(() => page([flash('标普500 (SPX) 收涨 0.3%')]));
    show([]);
    await search('(SPX)');
    await screen.findByText(/命中 1 条/);
    expect([...document.querySelectorAll('mark')].map((el) => el.textContent)).toEqual(['(SPX)']);
  });

  it('搜索失败时显示服务端给的原因，不谎称没有匹配', async () => {
    stubApi(() => apiError(429, '今日搜索次数已用完', 'rate_limit'));
    show([flash('盘面平稳')]);
    await search('黄金');
    expect(await screen.findByText('今日搜索次数已用完')).toBeTruthy();
    expect(screen.queryByText(/没有匹配|命中/)).toBeNull();
  });

  it('热词再点一次就取消搜索，回到实时列表', async () => {
    stubApi(() => page([flash('非农超预期')]));
    show([flash('盘面平稳')]);
    const hot = screen.getByRole('button', { name: '非农' });
    await userEvent.click(hot);
    expect(await screen.findByText(/命中 1 条/)).toBeTruthy();
    await userEvent.click(hot);
    expect(contents()).toEqual(['盘面平稳']);
  });
});

describe('快讯翻页', () => {
  it('翻页途中开始搜索，迟到的那一页不会混进来，也不会提前结束搜索的加载状态', async () => {
    const older = deferred();
    const found = deferred();
    stubApi((url) => (url.pathname.endsWith('/search') ? found.promise : older.promise));
    show([flash('盘面平稳')]);
    await userEvent.click(moreButton()!);
    await search('黄金');
    await settle(() => older.resolve(page([flash('昨天的旧闻')])));

    expect(screen.queryByText('昨天的旧闻')).toBeNull();
    expect(screen.queryByText('没有匹配的快讯')).toBeNull();
    await settle(() => found.resolve(page([flash('黄金新闻')])));
    expect(contents()).toEqual(['黄金新闻']);
  });

  it('服务端说到底了，按钮换成一行说明', async () => {
    stubApi(() => page([flash('最早一条')], { has_more: false }));
    show([flash('盘面平稳')]);
    await userEvent.click(moreButton()!);

    expect(await screen.findByText('没有更早的内容了')).toBeTruthy();
    expect(contents()).toEqual(['盘面平稳', '最早一条']);
    expect(moreButton()).toBeNull();
  });

  it('没有游标又没带来新内容，也算到底，不让人反复点同一页', async () => {
    const live = [flash('盘面平稳')];
    stubApi(() => page(live));
    show(live);
    await userEvent.click(moreButton()!);
    expect(await screen.findByText('没有更早的内容了')).toBeTruthy();
    expect(contents()).toEqual(['盘面平稳']);
  });

  it('翻页带回重复内容时只保留一条', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const live = [flash('甲'), flash('乙')];
    stubApi(() => page([flash('乙'), flash('丙'), flash('丙')]));
    show(live);
    await userEvent.click(moreButton()!);
    await screen.findByText('丙');
    expect(contents()).toEqual(['甲', '乙', '丙']);
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
  });

  it('翻过的旧闻又从实时推送里回来时，同样只显示一条', async () => {
    stubApi(() => page([flash('丙')]));
    const view = show([flash('甲')]);
    await userEvent.click(moreButton()!);
    await screen.findByText('丙');
    view.rerender(<FlashFeed live={[flash('丙'), flash('甲')]} fresh={new Set()} now={NOW} />);
    expect(contents()).toEqual(['丙', '甲']);
  });

  it('没有原文链接的旧闻不会被当成同一条丢掉', async () => {
    stubApi(() => page([flash('丙', { url: '' }), flash('丁', { url: '' })]));
    show([flash('甲', { url: '' }), flash('乙', { url: '' })]);
    await userEvent.click(moreButton()!);
    await screen.findByText('丁');
    expect(contents()).toEqual(['甲', '乙', '丙', '丁']);
  });

  it('第一次翻页用最后一条的北京时间当游标，之后用服务端给的游标', async () => {
    const calls = stubApi((url) =>
      page([flash(`第 ${url.searchParams.get('cursor')} 页`)], { next_cursor: 'c2' }),
    );
    show([flash('甲', { time: '2026-07-23 11:30:00' })]);
    await userEvent.click(moreButton()!);
    const first = String(Date.UTC(2026, 6, 23, 3, 30, 0));
    await screen.findByText(`第 ${first} 页`);
    await userEvent.click(moreButton()!);
    await screen.findByText('第 c2 页');
    expect(calls.map((url) => url.searchParams.get('cursor'))).toEqual([first, 'c2']);
  });

  it('翻过旧快讯以后又来了很多新的，实时列表挤掉的那些还在，中间不缺一段', async () => {
    const range = (from: number, to: number) =>
      Array.from({ length: from - to + 1 }, (_, i) => flash(`第 ${from - i} 条`, { time: minutesAgo(200 - from + i) }));
    stubApi(() => page(range(90, 88)));
    const view = show(range(100, 91));
    await userEvent.click(moreButton()!);
    await screen.findByText('第 88 条');
    // 实时列表一直只留十条
    for (const top of [106, 112]) {
      view.rerender(<FlashFeed live={range(top, top - 9)} fresh={new Set()} now={NOW} />);
    }
    expect(contents()).toEqual(range(112, 88).map((item) => item.content));
  });

  it('翻页失败给出原因，按钮还能再点', async () => {
    let attempt = 0;
    stubApi(() => (attempt++ === 0 ? apiError(502, '上游超时') : page([flash('旧闻')])));
    show([flash('甲')]);
    await userEvent.click(moreButton()!);
    expect(await screen.findByText('上游超时')).toBeTruthy();
    await userEvent.click(moreButton()!);
    expect(await screen.findByText('旧闻')).toBeTruthy();
    expect(screen.queryByText('上游超时')).toBeNull();
  });
});

describe('断档以后', () => {
  it('翻出来的旧页和游标都清掉，还在路上的那一页也作废，重新从新列表的最后一条往下翻', async () => {
    const late = deferred();
    const replies = [page([flash('翻出来的旧闻')], { next_cursor: 'c2' }), late.promise, page([])];
    const calls = stubApi(() => replies.shift());
    const view = show([flash('断档前')]);
    await userEvent.click(moreButton()!);
    await screen.findByText('翻出来的旧闻');
    await userEvent.click(moreButton()!);

    const live = [flash('断档后', { time: '2026-07-23 11:30:00' })];
    view.rerender(<FlashFeed live={live} fresh={new Set()} now={NOW} gaps={1} />);
    await settle(() => late.resolve(page([flash('迟到的一页')])));
    expect(contents()).toEqual(['断档后']);

    await userEvent.click(moreButton()!);
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe(String(Date.UTC(2026, 6, 23, 3, 30)));
  });
});

describe('快讯条目', () => {
  it('时间按北京时间显示，写坏的时间只留占位符', () => {
    show([
      flash('带时区', { time: minutesAgo(5) }),
      flash('不带时区', { time: '2026-07-23 11:50:00' }),
      flash('坏时间', { time: '刚刚' }),
    ]);
    const times = [...document.querySelectorAll('.flash-time')].map((el) => el.textContent);
    expect(times[0]).toBe('11:555分钟前');
    expect(times[1]).toBe('11:5010分钟前');
    expect(times[2]).not.toMatch(/Invalid|NaN/);
  });

  it('一天以前的写日期，不是今年的连年份一起写：搜出来的旧快讯看得出是哪一年', async () => {
    const found = ['2026-07-22 13:00:00', '2026-06-23 09:05:00', '2025-07-23 09:05:00'];
    stubApi(() => page(found.map((time) => flash(time, { time }))));
    show([]);
    await search('非农');
    expect(await screen.findByText(/命中 3 条/)).toBeTruthy();
    const times = [...document.querySelectorAll('.flash-time')].map((el) => el.textContent);
    expect(times).toEqual(['13:0023小时前', '09:0506/23', '09:052025/07/23']);
  });

  it('原文链接只接受 http 和 https', () => {
    show([
      flash('正常', { url: 'https://flash.example.com/1' }),
      flash('脚本', { url: 'javascript:alert(1)' }),
      flash('数据', { url: 'data:text/html,<b>x</b>' }),
    ]);
    const links = screen.getAllByRole('link') as HTMLAnchorElement[];
    expect(links.map((a) => a.href)).toEqual(['https://flash.example.com/1']);
  });

  it('新推送的那条带高亮，没有内容时提示等待', () => {
    const item = flash('突发');
    const view = show([item, flash('旧的')], new Set([item.url]));
    expect(screen.getByText('突发').closest('article')?.className).toContain('fresh');
    expect(screen.getByText('旧的').closest('article')?.className).not.toContain('fresh');
    view.rerender(<FlashFeed live={[]} fresh={new Set()} now={NOW} />);
    expect(screen.getByText('等待快讯推送…')).toBeTruthy();
  });
});
