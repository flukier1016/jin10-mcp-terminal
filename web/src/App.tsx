import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import { Header } from './components/Header';
import { Sidebar, VIEWS, type View } from './components/Sidebar';
import { Watchlist } from './components/Watchlist';
import { Hero } from './components/Hero';
import { Chart } from './components/Chart';
import { FlashFeed } from './components/FlashFeed';
import { NewsPanel } from './components/NewsPanel';
import { CalendarPanel } from './components/CalendarPanel';
import { CodePicker } from './components/CodePicker';
import { ArticleModal } from './components/ArticleModal';
import { Overview } from './components/Overview';
import { Research, ResearchModal } from './components/Research';
import { Workbench } from './components/Workbench';
import { ResearchMatrix } from './components/ResearchMatrix';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useNow, useStream } from './lib/useStream';
import { ApiError, api, type UniverseMeta } from './lib/api';
import { useDecimals } from './lib/decimals';
import { newestKline, toSnapshot, type KlineSnapshot } from './lib/kline';
import { notice } from './lib/notice';
import { readStored, writeStored } from './lib/storage';
import { openCode, toggleCode, type Watch } from './lib/watchlist';
import type { KlineBar } from './types';

const DEFAULT_WATCH = ['XAUUSD', 'XAGUSD', 'USOIL', 'UKOIL', 'USDCNH', 'USDJPY', 'EURUSD', 'COPPER'];
const LS_WATCH = 'jin10.watchlist';
const LS_SCHEME = 'jin10.scheme';
const LS_VIEW = 'jin10.view';
const LS_THEME = 'jin10.theme';

const META_RETRY_MS = 5_000;
/** 没有 K 线时始终用同一个空数组，图表才不会每秒重装一次。 */
const NO_BARS: KlineBar[] = [];

/** 键盘走到的东西要整个露出来。浏览器自己只管完全看不见的，露着一条边的就不动了。 */
const reveal = ({ target }: FocusEvent<HTMLElement>) => {
  if (target.matches(':focus-visible')) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
};

/** 上游说了原因的（没有权限、没有这个品种）照着说；其余是一时取不到，之后的推送会自己补上。 */
const noKline = (err: unknown): string =>
  err instanceof ApiError && ['tool', 'unknown_code'].includes(err.kind)
    ? `取不到 K 线（${err.message}）`
    : 'K 线暂时取不到，恢复后自动显示';

