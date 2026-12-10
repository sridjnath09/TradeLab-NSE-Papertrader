import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createChart, type Time } from "lightweight-charts";
import { Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useScanUI } from "../lib/scan";
import { useTheme } from "../lib/ui";
import { px, tone } from "../lib/format";
import { Field, SectionHead } from "./Scanner";
import { fmtExp, useUnderlying } from "./OptionsView";

type St = { symbol: string; expiry: string; expiries: string[]; day: string; spot: number; atm: number; fixed_strike: number;
  straddle: number; move_pct: number; lower: number; upper: number; iv: number | null; minutes: number;
  series: { t: number; fixed: number | null; vwap: number | null; rolling: number | null; spot: number | null }[];
  table: { strike: number; ce: number; pe: number; straddle: number; pct: number; chg: number | null; iv: number | null; lower: number; upper: number }[] };

/** The at-the-money straddle through the day: what the market prices in, and how fast it is decaying. */
export function StraddleView() {
  const seg = useScanUI((s) => s.seg);
  const { syms, symbol, setSym } = useUnderlying();
  const [exp, setExp] = useState<string | undefined>();
  const [mins, setMins] = useState(5);
  const { data, isLoading, isFetching, error } = useQuery({
    queryKey: ["straddle", symbol, exp, mins], enabled: !!symbol && seg !== "Commodity", placeholderData: keepPreviousData,
    refetchInterval: 60_000, retry: 0,
    queryFn: () => api.get<St>(`/api/straddle?symbol=${encodeURIComponent(symbol!)}&minutes=${mins}${exp ? `&expiry=${exp}` : ""}`),
  });
  if (seg === "Commodity") return <div className="card px-4 py-8 text-center text-sm text-muted">Straddle charts cover NSE/BSE indices and F&O stocks. Switch to Indices or Stocks.</div>;
  const last = data?.series[data.series.length - 1];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Underlying"><select className="input w-48" value={symbol || ""} onChange={(e) => { setSym(e.target.value); setExp(undefined); }}>{syms.map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Expiry"><select className="input w-40" value={data?.expiry || ""} onChange={(e) => setExp(e.target.value)}>{(data?.expiries || []).map((e) => <option key={e} value={e}>{fmtExp(e)}</option>)}</select></Field>
        <div><span className="label">Candles</span><div className="seg">{[1, 5].map((m) => <button key={m} data-on={mins === m} onClick={() => setMins(m)}>{m} min</button>)}</div></div>
        {isFetching && <Loader2 size={16} className="mb-3 animate-spin text-faint" />}
      </div>
      {error ? <div className="card px-4 py-8 text-center text-sm text-muted">{(error as Error).message}</div>
        : isLoading || !data ? <div className="card grid h-48 place-items-center"><Loader2 className="animate-spin text-faint" /></div> : <>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          <Kpi k={`ATM straddle · ${data.atm.toLocaleString("en-IN")}`} v={px(data.straddle)} sub={`spot ${px(data.spot)}`} />
          <Kpi k="Move priced in" v={`±${data.move_pct?.toFixed(2)}%`} sub={`by ${fmtExp(data.expiry)}`} />
          <Kpi k="Range at expiry" v={`${Math.round(data.lower).toLocaleString("en-IN")} – ${Math.round(data.upper).toLocaleString("en-IN")}`} sub="ATM strike ± straddle" />
          <Kpi k="ATM IV" v={data.iv != null ? `${data.iv.toFixed(1)}%` : "—"} />
          <Kpi k={`Straddle vs VWAP`} v={last?.fixed != null && last?.vwap != null ? `${last.fixed >= last.vwap ? "Above" : "Below"}` : "—"}
            sub={last?.vwap != null ? `VWAP ${px(last.vwap)}` : undefined} cls={last?.fixed != null && last?.vwap != null ? (last.fixed >= last.vwap ? "text-up" : "text-down") : ""} />
        </div>
        <div className="card p-4">
          <SectionHead title={`Straddle through the day · ${new Date(data.day + "T00:00").toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short" })}`} />
          <div className="mt-1 flex flex-wrap gap-4 text-[11px] text-muted">
            <Key c="#6366f1" t={`Fixed: ${data.fixed_strike.toLocaleString("en-IN")} (ATM at the open)`} /><Key c="#f59e0b" t="Rolling ATM (strike nearest the price each bar)" /><Key c="#94a3b8" t="VWAP of the fixed straddle" dashed />
          </div>
          <div className="mt-2 h-64"><Lines rows={data.series} keys={[["fixed", "#6366f1"], ["rolling", "#f59e0b"], ["vwap", "#94a3b8"]]} /></div>
          <div className="mt-3 text-[11px] font-semibold uppercase tracking-wide text-muted">Underlying</div>
          <div className="mt-1 h-32"><Lines rows={data.series} keys={[["spot", "#22c55e"]]} /></div>
          <p className="mt-2 text-[11px] text-muted">A falling straddle means option sellers are winning (time decay, calm market); a rising one means buyers are (a move or rising IV).
            Straddle above its VWAP = buyers in control today. A cheap straddle isn't a buy by itself. This is analysis, not financial advice.</p>
        </div>
        <div className="card overflow-hidden">
          <div className="px-4 pt-3"><SectionHead title="Straddle price by strike" /></div>
          <div className="scroll-thin overflow-x-auto">
            <table className="mt-2 w-full min-w-[640px] text-[13px]">
              <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
                <tr>{["Strike", "Call", "Put", "Straddle", "% of spot", "Change today", "IV", "Breakevens"].map((h, i) => <th key={h} className={clsx("px-3 py-2 font-semibold", i ? "text-right" : "text-left")}>{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-line/50">
                {data.table.map((r) => (
                  <tr key={r.strike} className={clsx(r.strike === data.atm && "bg-accent/10")}>
                    <td className={clsx("num px-3 py-1.5 font-bold", r.strike === data.atm && "text-accent")}>{r.strike.toLocaleString("en-IN")}</td>
                    <td className="num px-3 text-right text-muted">{px(r.ce)}</td><td className="num px-3 text-right text-muted">{px(r.pe)}</td>
                    <td className="num px-3 text-right font-semibold">{px(r.straddle)}</td><td className="num px-3 text-right">{r.pct?.toFixed(2)}%</td>
                    <td className={clsx("num px-3 text-right", tone(r.chg))}>{r.chg == null ? "—" : `${r.chg > 0 ? "+" : ""}${r.chg.toFixed(2)}`}</td>
                    <td className="num px-3 text-right text-muted">{r.iv?.toFixed(1) ?? "—"}</td>
                    <td className="num px-3 text-right text-muted">{Math.round(r.lower).toLocaleString("en-IN")} – {Math.round(r.upper).toLocaleString("en-IN")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </>}
    </div>
  );
}

function Kpi({ k, v, sub, cls }: { k: string; v: string; sub?: string; cls?: string }) {
  return <div className="card p-3.5"><div className="truncate text-[10.5px] font-semibold uppercase tracking-wide text-muted">{k}</div>
    <div className={clsx("num mt-1 text-lg font-bold", cls)}>{v}</div>{sub && <div className="num truncate text-[11px] text-faint">{sub}</div>}</div>;
}

function Key({ c, t, dashed }: { c: string; t: string; dashed?: boolean }) {
  return <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4" style={{ background: dashed ? `repeating-linear-gradient(90deg,${c} 0 3px,transparent 3px 6px)` : c }} />{t}</span>;
}

const col = (n: string, a = 1) => `rgba(${getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim().split(" ").join(",")},${a})`;

function Lines({ rows, keys }: { rows: St["series"]; keys: [keyof St["series"][number], string][] }) {
  const box = useRef<HTMLDivElement>(null);
  const [dark] = useTheme();
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true, layout: { background: { color: "transparent" }, textColor: col("muted"), fontFamily: "Inter", fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: col("line", 0.6) } }, rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
    });
    for (const [k, color] of keys) {
      const s = c.addLineSeries({ color, lineWidth: 2, lineStyle: k === "vwap" ? 2 : 0, priceLineVisible: false, lastValueVisible: true });
      s.setData(rows.filter((r) => r[k] != null).map((r) => ({ time: r.t as Time, value: r[k] as number })));
    }
    c.timeScale().fitContent();
    return () => c.remove();
  }, [rows, keys, dark]);
  return <div ref={box} className="h-full w-full" />;
}
