import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { fmtOI } from "../lib/scan";

type Row = { strike: number; call: number | null; put: number | null; note?: string };

/** Puts vs calls per strike as grouped vertical bars around a zero line (OI change can be negative).
 *  Puts = green (support), drawn first; calls = red (resistance), the market convention for option OI. */
export function StrikeBars({ rows, spot, atm, height = 260, callLabel = "Call", putLabel = "Put" }: {
  rows: Row[]; spot?: number; atm?: number; height?: number; callLabel?: string; putLabel?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [cw, setCw] = useState(600);
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(([e]) => setCw(Math.floor(e.contentRect.width)));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  const vals = rows.flatMap((r) => [r.call ?? 0, r.put ?? 0]);
  const max = Math.max(1, ...vals), min = Math.min(0, ...vals);
  const span = max - min || 1;
  const H = height, padT = 14, padB = 26, ih = H - padT - padB;
  const y = (v: number) => padT + ((max - v) / span) * ih;
  const n = rows.length, W = Math.max(n * 26, cw), bw = W / n;
  const h = hover != null ? rows[hover] : null;
  return (
    <div className="relative">
      <div className="mb-2 flex items-center gap-4 text-[11px] text-muted">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-up/80" />{putLabel}</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-down/80" />{callLabel}</span>
        {spot != null && <span className="flex items-center gap-1.5"><span className="h-3 w-px border-l border-dashed border-accent" />spot {spot.toLocaleString("en-IN")}</span>}
      </div>
      <div ref={box} className="scroll-thin overflow-x-auto">
        <svg width={W} height={H} onMouseLeave={() => setHover(null)}>
          <line x1={0} x2={W} y1={y(0)} y2={y(0)} className="stroke-faint/50" strokeWidth={1} />
          {rows.map((r, i) => {
            const x0 = i * bw, gw = Math.max(3, Math.min(14, bw / 2 - 4));
            const c = r.call ?? 0, p = r.put ?? 0;
            const isAtm = atm != null && r.strike === atm;
            return (
              <g key={r.strike} onMouseEnter={() => setHover(i)}>
                <rect x={x0} y={padT} width={bw} height={ih} className={clsx(hover === i ? "fill-raised" : isAtm ? "fill-accent/10" : "fill-transparent")} />
                <rect x={x0 + bw / 2 - gw - 1} y={Math.min(y(p), y(0))} width={gw} height={Math.max(1, Math.abs(y(p) - y(0)))} rx={2} className="fill-up/80" />
                <rect x={x0 + bw / 2 + 1} y={Math.min(y(c), y(0))} width={gw} height={Math.max(1, Math.abs(y(c) - y(0)))} rx={2} className="fill-down/80" />
                {(i % Math.ceil(n / 14) === 0 || isAtm) && (
                  <text x={x0 + bw / 2} y={H - 8} textAnchor="middle" className={clsx("text-[10px]", isAtm ? "fill-accent font-bold" : "fill-faint")}>{r.strike.toLocaleString("en-IN")}</text>
                )}
              </g>
            );
          })}
          {spot != null && rows.length > 1 && (() => {
            const s0 = rows[0].strike, s1 = rows[n - 1].strike;
            if (spot < s0 || spot > s1) return null;
            const fx = ((spot - s0) / (s1 - s0)) * (W - bw) + bw / 2;
            return <line x1={fx} x2={fx} y1={padT} y2={H - padB} className="stroke-accent" strokeDasharray="4 3" strokeWidth={1.2} />;
          })()}
        </svg>
      </div>
      {h && (
        <div className="pointer-events-none absolute right-2 top-7 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-pop">
          <div className="mb-1 font-semibold">Strike {h.strike.toLocaleString("en-IN")}</div>
          <div className="flex justify-between gap-4"><span className="text-muted">{putLabel}</span><span className="num font-semibold text-up">{fmtOI(h.put)}</span></div>
          <div className="flex justify-between gap-4"><span className="text-muted">{callLabel}</span><span className="num font-semibold text-down">{fmtOI(h.call)}</span></div>
          {h.note && <div className="mt-1 text-[11px] text-muted">{h.note}</div>}
        </div>
      )}
    </div>
  );
}
