import { useEffect, useRef } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { KlineBar } from '../types';
import { bjDate, bjHM } from '../lib/format';
import { priceDecimals } from '../lib/kline';

/** lightweight-charts 按 UTC 渲染时间轴，整体平移 8 小时即可显示北京时间。 */
const BJ_SHIFT = 8 * 3600;

/** 最后一根走完超过这么久还没有下一根，就是图没跟上：次数用完、一时取不到，或者休市。 */
const LATE_MS = 3 * 60_000;

interface Props {
  code: string;
  bars: KlineBar[];
  now: number;
  /** 最新成交价：在两次 K 线拉取之间用它顶住最后一根蜡烛，图表才跟着报价一起跳。 */
  livePrice?: number;
  /** 坐标轴小数位，和上面的主报价共用一个数；不传就只看 K 线。 */
  digits?: number;
  scheme: 'cn' | 'western';
  theme: 'dark' | 'light';
  loading: boolean;
  /** 没取到的原因。没有原因的空，才是真的没有数据。 */
  error?: string;
}

/** 图表由 canvas 绘制，拿不到 CSS 变量，只能把主题色显式读出来传进去。 */
function chartPalette(theme: 'dark' | 'light') {
  return theme === 'light'
    ? {
        text: '#5a6376',
        grid: 'rgba(12,20,40,0.07)',
        border: 'rgba(12,20,40,0.16)',
        cross: 'rgba(168,106,6,0.88)',
        crossLabel: '#7f4f04',
        priceLine: 'rgba(127,79,4,0.75)',
      }
    : {
        text: '#98a1b5',
        grid: 'rgba(255,255,255,0.055)',
        border: 'rgba(255,255,255,0.12)',
        cross: 'rgba(255,196,92,0.5)',
        crossLabel: '#8a6a20',
        priceLine: 'rgba(245,181,68,0.55)',
      };
}

