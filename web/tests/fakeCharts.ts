/**
 * lightweight-charts 画在 canvas 上，jsdom 没有画布。
 * 这里顶替整个模块，只记住“此刻图上有什么”，用例据此判断组件交给图表库的内容对不对。
 */
export interface FakePoint {
  time: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  value?: number;
  color?: string;
}

export class FakeSeries {
  data: FakePoint[] = [];
  options: Record<string, unknown>;

  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
  }

  setData(data: FakePoint[]): void {
    this.data = [...data];
  }

  /** 和真库一致：同一时刻覆盖最后一根，更晚的追加，更早的直接报错。 */
  update(point: FakePoint): void {
    const last = this.data.at(-1);
    if (last && point.time < last.time) throw new Error('Cannot update oldest data');
    this.data = last?.time === point.time ? [...this.data.slice(0, -1), point] : [...this.data, point];
  }

  applyOptions(options: Record<string, unknown>): void {
    Object.assign(this.options, options);
  }
}

interface ChartOptions {
  [key: string]: unknown;
  layout?: { attributionLogo?: boolean; textColor?: string };
  timeScale?: { rightOffset?: number; lockVisibleTimeRangeOnResize?: boolean };
}

/** applyOptions 只带要改的那几项，没提到的保持原样。 */
function merge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    const old = target[key];
    if (old && value && typeof old === 'object' && typeof value === 'object') {
      merge(old as Record<string, unknown>, value as Record<string, unknown>);
    } else target[key] = value;
  }
}

export class FakeChart {
  candle = new FakeSeries();
  volume = new FakeSeries();
  options: ChartOptions = {};
  /** 铺满全图的次数：每多一次，用户自己的缩放就被冲掉一次。 */
  fits = 0;
  removed = false;
  /** 图上自带的那个标志。 */
  logo?: HTMLAnchorElement;
  width = 300;
  /** 看得到第几根到第几根。 */
  visible = { from: 0, to: 0 };

  constructor(options: ChartOptions = {}) {
    merge(this.options, options);
  }

  addSeries(kind: string, options?: Record<string, unknown>): FakeSeries {
    const series = new FakeSeries(options);
    if (kind === CandlestickSeries) this.candle = series;
    else this.volume = series;
    return series;
  }

  applyOptions(options: ChartOptions): void {
    merge(this.options, options);
  }

  /** 和真库一致：默认每根的宽度不变、右边对齐；锁住时间段才按比例缩放。 */
  resize(width: number): void {
    const { from, to } = this.visible;
    if (!this.options.timeScale?.lockVisibleTimeRangeOnResize) this.visible.from = to - ((to - from) * width) / this.width;
    this.width = width;
  }

  priceScale() {
    return { applyOptions: () => undefined };
  }

  timeScale() {
    return {
      fitContent: () => {
        this.fits += 1;
        this.visible = { from: 0, to: this.candle.data.length - 1 + (this.options.timeScale?.rightOffset ?? 0) };
      },
    };
  }

  remove(): void {
    this.removed = true;
    this.logo?.remove();
  }
}

export const charts: FakeChart[] = [];

export const CandlestickSeries = 'Candlestick';
export const HistogramSeries = 'Histogram';
export const ColorType = { Solid: 'solid' };
export const CrosshairMode = { Normal: 0 };
export const LineStyle = { Dotted: 1, Dashed: 2 };

export function createChart(host: HTMLElement, options?: ChartOptions): FakeChart {
  const chart = new FakeChart(options);
  // 和真库一样：没关掉的话，画布上压着一个指向官网的标志
  if (options?.layout?.attributionLogo !== false) {
    chart.logo = Object.assign(document.createElement('a'), {
      id: 'tv-attr-logo',
      href: 'https://www.tradingview.com/',
      title: 'Charting by TradingView',
    });
    host.append(chart.logo);
  }
  charts.push(chart);
  return chart;
}
