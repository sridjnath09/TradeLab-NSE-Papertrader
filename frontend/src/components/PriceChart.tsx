import { useEffect, useRef } from "react";
import {
  createChart, CrosshairMode, LineStyle, type IChartApi, type ISeriesApi, type IPriceLine, type SeriesType, type Time,
} from "lightweight-charts";
import type { Analysis, ChartData } from "../lib/types";

export type Mark = { price: number; color: string; title: string };
export type Overlays = { ema: boolean; st: boolean; levels: boolean; plan: boolean };
export type ChartType = "candles" | "hollow" | "heikin" | "bars" | "line" | "area";
export const CHART_TYPES: [ChartType, string][] = [
  ["candles", "Candles"], ["hollow", "Hollow candles"], ["heikin", "Heikin Ashi"], ["bars", "OHLC bars"], ["line", "Line"], ["area", "Area"],
];

type Bar = ChartData["candles"][number];

const cssColor = (name: string, a = 1) => {
  const v = getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim().split(" ").join(",");
  return `rgba(${v},${a})`;
};

/** Heikin Ashi from regular candles. With `prev` (the previous HA bar) it computes just one bar (live updates). */
function heikin(bars: Bar[], prev?: Bar): Bar[] {
  const out: Bar[] = [];
  let p = prev;
  for (const b of bars) {
    const close = (b.open + b.high + b.low + b.close) / 4;
    const open = p ? (p.open + p.close) / 2 : (b.open + b.close) / 2;
    const ha = { time: b.time, open, close, high: Math.max(b.high, open, close), low: Math.min(b.low, open, close) };
    out.push(ha);
    p = ha;
  }
  return out;
}

/** Candles (or Heikin Ashi / bars / line / area) + volume + EMA 20/50/200 + Supertrend, with support/resistance,
 *  plan and position lines. `live` (latest traded price) moves the last bar in real time. */
