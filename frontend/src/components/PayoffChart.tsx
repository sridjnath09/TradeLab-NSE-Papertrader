import { useEffect, useMemo, useRef, useState } from "react";
import { inrShort, inrSigned } from "../lib/format";
import { pnlAt, type Priced } from "../lib/strategy";

type P = { legs: Priced[]; spot: number; units: number; carry: number; days: number; ivShift: number; sigma: number;
  breakevens: number[]; targetLabel: string };

const H = 330, PAD = { l: 64, r: 14, t: 16, b: 30 };
const nice = (span: number, n: number) => {
  const raw = span / n, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
};
const fmtPx = (x: number) => x.toLocaleString("en-IN", { maximumFractionDigits: x < 1000 ? 1 : 0 });

/** Payoff diagram: P&L on expiry (green above zero, red below) and on the target date, with ±1σ/±2σ bands. */
export function PayoffChart({ legs, spot, units, carry, days, ivShift, sigma, breakevens, targetLabel }: P) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(600);
  const [hx, setHx] = useState<number | null>(null);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width)));
    ro.observe(el); return () => ro.disconnect();
  }, []);

  const front = legs.length ? Math.min(...legs.map((l) => l.T)) : 0;
  const g = useMemo(() => {
    if (!legs.length || !spot) return null;
    const move = sigma > 0 && front > 0 ? sigma * Math.sqrt(front) : 0.03;
    const half = Math.max(spot * Math.min(0.25, Math.max(0.035, 2.6 * move)),
      ...legs.map((l) => Math.abs(l.strike - spot) * 1.15).filter((d) => d < spot * 0.25));
    const lo = spot - half, hi = spot + half, n = Math.min(400, Math.round(W));
    const xs = Array.from({ length: n + 1 }, (_, i) => lo + (hi - lo) * i / n);
    const exp = xs.map((x) => pnlAt(legs, x, front * 365, units, carry));
    const tgt = xs.map((x) => pnlAt(legs, x, days, units, carry, ivShift));
    let ymin = Math.min(0, ...exp, ...tgt), ymax = Math.max(0, ...exp, ...tgt);
    const padY = (ymax - ymin || Math.abs(ymax) || 1) * 0.1; ymin -= padY; ymax += padY;
    const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
    const X = (v: number) => PAD.l + (v - lo) / (hi - lo) * iw, Y = (v: number) => PAD.t + (ymax - v) / (ymax - ymin) * ih;
    const line = (ys: number[]) => ys.map((y, i) => `${i ? "L" : "M"}${X(xs[i]).toFixed(1)},${Y(y).toFixed(1)}`).join("");
    const y0 = Y(0);
    const area = `${line(exp)}L${X(hi)},${y0}L${X(lo)},${y0}Z`;
    const xt = nice(hi - lo, Math.max(3, Math.floor(iw / 95))), yt = nice(ymax - ymin, 5);
    const xticks: number[] = [], yticks: number[] = [];
    for (let v = Math.ceil(lo / xt) * xt; v <= hi; v += xt) xticks.push(v);
    for (let v = Math.ceil(ymin / yt) * yt; v <= ymax; v += yt) yticks.push(Math.abs(v) < yt / 1e6 ? 0 : v);
    const bands = sigma > 0 && front > 0 ? [2, 1].map((k) => [spot * Math.exp(-k * move), spot * Math.exp(k * move), k] as const) : [];
    return { lo, hi, xs, exp, tgt, X, Y, y0, area, expPath: line(exp), tgtPath: line(tgt), xticks, yticks, bands, iw, ih };
  }, [legs, spot, units, carry, days, ivShift, sigma, front, W]);

  if (!g) return <div ref={box} className="grid h-[330px] place-items-center text-sm text-muted">Add a leg or pick a ready-made strategy.</div>;
  const hover = hx == null ? null : (() => {
    const v = g.lo + (hx - PAD.l) / g.iw * (g.hi - g.lo);
    if (v < g.lo || v > g.hi) return null;
    return { v, e: pnlAt(legs, v, front * 365, units, carry), t: pnlAt(legs, v, days, units, carry, ivShift) };
  })();
  const move = (e: React.PointerEvent) => setHx(e.clientX - e.currentTarget.getBoundingClientRect().left);

  return (
    <div ref={box} className="relative select-none">
      <svg width={W} height={H} className="block touch-none" onPointerMove={move} onPointerDown={move} onPointerLeave={() => setHx(null)}>
        <defs>
          <clipPath id="pf-up"><rect x={0} y={0} width={W} height={Math.max(0, g.y0)} /></clipPath>
          <clipPath id="pf-dn"><rect x={0} y={g.y0} width={W} height={Math.max(0, H - g.y0)} /></clipPath>
        </defs>
        {g.bands.map(([a, b, k]) => (
          <g key={k}>
            <rect x={Math.max(PAD.l, g.X(a))} y={PAD.t} width={Math.max(0, Math.min(g.X(b), W - PAD.r) - Math.max(PAD.l, g.X(a)))} height={g.ih}
              fill="rgb(var(--accent))" opacity={k === 1 ? 0.07 : 0.04} />
            {[a, b].map((x, i) => g.X(x) > PAD.l && g.X(x) < W - PAD.r &&
              <text key={i} x={g.X(x)} y={PAD.t + 10} textAnchor="middle" className="fill-faint text-[9.5px] font-semibold">{i ? "+" : "−"}{k}σ</text>)}
          </g>
        ))}
        {g.yticks.map((v) => <g key={v}>
          <line x1={PAD.l} x2={W - PAD.r} y1={g.Y(v)} y2={g.Y(v)} stroke="rgb(var(--line))" strokeWidth={v === 0 ? 0 : 1} strokeDasharray="2 4" />
          <text x={PAD.l - 8} y={g.Y(v) + 3.5} textAnchor="end" className="num fill-muted text-[10.5px]">{inrShort(v).replace("₹", "")}</text>
        </g>)}
        {g.xticks.map((v) => <text key={v} x={g.X(v)} y={H - 10} textAnchor="middle" className="num fill-muted text-[10.5px]">{fmtPx(v)}</text>)}
        <path d={g.area} fill="rgb(var(--up))" opacity={0.14} clipPath="url(#pf-up)" />
        <path d={g.area} fill="rgb(var(--down))" opacity={0.14} clipPath="url(#pf-dn)" />
        <line x1={PAD.l} x2={W - PAD.r} y1={g.y0} y2={g.y0} stroke="rgb(var(--muted))" strokeWidth={1} />
        <path d={g.expPath} fill="none" stroke="rgb(var(--up))" strokeWidth={2} clipPath="url(#pf-up)" strokeLinejoin="round" />
        <path d={g.expPath} fill="none" stroke="rgb(var(--down))" strokeWidth={2} clipPath="url(#pf-dn)" strokeLinejoin="round" />
        <path d={g.tgtPath} fill="none" stroke="rgb(var(--accent))" strokeWidth={2} strokeDasharray="5 3" strokeLinejoin="round" />
        <line x1={g.X(spot)} x2={g.X(spot)} y1={PAD.t} y2={PAD.t + g.ih} stroke="rgb(var(--ink))" strokeWidth={1} strokeDasharray="3 3" opacity={0.55} />
        <text x={g.X(spot)} y={PAD.t + g.ih - 4} textAnchor="middle" className="num fill-ink text-[10px] font-semibold" paintOrder="stroke" stroke="rgb(var(--surface))" strokeWidth={3}>Spot {fmtPx(spot)}</text>
        {breakevens.filter((b) => b > g.lo && b < g.hi).map((b) => (
          <g key={b}><circle cx={g.X(b)} cy={g.y0} r={4} fill="rgb(var(--surface))" stroke="rgb(var(--ink))" strokeWidth={1.5} />
            <text x={g.X(b)} y={g.y0 + 15} textAnchor="middle" className="num fill-ink text-[10px] font-semibold" paintOrder="stroke" stroke="rgb(var(--surface))" strokeWidth={3}>{fmtPx(b)}</text></g>
        ))}
        {hover && <g>
          <line x1={g.X(hover.v)} x2={g.X(hover.v)} y1={PAD.t} y2={PAD.t + g.ih} stroke="rgb(var(--muted))" strokeWidth={1} />
          <circle cx={g.X(hover.v)} cy={g.Y(hover.e)} r={4.5} fill={hover.e >= 0 ? "rgb(var(--up))" : "rgb(var(--down))"} stroke="rgb(var(--surface))" strokeWidth={2} />
          <circle cx={g.X(hover.v)} cy={g.Y(hover.t)} r={4.5} fill="rgb(var(--accent))" stroke="rgb(var(--surface))" strokeWidth={2} />
        </g>}
      </svg>
      {hover && (
        <div className="pointer-events-none absolute top-3 z-10 w-48 rounded-lg border border-line bg-surface/95 px-3 py-2 text-xs shadow-pop backdrop-blur"
          style={{ left: Math.min(Math.max(PAD.l, g.X(hover.v) + 12), W - 200) }}>
          <div className="num font-semibold">{fmtPx(hover.v)} <span className="font-normal text-muted">({hover.v >= spot ? "+" : "−"}{Math.abs(100 * (hover.v / spot - 1)).toFixed(2)}%)</span></div>
          <div className="mt-1 flex justify-between gap-2"><span className="text-muted"><span className="mr-1 inline-block h-0.5 w-3 bg-accent align-middle" />{targetLabel}</span><span className="num font-semibold">{inrSigned(hover.t)}</span></div>
          <div className="flex justify-between gap-2"><span className="text-muted"><span className="mr-1 inline-block h-0.5 w-3 bg-up align-middle" />On expiry</span><span className="num font-semibold">{inrSigned(hover.e)}</span></div>
        </div>
      )}
    </div>
  );
}

