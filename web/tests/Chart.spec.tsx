import { render, screen } from '@testing-library/react';
import { StrictMode, type ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chart } from '../src/components/Chart';
import { LOOKS, contrast } from './contrast';
import { charts } from './fakeCharts';
import { NOW, bars } from './support';

vi.mock('lightweight-charts', () => import('./fakeCharts'));

type Props = ComponentProps<typeof Chart>;

const base: Props = { code: 'XAUUSD', bars: [], now: NOW, scheme: 'cn', theme: 'dark', loading: false };
const chart = () => charts.at(-1)!;

describe('K 线图', () => {
  beforeEach(() => {
    charts.length = 0;
  });

  it('换到没有数据的品种时清空旧蜡烛，新品种的实时价也不会画到旧蜡烛上', () => {
    const view = render(<Chart {...base} bars={bars('4020', '4026.47')} livePrice={4026.47} />);
    expect(chart().candle.data).toHaveLength(2);

    view.rerender(<Chart {...base} code="EURUSD" bars={[]} livePrice={1.1399} />);
    expect(chart().candle.data).toEqual([]);
    expect(chart().volume.data).toEqual([]);
    expect(screen.getByText('暂无 K 线数据')).toBeTruthy();

    view.rerender(<Chart {...base} code="EURUSD" bars={[]} livePrice={1.1401} />);
    expect(chart().candle.data).toEqual([]);
  });

  it('只在换品种后的第一份数据到来时铺满，后续推送保留用户的缩放', () => {
    const view = render(<Chart {...base} bars={bars('1', '2')} />);
    expect(chart().fits).toBe(1);

    view.rerender(<Chart {...base} bars={bars('1', '2', '3')} />);
    view.rerender(<Chart {...base} bars={bars('2', '3', '4')} />);
    expect(chart().fits).toBe(1);

    view.rerender(<Chart {...base} code="EURUSD" bars={bars('1.13', '1.14')} />);
    expect(chart().fits).toBe(2);
  });

  it.each([
    ['手机转成横屏', 750],
    ['窗口缩窄', 120],
  ])('%s后仍铺满；用户自己放大过的，看的还是原来那一段', (_, width) => {
    render(<Chart {...base} bars={bars('1', '2', '3', '4')} />);
    const whole = { ...chart().visible };
    expect(whole).toEqual({ from: 0, to: 6 });
    chart().resize(width);
    expect(chart().visible).toEqual(whole);

    chart().visible = { from: 1, to: 3 };
    chart().resize(300);
    expect(chart().visible).toEqual({ from: 1, to: 3 });
    expect(chart().fits).toBe(1);
  });

  it('切换主题或涨跌配色不会重置缩放，也不会丢掉已经画上去的实时价', () => {
    const data = bars('10', '20');
    const view = render(<Chart {...base} bars={data} />);
    view.rerender(<Chart {...base} bars={data} livePrice={22} />);
    const volumeColor = chart().volume.data[0]!.color;

    view.rerender(<Chart {...base} bars={data} livePrice={22} theme="light" scheme="western" />);
    expect(chart().fits).toBe(1);
    expect(chart().candle.data.at(-1)!.close).toBe(22);
    expect(chart().volume.data[0]!.color).not.toBe(volumeColor);
  });

  it.each(LOOKS)('蜡烛、成交量柱和现价线对底色都有 3:1（$theme / $scheme）', (look) => {
    const [rise, fall] = bars('10', '15');
    render(<Chart {...base} {...look} bars={[rise!, { ...fall!, open: '20' }]} />);
    const { upColor, downColor, priceLineColor } = chart().candle.options as Record<string, string>;
    const columns = chart().volume.data.map((d) => d.color!);
    expect(new Set(columns).size).toBe(2);
    for (const color of [upColor!, downColor!, priceLineColor!, ...columns]) {
      expect(contrast(look, color, 'var(--panel)')).toBeGreaterThanOrEqual(3);
    }
  });

  it('图上留着图表库的标志（许可要求）；它不包在图片里，读屏才碰得到，图自己也有名字', () => {
    render(<Chart {...base} bars={bars('1')} />);
    const logo = screen.getByRole<HTMLAnchorElement>('link', { name: 'Charting by TradingView' });
    expect(logo.href).toBe('https://www.tradingview.com/');
    expect(logo.closest('[role="img"]')).toBeNull();
    expect(screen.getByRole('img', { name: 'XAUUSD 分钟 K 线图' })).toBeTruthy();
  });

  it('坐标文字夜间够亮、日间够暗，图表库才会给标志挑对深浅；切换日夜也跟着换', () => {
    // 它拿坐标文字的灰度和 160 比，更亮的才当成深色底
    const gray = () => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(chart().options.layout!.textColor!.slice(i, i + 2), 16));
      return 0.199 * r! + 0.687 * g! + 0.114 * b!;
    };
    const view = render(<Chart {...base} theme="dark" />);
    expect(gray()).toBeGreaterThan(160);
    view.rerender(<Chart {...base} theme="light" />);
    expect(gray()).toBeLessThan(160);
    view.rerender(<Chart {...base} theme="dark" />);
    expect(gray()).toBeGreaterThan(160);
  });

  it.each([
    ['EURUSD', ['1.13990', '1.14010'], 5],
    ['USDJPY', ['163.569', '163.6'], 3],
    ['XAUUSD', ['4026.47', '4027'], 2],
    ['DJI', ['45112', '45120'], 2],
  ])('%s 的坐标轴精度跟着报价走', (code, closes, precision) => {
    render(<Chart {...base} code={code} bars={bars(...closes)} />);
    expect(chart().candle.options.priceFormat).toEqual({
      type: 'price',
      precision,
      minMove: Number(`1e-${precision}`),
    });
  });

  it('小数位和主报价共用一个数；报价多出一位时坐标轴跟着变，最后一根仍停在实时价', () => {
    const data = bars('1.1398', '1.1399');
    const view = render(<Chart {...base} code="EURUSD" bars={data} digits={4} livePrice={1.14} />);
    view.rerender(<Chart {...base} code="EURUSD" bars={data} digits={5} livePrice={1.14} />);
    expect(chart().candle.options.priceFormat).toMatchObject({ precision: 5 });
    expect(chart().candle.data.at(-1)!.close).toBe(1.14);
  });

  it('实时价推动最后一根蜡烛，并撑开它的高低点', () => {
    const data = bars('100', '101');
    const view = render(<Chart {...base} bars={data} />);
    view.rerender(<Chart {...base} bars={data} livePrice={103} />);
    expect(chart().candle.data.at(-1)).toMatchObject({ open: 101, high: 103, low: 101, close: 103 });

    view.rerender(<Chart {...base} bars={data} livePrice={99} />);
    expect(chart().candle.data).toHaveLength(2);
    expect(chart().candle.data.at(-1)).toMatchObject({ low: 99, close: 99 });
  });

  it('换上新的 K 线后，最后一根仍停在更新的实时价上', () => {
    const view = render(<Chart {...base} bars={bars('100', '101')} livePrice={103} />);
    view.rerender(<Chart {...base} bars={bars('100', '102')} livePrice={103} />);
    expect(chart().candle.data.at(-1)!.close).toBe(103);
  });

  describe('最后一根早就走完了，图没跟上', () => {
    const at = (seconds: number) => NOW + 60_000 + seconds * 1000;
    const data = bars('100', '101');
    const last = () => chart().candle.data.at(-1);
    const note = () => document.querySelector('.chart-note')?.textContent;

    it('实时价不再画进去，画过的也换回上游给的，并写明图到几点为止；有新的一根就接着走', () => {
      const view = render(<Chart {...base} bars={data} livePrice={103} now={at(180)} />);
      expect(last()).toMatchObject({ open: 101, high: 103, low: 101, close: 103 });
      expect(note()).toBeUndefined();

      view.rerender(<Chart {...base} bars={data} livePrice={103} now={at(181)} />);
      expect(last()).toMatchObject({ open: 101, high: 101, low: 101, close: 101 });
      expect(note()).toBe('图表截至 12:00');
      view.rerender(<Chart {...base} bars={data} livePrice={90} now={at(240)} />);
      expect(last()).toMatchObject({ open: 101, high: 101, low: 101, close: 101 });

      const next = [...data, { ...data[1]!, time: NOW / 1000 + 240 }];
      view.rerender(<Chart {...base} bars={next} livePrice={90} now={at(240)} />);
      expect(last()).toMatchObject({ high: 101, low: 90, close: 90 });
      expect(note()).toBeUndefined();
    });

    it('不是今天的带上日期；一根都没有时不写', () => {
      const view = render(<Chart {...base} bars={data} now={NOW + 86_400_000} />);
      expect(note()).toBe('图表截至 07/23 12:00');
      view.rerender(<Chart {...base} bars={[]} now={NOW + 86_400_000} />);
      expect(note()).toBeUndefined();
    });
  });

  it('严格模式下图表会建两次，留下来的那张同样要铺满', () => {
    render(
      <StrictMode>
        <Chart {...base} bars={bars('1', '2')} />
      </StrictMode>,
    );
    expect(charts).toHaveLength(2);
    expect(chart().fits).toBe(1);
  });

  it('竖着滑图表时把页面带走，左右拖仍然交给图表', () => {
    render(<Chart {...base} bars={bars('1', '2')} />);
    expect(chart().options.handleScroll).toEqual({ vertTouchDrag: false });
  });

  it('时间轴整体平移八小时，直接显示北京时间', () => {
    render(<Chart {...base} bars={bars('1')} />);
    const shown = new Date(chart().candle.data[0]!.time * 1000).toISOString();
    expect(new Date(NOW).toISOString()).toBe('2026-07-23T04:00:00.000Z');
    expect(shown).toBe('2026-07-23T12:00:00.000Z');
  });

  it('加载中和没有数据给出不同提示，卸载时销毁图表', () => {
    const view = render(<Chart {...base} loading />);
    expect(screen.getByText('加载 K 线…')).toBeTruthy();
    view.unmount();
    expect(chart().removed).toBe(true);
  });
});