export function Chart({ code, bars, now, livePrice, digits, scheme, theme, loading, error }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  /** 已经铺满过一次的品种。同一品种之后的推送不再动视野，用户自己缩放的范围才留得住。 */
  const fittedRef = useRef<string | null>(null);

  const strong = theme === 'light';
  const up = scheme === 'cn' ? (strong ? '#d81e3c' : '#ff5c72') : strong ? '#057a53' : '#19cb96';
  const down = scheme === 'cn' ? (strong ? '#057a53' : '#19cb96') : strong ? '#d81e3c' : '#ff5c72';

  // 建图只做一次；主题/配色变化通过 applyOptions 热更新，不重建实例
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const p = chartPalette(theme);

    const chart = createChart(host, {
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: p.text,
        fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
        fontSize: 11,
        // 图表库的许可要求页面上有指向 tradingview.com 的链接，它自带的标志就是，别关
        attributionLogo: true,
      },
      grid: {
        vertLines: { color: p.grid },
        horzLines: { color: p.grid },
      },
      rightPriceScale: {
        borderColor: p.border,
        scaleMargins: { top: 0.08, bottom: 0.26 },
      },
      timeScale: {
        borderColor: p.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 3,
        // 手机转向、拉大窗口时按比例缩放，看的还是同一段时间；默认是每根的宽度不变，图会缩在右边一截
        lockVisibleTimeRangeOnResize: true,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: p.cross, width: 1, style: LineStyle.Dashed, labelBackgroundColor: p.crossLabel },
        horzLine: { color: p.cross, width: 1, style: LineStyle.Dashed, labelBackgroundColor: p.crossLabel },
      },
      handleScale: { axisPressedMouseMove: { price: false } },
      // 竖着滑要把页面带走。图自己只接左右拖，不然手指按在图上整页都滑不动
      handleScroll: { vertTouchDrag: false },
      autoSize: true,
    });

    const candle = chart.addSeries(CandlestickSeries, {
      upColor: up,
      downColor: down,
      borderUpColor: up,
      borderDownColor: down,
      wickUpColor: up,
      wickDownColor: down,
      priceLineColor: p.priceLine,
      priceLineStyle: LineStyle.Dotted,
    });

    const vol = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'vol',
      priceLineVisible: false,
      lastValueVisible: false,
    });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    chartRef.current = chart;
    candleRef.current = candle;
    volRef.current = vol;

    return () => {
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      volRef.current = null;
      fittedRef.current = null;
    };
  }, []);

  // 涨跌配色切换
  useEffect(() => {
    candleRef.current?.applyOptions({
      upColor: up,
      downColor: down,
      borderUpColor: up,
      borderDownColor: down,
      wickUpColor: up,
      wickDownColor: down,
    });
  }, [up, down]);

  // 日/夜主题切换
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const p = chartPalette(theme);
    chart.applyOptions({
      layout: { textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      rightPriceScale: { borderColor: p.border },
      timeScale: { borderColor: p.border },
      crosshair: {
        vertLine: { color: p.cross, labelBackgroundColor: p.crossLabel },
        horzLine: { color: p.cross, labelBackgroundColor: p.crossLabel },
      },
    });
    candleRef.current?.applyOptions({ priceLineColor: p.priceLine });
  }, [theme]);

  const precision = digits ?? priceDecimals(bars);
  useEffect(() => {
    candleRef.current?.applyOptions({ priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } });
  }, [precision]);

  // 蜡烛。没有数据也要装进去：换到取不到 K 线的品种时，得把上一个品种的图清掉
  useEffect(() => {
    const candle = candleRef.current;
    if (!candle) return;
    candle.setData(
      bars.map((b) => ({
        time: (b.time + BJ_SHIFT) as UTCTimestamp,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
      })),
    );
    if (bars.length && fittedRef.current !== code) {
      fittedRef.current = code;
      chartRef.current?.timeScale().fitContent();
    }
  }, [bars, code]);

  // 成交量柱的颜色写在数据里，换配色要重装；和蜡烛分开，换主题才不会动到蜡烛
  useEffect(() => {
    volRef.current?.setData(
      bars.map((b) => ({
        time: (b.time + BJ_SHIFT) as UTCTimestamp,
        value: b.volume,
        // b3 是 70% 不透明：再淡，柱子对底色就不到 3:1
        color: Number(b.close) >= Number(b.open) ? `${up}b3` : `${down}b3`,
      })),
    );
  }, [bars, up, down]);

  const last = bars.at(-1);
  const late = last !== undefined && now - (last.time + 60) * 1000 > LATE_MS;

  // 实时价推动最后一根蜡烛。它早就走完了就不再往里画，不然四十分钟的涨跌全挤在这一根上；画过的也换回上游给的
  useEffect(() => {
    if (!last) return;
    const price = !late && livePrice && Number.isFinite(livePrice) ? livePrice : Number(last.close);
    candleRef.current?.update({
      time: (last.time + BJ_SHIFT) as UTCTimestamp,
      open: Number(last.open),
      high: Math.max(Number(last.high), price),
      low: Math.min(Number(last.low), price),
      close: price,
    });
  }, [bars, livePrice, late]);

  return (
    <div className="chart-wrap">
      {/* 名字写在旁边：图里有个链接（图表库的标志），整块当成图片，读屏就进不去了 */}
      <span className="sr-only" role="img" aria-label={`${code} 分钟 K 线图`} />
      <div className="chart-host" ref={hostRef} />
      {late && (
        <div className="chart-note">
          图表截至 {bjDate(last.time * 1000) !== bjDate(now) && `${bjDate(last.time * 1000)} `}
          {bjHM(last.time * 1000)}
        </div>
      )}
      {!bars.length && <div className="chart-empty">{loading ? '加载 K 线…' : (error ?? '暂无 K 线数据')}</div>}
    </div>
  );
}
