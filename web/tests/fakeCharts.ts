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

export class FakeChart {
  candle = new FakeSeries();
  volume = new FakeSeries();
  /** 铺满全图的次数：每多一次，用户自己的缩放就被冲掉一次。 */
  fits = 0;
  removed = false;

  addSeries(kind: string, options?: Record<string, unknown>): FakeSeries {
    const series = new FakeSeries(options);
    if (kind === CandlestickSeries) this.candle = series;
    else this.volume = series;
    return series;
  }

  applyOptions(): void {}

  priceScale() {
    return { applyOptions: () => undefined };
  }

  timeScale() {
    return {
      fitContent: () => {
        this.fits += 1;
      },
    };
  }

  remove(): void {
    this.removed = true;
  }
}

export const charts: FakeChart[] = [];

export const CandlestickSeries = 'Candlestick';
export const HistogramSeries = 'Histogram';
export const ColorType = { Solid: 'solid' };
export const CrosshairMode = { Normal: 0 };
export const LineStyle = { Dotted: 1, Dashed: 2 };

export function createChart(): FakeChart {
  const chart = new FakeChart();
  charts.push(chart);
  return chart;
}
