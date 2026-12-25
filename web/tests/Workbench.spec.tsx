import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Workbench } from '../src/components/Workbench';
import type { TimelineItem, TopicFeed } from '../src/lib/api';
import { NOW, apiError, deferred, minutesAgo, quote, settle, stubApi, tick } from './support';

const TOPICS = {
  groups: { commodity: '大宗商品' },
  topics: [
    { key: 'gold', label: '黄金', group: 'commodity', keyword: '黄金', code: 'XAUUSD' },
    { key: 'usd', label: '美元', group: 'commodity', keyword: '美元' },
  ],
  wisburg: true,
};

const entry = (title: string, extra: Partial<TimelineItem> = {}): TimelineItem => ({
  id: title,
  source: 'jin10',
  kind: 'flash',
  kindLabel: '金十快讯',
  title,
  time: minutesAgo(5),
  ts: NOW,
  ...extra,
});

const feed = (items: TimelineItem[], extra: Partial<TopicFeed> = {}): TopicFeed => ({
  key: 'gold',
  keyword: '黄金',
  label: '黄金',
  code: 'XAUUSD',
  items,
  counts: {},
  quote: { ...quote('XAUUSD', '4026.47', { name: '现货黄金' }), _at: NOW - 60_000 },
  ...extra,
});

const FACETS = { scanned: 100, facets: [{ name: '英伟达', count: 6, refs: [] }] };

const setup = (
  routes: { feed?: (url: URL) => unknown; companies?: () => unknown; topics?: () => unknown },
  props: Partial<ComponentProps<typeof Workbench>> = {},
) => {
  const calls = stubApi((url) => {
    if (url.pathname.endsWith('/topics')) return (routes.topics ?? (() => TOPICS))();
    if (url.pathname.endsWith('/companies')) return (routes.companies ?? (() => FACETS))();
    return (routes.feed ?? (() => feed([])))(url);
  });
  const full: ComponentProps<typeof Workbench> = {
    now: NOW,
    quotes: new Map(),
    onOpenWisburg: () => undefined,
    onOpenJin10News: () => undefined,
    onPickCode: () => undefined,
    ...props,
  };
  const view = render(<Workbench {...full} />);
  return {
    calls,
    update: (next: Partial<ComponentProps<typeof Workbench>>) => view.rerender(<Workbench {...full} {...next} />),
  };
};

const tab = (name: string) => screen.getByRole('button', { name });
const quoteBar = () => screen.getByTitle('在终端页打开这个品种');