export function PriceChart({ data, analysis, marks, overlays, live, dark, type = "candles" }: {
  data: ChartData; analysis: Analysis | null; marks: Mark[]; overlays: Overlays; live?: number; dark: boolean; type?: ChartType;
}) {
  const box = useRef<HTMLDivElement>(null);
  const main = useRef<ISeriesApi<SeriesType>>();
  const lines = useRef<IPriceLine[]>([]);
  const ltpLine = useRef<IPriceLine>();
  const last = useRef<Bar>();         // last real candle
  const prevHa = useRef<Bar>();       // Heikin Ashi bar before the last one

  useEffect(() => {
    if (!box.current) return;
    const up = cssColor("up"), down = cssColor("down");
    const c: IChartApi = createChart(box.current, {
      autoSize: true,
      layout: { background: { color: "transparent" }, textColor: cssColor("muted"), fontFamily: "Inter, system-ui", fontSize: 11 },
      grid: { vertLines: { color: cssColor("line", 0.5) }, horzLines: { color: cssColor("line", 0.5) } },
      rightPriceScale: { borderColor: cssColor("line"), scaleMargins: { top: 0.08, bottom: data.volume.length ? 0.22 : 0.06 } },
      timeScale: { borderColor: cssColor("line"), timeVisible: !data.daily, secondsVisible: false, rightOffset: 6 },
      crosshair: { mode: CrosshairMode.Normal },
      localization: { priceFormatter: (p: number) => p.toLocaleString("en-IN", { maximumFractionDigits: 2 }) },
    });
    const bars = data.candles;
    const n = bars.length;
    let s: ISeriesApi<SeriesType>;
    if (type === "line" || type === "area") {
      s = type === "line"
        ? c.addLineSeries({ color: cssColor("accent"), lineWidth: 2, priceLineColor: cssColor("accent") })
        : c.addAreaSeries({ lineColor: cssColor("accent"), lineWidth: 2, topColor: cssColor("accent", 0.28), bottomColor: cssColor("accent", 0.02), priceLineColor: cssColor("accent") });
      s.setData(bars.map((b) => ({ time: b.time as Time, value: b.close })));
    } else if (type === "bars") {
      s = c.addBarSeries({ upColor: up, downColor: down, thinBars: false, priceLineColor: cssColor("accent") });
      s.setData(bars as never);
    } else {
      const hollow = type === "hollow";
      s = c.addCandlestickSeries({
        upColor: hollow ? "rgba(0,0,0,0)" : up, downColor: down, borderUpColor: up, borderDownColor: down,
        wickUpColor: up, wickDownColor: down, priceLineColor: cssColor("accent"),
        // Heikin Ashi prices are averages: hide them on the axis and show the real last price instead
        lastValueVisible: type !== "heikin", priceLineVisible: type !== "heikin",
      });
      if (type === "heikin") {
        const ha = heikin(bars);
        s.setData(ha as never);
        prevHa.current = ha[n - 2];
        if (n) ltpLine.current = s.createPriceLine({ price: bars[n - 1].close, color: cssColor("accent"), title: "LTP", lineStyle: LineStyle.Dotted, lineWidth: 1, axisLabelVisible: true });
      } else {
        s.setData(bars as never);
      }
    }
    if (data.volume.length) {
      const vs = c.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
      c.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      vs.setData(data.volume.map((v) => ({ time: v.time as Time, value: v.value, color: v.up ? cssColor("up", 0.35) : cssColor("down", 0.35) })));
    }
    if (overlays.ema) {
      const ema: [string, string][] = [["ema20", "#f59e0b"], ["ema50", "#3b82f6"], ["ema200", "#a855f7"]];
      for (const [k, col] of ema) {
        if (!data.lines[k]?.length) continue;
        const l = c.addLineSeries({ color: col, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        l.setData(data.lines[k] as never);
      }
    }
    if (overlays.st && data.lines.st?.length) {
      for (const [d, col] of [[1, up], [-1, down]] as const) {
        const l = c.addLineSeries({ color: col, lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
        l.setData(data.lines.st.map((p) => (p.dir === d ? { time: p.time, value: p.value } : { time: p.time })) as never);
      }
    }
    c.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - (data.daily ? 140 : 160)), to: n + 4 });
    main.current = s;
    last.current = n ? { ...bars[n - 1] } : undefined;
    return () => { c.remove(); main.current = undefined; lines.current = []; ltpLine.current = undefined; };
    // theme switch rebuilds so the colours follow
  }, [data, overlays.ema, overlays.st, dark, type]);

  // price lines: levels, plan, your position
  useEffect(() => {
    const s = main.current;
    if (!s) return;
    lines.current.forEach((l) => s.removePriceLine(l));
    lines.current = [];
    const add = (price: number, color: string, title: string, style: LineStyle, width = 1) =>
      lines.current.push(s.createPriceLine({ price, color, title, lineStyle: style, lineWidth: width as 1, axisLabelVisible: true }));
    if (analysis && overlays.levels) {
      analysis.levels.supports.forEach((l) => add(l.price, cssColor("up", 0.8), "S", LineStyle.Dotted));
      analysis.levels.resistances.forEach((l) => add(l.price, cssColor("down", 0.8), "R", LineStyle.Dotted));
    }
    if (analysis && overlays.plan) {
      const p = analysis.plan;
      add(p.entry, cssColor("buy"), "Entry", LineStyle.Solid, 2);
      add(p.sl, cssColor("down"), "Stop", LineStyle.Solid, 2);
      p.targets.forEach((t, i) => add(t, cssColor("up"), `T${i + 1}`, LineStyle.Solid));
    }
    marks.forEach((m) => add(m.price, m.color, m.title, LineStyle.LargeDashed, 2));
  }, [data, analysis, marks, overlays.levels, overlays.plan, dark, type]);

  // live tick: move the last bar
  useEffect(() => {
    const s = main.current, b = last.current;
    if (!s || !b || !live) return;
    b.close = live; b.high = Math.max(b.high, live); b.low = Math.min(b.low, live);
    if (type === "line" || type === "area") s.update({ time: b.time as Time, value: live } as never);
    else if (type === "heikin") {
      s.update(heikin([b], prevHa.current)[0] as never);
      ltpLine.current?.applyOptions({ price: live });
    } else s.update(b as never);
  }, [live, type]);

  return <div ref={box} className="h-full w-full" />;
}
