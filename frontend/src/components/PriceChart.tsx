import { useEffect, useRef } from "react";
import {
  createChart, CrosshairMode, LineStyle, type IChartApi, type ISeriesApi, type IPriceLine, type SeriesType, type Time,
} from "lightweight-charts";
import type { Analysis, ChartData } from "../lib/types";

export type Mark = { price: number; color: string; title: string; style?: "dashed" | "dotted" | "solid"; width?: number };
export type Overlays = { ema: boolean; st: boolean; levels: boolean; plan: boolean };
export type OIProfile = { strike: number; ce: number; pe: number }[];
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
export function PriceChart({ data, analysis, marks, overlays, live, dark, type = "candles", profile }: {
  data: ChartData; analysis: Analysis | null; marks: Mark[]; overlays: Overlays; live?: number; dark: boolean; type?: ChartType;
  profile?: OIProfile;
}) {
  const box = useRef<HTMLDivElement>(null);
  const main = useRef<ISeriesApi<SeriesType>>();
  const lines = useRef<IPriceLine[]>([]);
  const ltpLine = useRef<IPriceLine>();
  const last = useRef<Bar>();         // last real candle
  const prevHa = useRef<Bar>();       // Heikin Ashi bar before the last one
  const chartRef = useRef<IChartApi>();
  const cv = useRef<HTMLCanvasElement>(null);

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
    chartRef.current = c;
    last.current = n ? { ...bars[n - 1] } : undefined;
    return () => { c.remove(); chartRef.current = undefined; main.current = undefined; lines.current = []; ltpLine.current = undefined; };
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
    const STYLE = { dashed: LineStyle.LargeDashed, dotted: LineStyle.Dotted, solid: LineStyle.Solid };
    marks.forEach((m) => add(m.price, m.color, m.title, STYLE[m.style || "dashed"], m.width ?? 2));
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

  // option OI profile: light bars at each strike, growing left from the price axis (calls above the strike, puts below)
  useEffect(() => {
    const cvs = cv.current;
    const ctx = cvs?.getContext("2d");
    if (!cvs || !ctx) return;
    ctx.clearRect(0, 0, cvs.width, cvs.height);
    if (!profile?.length) return;
    const callFill = cssColor("down", dark ? 0.34 : 0.24), putFill = cssColor("up", dark ? 0.34 : 0.24);
    const callText = cssColor("down", 0.95), putText = cssColor("up", 0.95);
    const max = Math.max(1, ...profile.flatMap((p) => [p.ce, p.pe]));
    const topCe = profile.reduce((a, p) => (p.ce > a.ce ? p : a), profile[0]);
    const topPe = profile.reduce((a, p) => (p.pe > a.pe ? p : a), profile[0]);
    const fmt = (n: number) => (n >= 1e7 ? `${(n / 1e7).toFixed(1)} Cr` : n >= 1e5 ? `${(n / 1e5).toFixed(1)} L` : `${Math.round(n / 1e3)} K`);
    let raf = 0, sig = "";
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = chartRef.current, s = main.current, el = box.current;
      if (!c || !s || !el) return;
      const w = el.clientWidth, h = el.clientHeight, scaleW = c.priceScale("right").width();
      const ys = profile.map((p) => s.priceToCoordinate(p.strike));
      const key = `${w}x${h}|${scaleW}|${ys.join(",")}`;
      if (key === sig) return;                       // only redraw when the chart moved
      sig = key;
      const dpr = window.devicePixelRatio || 1;
      if (cvs.width !== Math.round(w * dpr) || cvs.height !== Math.round(h * dpr)) {
        cvs.width = Math.round(w * dpr); cvs.height = Math.round(h * dpr);
        cvs.style.width = `${w}px`; cvs.style.height = `${h}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const plotW = w - scaleW, maxLen = Math.min(240, plotW * 0.24), right = plotW - 3;
      const valid = ys.filter((y): y is NonNullable<typeof y> => y != null) as number[];
      const gaps = valid.slice(1).map((y, i) => Math.abs(y - valid[i])).sort((a, b) => a - b);
      const gap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 16;
      const th = Math.max(2, Math.min(9, gap * 0.4));
      ctx.font = `600 ${Math.max(8, Math.min(10, th + 1))}px Inter, system-ui`;
      profile.forEach((p, i) => {
        const y = ys[i] as number | null;
        if (y == null || y < -th || y > h + th) return;
        const lc = (p.ce / max) * maxLen, lp = (p.pe / max) * maxLen;
        ctx.fillStyle = callFill; ctx.fillRect(right - lc, y - th - 0.5, lc, th);
        ctx.fillStyle = putFill; ctx.fillRect(right - lp, y + 0.5, lp, th);
        // biggest call / put strike: amount written inside its bar, next to the price axis
        ctx.textAlign = "right"; ctx.textBaseline = "middle";
        if (p === topCe && lc > 52 && th >= 6) { ctx.fillStyle = callText; ctx.fillText(fmt(p.ce), right - 4, y - th / 2 - 0.5); }
        if (p === topPe && lp > 52 && th >= 6) { ctx.fillStyle = putText; ctx.fillText(fmt(p.pe), right - 4, y + th / 2 + 0.5); }
      });
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [profile, dark, data, type]);

  return (
    <div className="relative h-full w-full">
      <div ref={box} className="h-full w-full" />
      <canvas ref={cv} className="pointer-events-none absolute left-0 top-0" />
    </div>
  );
}