describe('主题工作台', () => {
  it('公司分面还在加载就切走，切回来会重新加载', async () => {
    const first = deferred();
    let attempt = 0;
    setup({ companies: () => (attempt++ === 0 ? first.promise : FACETS) });
    await settle();
    await userEvent.click(tab('公司'));
    await userEvent.click(tab('品种 / 主题'));
    await settle();
    await userEvent.click(tab('公司'));
    expect(await screen.findByRole('button', { name: /英伟达/ })).toBeTruthy();
  });

  it('公司分面加载失败后，再切回来还能重试', async () => {
    let attempt = 0;
    setup({ companies: () => (attempt++ === 0 ? apiError(502, '上游超时') : FACETS) });
    await settle();
    await userEvent.click(tab('公司'));
    await settle();
    expect(screen.queryByRole('button', { name: /英伟达/ })).toBeNull();
    await userEvent.click(tab('品种 / 主题'));
    await userEvent.click(tab('公司'));
    expect(await screen.findByRole('button', { name: /英伟达/ })).toBeTruthy();
  });

  it('公司名单少了一个来源要写明；切走再回来会重取，取全了提示就没了', async () => {
    let attempt = 0;
    setup({ companies: () => (attempt++ === 0 ? { ...FACETS, missing: ['电话会纪要'] } : { ...FACETS, missing: [] }) });
    await settle();
    await userEvent.click(tab('公司'));
    expect(await screen.findByText('电话会纪要暂时没取到，名单不全。')).toBeTruthy();
    expect(screen.getByRole('button', { name: /英伟达/ })).toBeTruthy();
    await userEvent.click(tab('品种 / 主题'));
    await userEvent.click(tab('公司'));
    // 重取的时候手上的名单还在，不闪成骨架
    expect(screen.getByRole('button', { name: /英伟达/ })).toBeTruthy();
    await settle();
    expect(screen.queryByText(/没取到/)).toBeNull();
  });

  it('主题清单没取到就直说，不说成“缓存模式”，“研究观点”照样能点；重试能补上', async () => {
    let down = true;
    setup({
      topics: () => (down ? apiError(502, '上游超时') : TOPICS),
      feed: () => feed([entry('快讯甲'), entry('研报丙', { source: 'wisburg', kind: 'report', kindLabel: '投行研报' })]),
    });
    expect(await screen.findByText('主题清单没取到：上游超时')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/缓存模式|已关闭/);
    await userEvent.click(screen.getByRole('button', { name: /^研究观点/ }));
    expect(screen.queryByText('快讯甲')).toBeNull();
    expect(screen.getByText('研报丙')).toBeTruthy();

    down = false;
    await userEvent.click(tab('重试'));
    expect(await screen.findByRole('button', { name: '美元' })).toBeTruthy();
    expect(screen.queryByText(/没取到/)).toBeNull();
  });

  it('主题清单还在路上时先占着位置，不抢先说研究关着', async () => {
    setup({ topics: () => deferred().promise });
    await settle();
    expect(document.querySelectorAll('.wb-side .skel').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/缓存模式|已关闭/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /^研究观点/ }).disabled).toBe(false);
  });

  it('公司名单没取到就直说，不说成“暂无公司数据”；重试能补上，这时照样可以直接搜', async () => {
    let down = true;
    const { calls } = setup({ companies: () => (down ? apiError(502, '上游超时') : FACETS) });
    await settle();
    await userEvent.click(tab('公司'));
    expect(await screen.findByText('公司名单没取到：上游超时')).toBeTruthy();
    expect(screen.queryByText('暂无公司数据')).toBeNull();
    await userEvent.type(screen.getByLabelText('筛选或搜索公司'), '台积电');
    expect(screen.queryByText(/无匹配公司/)).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByText('公司 · 台积电')).toBeTruthy();
    expect(calls.at(-1)!.searchParams.get('q')).toBe('台积电');

    down = false;
    await userEvent.clear(screen.getByLabelText('筛选或搜索公司'));
    await userEvent.click(tab('重试'));
    expect(await screen.findByRole('button', { name: /英伟达/ })).toBeTruthy();
    expect(screen.queryByText(/没取到/)).toBeNull();
  });

  it('没有原文链接的快讯只是一段文字，不伪装成按钮', async () => {
    setup({
      feed: () =>
        feed([
          entry('有原文', { url: 'https://flash.example.com/1' }),
          entry('没有原文', { url: '' }),
          entry('脚本链接', { url: 'javascript:alert(1)' }),
        ]),
    });
    await screen.findByText('没有原文');
    expect(screen.getByRole('button', { name: '打开金十快讯：有原文' })).toBeTruthy();
    for (const title of ['没有原文', '脚本链接']) {
      expect(screen.queryByRole('button', { name: `打开金十快讯：${title}` })).toBeNull();
      expect(screen.getByText(title).closest('[tabindex]')).toBeNull();
    }
  });

  it('摘要里的加粗、井号不露出来，数字照原样', async () => {
    setup({ feed: () => feed([entry('研报丙', { summary: '**核心观点**\n## 风险\n-0.3% 环比' })]) });
    await screen.findByText('研报丙');
    expect(document.querySelector('.tl-sum')!.textContent).toBe('核心观点\n\n风险\n\n-0.3% 环比');
  });

  it('按来源打开：快讯开新标签，资讯和研报交给弹层', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const onOpenJin10News = vi.fn();
    const onOpenWisburg = vi.fn();
    setup(
      {
        feed: () =>
          feed([
            entry('快讯甲', { url: 'https://flash.example.com/1' }),
            entry('资讯乙', { id: '42', kind: 'news', kindLabel: '金十资讯' }),
            entry('研报丙', { id: '7', source: 'wisburg', kind: 'company', kindLabel: '企业研究', category: 'company' }),
          ]),
      },
      { onOpenJin10News, onOpenWisburg },
    );
    await userEvent.click(await screen.findByText('快讯甲'));
    await userEvent.click(screen.getByText('资讯乙'));
    screen.getByRole('button', { name: '打开企业研究：研报丙' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(open.mock.calls).toEqual([['https://flash.example.com/1', '_blank', 'noopener,noreferrer']]);
    expect(onOpenJin10News.mock.calls).toEqual([['42']]);
    expect(onOpenWisburg.mock.calls).toEqual([[{ kind: 'report', id: '7', category: 'company' }]]);
  });

  it('报价条跟着实时推送走，但不会被更旧的推送倒退回去', async () => {
    const onPickCode = vi.fn();
    const live = (close: string, at: number) =>
      new Map([['XAUUSD', tick(quote('XAUUSD', close, { name: '现货黄金' }), { at })]]);
    const { update } = setup({}, { quotes: live('4000.00', NOW - 3_600_000), onPickCode });
    await screen.findByText('现货黄金');
    expect(quoteBar().textContent).toContain('4,026.47');

    update({ quotes: live('4031.20', NOW), onPickCode });
    expect(quoteBar().textContent).toContain('4,031.20');
    expect(quoteBar().textContent).toContain('0秒前');
    await userEvent.click(quoteBar());
    expect(onPickCode).toHaveBeenCalledWith('XAUUSD');
  });

  it('主题加载时还没有快照，实时报价一到就补上', async () => {
    setup(
      { feed: () => feed([], { quote: null }) },
      { quotes: new Map([['XAUUSD', tick(quote('XAUUSD', '4031.20'))]]) },
    );
    await settle();
    expect(quoteBar().textContent).toContain('4,031.20');
  });

  it('视角切换只留对应来源，公司名可以一键深入', async () => {
    const { calls } = setup({
      feed: () =>
        feed([
          entry('快讯甲'),
          entry('研报丙', { source: 'wisburg', kind: 'report', kindLabel: '投行研报', companies: ['英伟达'] }),
        ]),
    });
    await screen.findByText('快讯甲');
    await userEvent.click(screen.getByRole('button', { name: /研究观点/ }));
    expect(screen.queryByText('快讯甲')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '英伟达' }));
    expect(await screen.findByText('公司 · 英伟达')).toBeTruthy();
    const last = calls.filter((url) => url.pathname.includes('/topic/')).at(-1)!;
    expect([last.pathname, last.searchParams.get('q')]).toEqual(['/api/topic/custom', '英伟达']);
  });

  it('切换主题后，标题和报价条马上换成新的，不挂着上一个主题的内容等', async () => {
    const oil = { key: 'oil', label: '原油', group: 'commodity', keyword: '原油', code: 'USOIL' };
    setup(
      {
        topics: () => ({ ...TOPICS, topics: [...TOPICS.topics, oil] }),
        feed: (url) => (url.pathname.endsWith('/gold') ? feed([entry('黄金快讯')]) : deferred().promise),
      },
      { quotes: new Map([['USOIL', tick(quote('USOIL', '81.55'))]]) },
    );
    const title = () => document.querySelector('.wb-main .panel-title')!.textContent;
    await screen.findByText('黄金快讯');
    expect([title(), quoteBar().textContent]).toEqual(['黄金', expect.stringContaining('4,026.47')]);

    await userEvent.click(screen.getByRole('button', { name: /^原油/ }));
    expect([title(), quoteBar().textContent]).toEqual(['原油', expect.stringContaining('81.55')]);
    expect(screen.queryByText('黄金快讯')).toBeNull();

    // 没有对应品种的主题，不留着上一个的报价
    await userEvent.click(tab('美元'));
    expect(title()).toBe('美元');
    expect(screen.queryByTitle('在终端页打开这个品种')).toBeNull();
  });

  it('有来源没取到时，用一句话说明是哪几个；都取到了就不说', async () => {
    setup({
      feed: (url) =>
        url.pathname.endsWith('/gold')
          ? feed([entry('快讯甲')], { missing: ['投行研报', '企业研究'] })
          : feed([entry('快讯乙')], { missing: [] }),
    });
    expect(await screen.findByText('投行研报、企业研究暂时没取到，其余照常显示。')).toBeTruthy();
    expect(screen.getByText('快讯甲')).toBeTruthy();
    await userEvent.click(tab('美元'));
    await screen.findByText('快讯乙');
    expect(screen.queryByText(/没取到/)).toBeNull();
  });

  it('连点两个主题，只显示后一个的内容；失败时给出原因', async () => {
    const gold = deferred();
    setup({ feed: (url) => (url.pathname.endsWith('/gold') ? gold.promise : apiError(502, '上游超时')) });
    await userEvent.click(await screen.findByRole('button', { name: '美元' }));
    expect(await screen.findByText('上游超时')).toBeTruthy();
    expect(screen.queryByText('该视角下暂无内容')).toBeNull();
    await settle(() => gold.resolve(feed([entry('黄金旧闻')])));
    expect(screen.queryByText('黄金旧闻')).toBeNull();
  });

  it('研究源关着时“研究观点”点不了，并说明原因', async () => {
    setup({ topics: () => ({ ...TOPICS, wisburg: false }) });
    expect(await screen.findByText(/缓存模式/)).toBeTruthy();
    const lens = screen.getByRole<HTMLButtonElement>('button', { name: /^研究观点/ });
    expect(lens.disabled).toBe(true);
    expect(lens.title).toContain('已关闭');
  });

  it('只给了日期的研究，写哪一天，不写成 00:00', async () => {
    setup({ feed: () => feed([entry('周报', { time: '2026-07-20' }), entry('旧周报', { time: '2024-07-22' })]) });
    await screen.findByText('周报');
    const read = (sel: string) => [...document.querySelectorAll(sel)].map((el) => el.textContent);
    expect(read('.tl-time')).toEqual(['07/20', '07/22']);
    expect(read('.tl-meta time')).toEqual(['07/20', '2024/07/22']);
  });

  it('时间写坏的条目不影响显示', async () => {
    setup({ feed: () => feed([entry('坏时间', { time: '刚刚' })]) });
    await screen.findByText('坏时间');
    expect(document.body.textContent).not.toMatch(/Invalid|NaN/);
  });
});