/** Tiny payoff shape for the template cards. */
export function MiniPayoff({ legs, spot, units }: { legs: Priced[]; spot: number; units: number }) {
  const d = useMemo(() => {
    if (!legs.length) return "";
    const front = Math.min(...legs.map((l) => l.T)), lo = spot * 0.94, hi = spot * 1.06, n = 40;
    const ys = Array.from({ length: n + 1 }, (_, i) => pnlAt(legs, lo + (hi - lo) * i / n, front * 365, units));
    const m = Math.max(...ys.map(Math.abs)) || 1;
    return ys.map((y, i) => `${i ? "L" : "M"}${(i / n * 64).toFixed(1)},${(16 - y / m * 13).toFixed(1)}`).join("");
  }, [legs, spot, units]);
  return (
    <svg width={64} height={32} className="shrink-0">
      <clipPath id="mp-up"><rect width={64} height={16} /></clipPath><clipPath id="mp-dn"><rect y={16} width={64} height={16} /></clipPath>
      <line x1={0} x2={64} y1={16} y2={16} stroke="rgb(var(--line))" />
      <path d={d} fill="none" stroke="rgb(var(--up))" strokeWidth={1.75} clipPath="url(#mp-up)" />
      <path d={d} fill="none" stroke="rgb(var(--down))" strokeWidth={1.75} clipPath="url(#mp-dn)" />
    </svg>
  );
}