/** 首次访问跟随系统的深色偏好，之后以用户显式选择为准。 */
function initialTheme(): 'dark' | 'light' {
  const saved = readStored(LS_THEME);
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function initialWatch(): Watch {
  let codes = DEFAULT_WATCH;
  try {
    const saved = JSON.parse(readStored(LS_WATCH) ?? 'null') as unknown;
    // 空列表是用户自己清空的，要照样记住；从没存过才用默认的
    if (Array.isArray(saved) && saved.every((x) => typeof x === 'string')) codes = saved;
  } catch {
    /* 存储损坏就回退默认 */
  }
  return { codes, active: codes[0] ?? '' };
}

export default function App() {
  const [chosenView, setView] = useState(() => VIEWS.find((v) => v === readStored(LS_VIEW)) ?? 'terminal');
  const [watch, setWatch] = useState(initialWatch);
  const [scheme, setScheme] = useState<'cn' | 'western'>(() =>
    readStored(LS_SCHEME) === 'western' ? 'western' : 'cn',
  );
  const [theme, setTheme] = useState<'dark' | 'light'>(initialTheme);
  const [tab, setTab] = useState<'calendar' | 'news'>('calendar');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [articleId, setArticleId] = useState<string | null>(null);
  const [resTarget, setResTarget] = useState<{ kind: 'article' | 'report'; id: string; category?: string } | null>(null);

  const [meta, setMeta] = useState<UniverseMeta | null>(null);
  const [fetched, setFetched] = useState<KlineSnapshot | null>(null);
  /** 上一次 K 线请求是哪个品种的、为什么没取到。品种和当前的不同就是还在加载。 */
  const [settled, setSettled] = useState<{ code: string; error?: string }>({ code: '' });

  const clock = useNow();
  const { codes, active } = watch;
  // 研究页完全依赖智堡，源关着时停在那里只会看到报错
  const view: View = chosenView === 'research' && meta && !meta.sources.wisburg ? 'terminal' : chosenView;

  // 订阅 = 自选 ∪ 总览宇宙。服务端本来就 24/7 覆盖宇宙，
  // 这里把它们都订上，切到总览页时热力图立刻是满的，不用等。
  const subscribe = useMemo(() => {
    const uni = meta?.instruments.map((i) => i.code) ?? [];
    return [...new Set([...codes, ...uni])];
  }, [codes, meta]);

  // 只有终端页画图表。别的页面不报聚焦品种，服务端就把 K 线额度用来刷新总览
  const stream = useStream(subscribe, view === 'terminal' ? active : null);
  // 报价上的时刻是服务端的。本机快了或慢了，也按服务端的钟来算“多久以前”
  const now = clock + stream.clockOffset;
  /** 已经在终端页上亮过的新快讯。离开再回来不要重播滑入。 */
  const shownFresh = useRef(new Set<string>());
  useEffect(() => {
    if (view === 'terminal') return;
    for (const key of stream.freshFlash) shownFresh.current.add(key);
  }, [view, stream.freshFlash]);
  const freshFlash = new Set([...stream.freshFlash].filter((key) => !shownFresh.current.has(key)));

  // 品种清单和数据源开关只取一次；服务端刚启动时可能还没准备好，没取到就隔几秒再来
  useEffect(() => {
    const ac = new AbortController();
    let retry: number | undefined;
    const load = () => {
      api
        .universe(ac.signal)
        .then(setMeta)
        .catch(() => {
          if (!ac.signal.aborted) retry = window.setTimeout(load, META_RETRY_MS);
        });
    };
    load();
    return () => {
      ac.abort();
      clearTimeout(retry);
    };
  }, []);

  useEffect(() => writeStored(LS_WATCH, JSON.stringify(codes)), [codes]);
  useEffect(() => writeStored(LS_VIEW, view), [view]);
  useEffect(() => {
    const names: Record<View, string> = {
      terminal: '终端',
      overview: '总览',
      workbench: '主题',
      matrix: '矩阵',
      research: '研究',
    };
    document.title = `${names[view]} · 金十实时终端`;
  }, [view]);
  // 弹窗开着时按返回，只关弹窗，不离开这一页
  const overlayOpen = pickerOpen || articleId !== null || resTarget !== null;
  useEffect(() => {
    if (!overlayOpen) return;
    if (history.state?.jin10Overlay !== true) history.pushState({ jin10Overlay: true }, '');
    const onPop = () => {
      setPickerOpen(false);
      setArticleId(null);
      setResTarget(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [overlayOpen]);
  // 窄屏滚的是 #root，宽屏滚的是 .page。换页后停在上一页的位置，主报价会在屏幕外
  useEffect(() => {
    document.getElementById('root')?.scrollTo?.(0, 0);
    document.querySelector('.page')?.scrollTo?.(0, 0);
    window.scrollTo?.(0, 0);
  }, [view]);
  useEffect(() => {
    writeStored(LS_SCHEME, scheme);
    document.documentElement.dataset.scheme = scheme === 'western' ? 'western' : 'cn';
  }, [scheme]);

  useEffect(() => {
    writeStored(LS_THEME, theme);
    document.documentElement.dataset.theme = theme;
    // 移动端地址栏跟着主题走
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#eef1f6' : '#05070c');
  }, [theme]);

  // 切换品种先用 REST 抢一次首屏（服务端有缓存，通常不产生真实调用），
  // 之后交给 SSE 的 kline 推送持续更新，不再做客户端定时轮询。
  useEffect(() => {
    if (!active || view !== 'terminal') return;
    const ac = new AbortController();
    setSettled({ code: '' });
    api
      .kline(active, 100, ac.signal)
      .then((series) => {
        setFetched(toSnapshot({ ...series, code: active }));
        setSettled({ code: active });
      })
      .catch((err) => !ac.signal.aborted && setSettled({ code: active, error: noKline(err) }));
    return () => ac.abort();
  }, [active, view]);

  // 按当前品种现挑，换品种的那一刻起就不会再用到上一个品种的 K 线
  const kline = newestKline(active, [stream.kline, fetched]);
  const tick = stream.quotes.get(active);
  // 最后一根分钟线的收盘价往往比 get_quote 的快照更新，取两者里较新的那个
  const newest = kline && kline.at > (tick?.at ?? 0) ? kline.bars.at(-1) : tick?.quote;
  const decimals = useDecimals(stream.quotes, stream.kline, fetched);

  // 报价没到之前先用清单里的名字，不然名称那里只有代码。报价和推送来的清单同出一处，名字一致，所以优先
  const names = useMemo(
    () =>
      new Map([
        ...(meta?.instruments ?? []).map(({ code, label }) => [code, label] as const),
        ...stream.codes.map(({ code, name }) => [code, name] as const),
      ]),
    [meta, stream.codes],
  );

  const pick = useCallback((code: string) => setWatch((w) => openCode(w, code)), []);
  const toggle = useCallback((code: string) => setWatch((w) => toggleCode(w, code)), []);

  /** 从总览点进某个品种 → 加进自选并跳回终端页 */
  const pickFromOverview = useCallback(
    (code: string) => {
      pick(code);
      setView('terminal');
    },
    [pick],
  );

  const banner = notice(stream);

  const closeOverlays = () => {
    const pushed = history.state?.jin10Overlay === true;
    setPickerOpen(false);
    setArticleId(null);
    setResTarget(null);
    // 返回键自己已经把这条历史弹掉了，不要再退一页
    if (pushed) history.back();
  };

  return (
    <div className="app" onFocus={reveal}>
      <div className="topbar">
        <Header
          conn={stream.conn === 'live' && stream.upstream?.mcp === 'connecting' ? 'connecting' : stream.conn}
          paused={stream.upstream?.mcp === 'down'}
          quota={stream.quota}
          now={now}
          scheme={scheme}
          onScheme={() => setScheme((s) => (s === 'cn' ? 'western' : 'cn'))}
          theme={theme}
          onTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          onOpenCodes={() => setPickerOpen(true)}
          showCodes={view === 'terminal'}
          wisburgOn={meta?.sources.wisburg ?? false}
          demo={meta?.sources.demo ?? false}
        />
        {/* 外层一直在，里面的字换了读屏才会念 */}
        <div role="status" aria-live="polite">
          {banner && (
            <div className="connection-banner">
              <b>{banner.title}</b>
              {banner.text && <span>{banner.text}</span>}
            </div>
          )}
        </div>
      </div>

      <div className="shell">
        <Sidebar view={view} onView={setView} wisburgOn={meta?.sources.wisburg ?? false} />

        <ErrorBoundary key={view} onRetry={closeOverlays}>
          {view === 'terminal' && (
            <main className="grid">
              <h1 className="sr-only">终端</h1>
              <div className="col">
                <Watchlist
                  codes={codes}
                  names={names}
                  quotes={stream.quotes}
                  decimals={decimals}
                  meta={meta}
                  coverage={stream.coverage ?? meta?.coverage}
                  active={active}
                  now={now}
                  onPick={pick}
                  onRemove={toggle}
                />
              </div>

              <div className="col">
                <section className="panel" style={{ flex: '1 1 58%' }}>
                  <Hero code={active} name={names.get(active)} tick={tick} now={now} digits={decimals.get(active)} />
                  <Chart
                    code={active}
                    bars={kline?.bars ?? NO_BARS}
                    now={now}
                    livePrice={newest && Number(newest.close)}
                    digits={decimals.get(active)}
                    scheme={scheme}
                    theme={theme}
                    loading={active !== '' && settled.code !== active}
                    error={settled.code === active ? settled.error : undefined}
                  />
                </section>

                <section className="panel" style={{ flex: '1 1 42%' }}>
                  <div className="panel-head">
                    <div className="tabs" role="group" aria-label="切换日历和资讯">
                      {(['calendar', 'news'] as const).map((key) => (
                        <button
                          key={key}
                          type="button"
                          className={`tab${tab === key ? ' on' : ''}`}
                          aria-pressed={tab === key}
                          onClick={() => setTab(key)}
                        >
                          {key === 'calendar' ? '财经日历' : '深度资讯'}
                        </button>
                      ))}
                    </div>
                    <span className="panel-sub">
                      {tab === 'calendar'
                        ? stream.calendar && `本周 ${stream.calendar.length} 项`
                        : stream.news.length > 0 && `${stream.news.length} 篇`}
                    </span>
                  </div>
                  {tab === 'calendar' ? (
                    <CalendarPanel events={stream.calendar} now={now} />
                  ) : (
                    <NewsPanel live={stream.news} gaps={stream.gaps.news} onOpen={setArticleId} />
                  )}
                </section>
              </div>

              <div className="col">
                <FlashFeed live={stream.flashes} fresh={freshFlash} gaps={stream.gaps.flash} now={now} />
              </div>
            </main>
          )}

          {view === 'overview' && (
            <main className="page">
              <Overview
                meta={meta}
                coverage={stream.coverage}
                quotes={stream.quotes}
                decimals={decimals}
                now={now}
                onPick={pickFromOverview}
              />
            </main>
          )}

          {view === 'workbench' && (
            <main className="page page-flush">
              <Workbench
                now={now}
                quotes={stream.quotes}
                onOpenWisburg={setResTarget}
                onOpenJin10News={setArticleId}
                onPickCode={pickFromOverview}
              />
            </main>
          )}

          {view === 'research' && (
            <main className="page">
              {meta ? <Research onOpen={setResTarget} /> : <div className="empty">正在确认研究源是否开启…</div>}
            </main>
          )}

          {view === 'matrix' && (
            <main className="page">
              <ResearchMatrix />
            </main>
          )}

          {pickerOpen && (
            <CodePicker codes={stream.codes} selected={codes} onToggle={toggle} onClose={closeOverlays} />
          )}
          {articleId && <ArticleModal id={articleId} onClose={closeOverlays} />}
          {resTarget && <ResearchModal target={resTarget} onClose={closeOverlays} />}
        </ErrorBoundary>
      </div>
    </div>
  );
}
