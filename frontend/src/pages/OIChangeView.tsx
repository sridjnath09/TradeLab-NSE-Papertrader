import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createChart, LineStyle, type Time } from "lightweight-charts";
import { Info, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI } from "../lib/scan";
import { useTheme } from "../lib/ui";
import { px } from "../lib/format";
import { StrikeBars } from "../components/StrikeBars";
import { Field, SectionHead } from "./Scanner";
import { fmtExp, useUnderlying } from "./OptionsView";

type Side = { oi: number | null; doi: number | null; dpx: number | null; act: string };
type Item = { strike: number; oi: number; act: string };
type OC = { symbol: string; expiries: string[]; expiry: string; error?: string; spot: number; atm: number; since: string; note: string | null;
  tilt: string; put_add: Item[]; call_add: Item[]; call_cut: Item[]; put_cut: Item[];
  totals: { pe_add: number; ce_add: number; pe_cut: number; ce_cut: number }; rows: { strike: number; CE: Side; PE: Side }[];
  timeline: { t: number; call_oi: number; put_oi: number; pcr: number | null }[]; as_of?: number; window?: string };

const WINDOWS = ["Yesterday", "1 hour", "30 min", "15 min", "5 min"];
// writing calls / exiting puts = bearish (red); writing puts / exiting calls = bullish (green)
const ACT_TONE: Record<string, Record<string, string>> = {
  CE: { Writing: "text-down", "Writers exiting": "text-up", Buying: "text-up", Unwinding: "text-muted" },
  PE: { Writing: "text-up", "Writers exiting": "text-down", Buying: "text-down", Unwinding: "text-muted" },
};

export function OIChangeView() {
  const { syms, symbol, setSym } = useUnderlying();
  const [exp, setExp] = useState<string | undefined>();
  const [win, setWin] = useState("Yesterday");
  const [width, setWidth] = useState(10);
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ["oichange", symbol, exp, win, width], enabled: !!symbol, placeholderData: keepPreviousData,
    refetchInterval: win === "5 min" || win === "15 min" ? 30_000 : 60_000, staleTime: 15_000,   // snapshots every 2 min; the chain every 30 s
    queryFn: () => api.get<OC>(`/api/oichange?symbol=${encodeURIComponent(symbol!)}&window=${encodeURIComponent(win)}&width=${width}${exp ? `&expiry=${exp}` : ""}`),
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Underlying"><select className="input w-48" value={symbol || ""} onChange={(e) => { setSym(e.target.value); setExp(undefined); }}>{syms.map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Expiry"><select className="input w-40" value={data?.expiry || ""} onChange={(e) => setExp(e.target.value)}>{(data?.expiries || []).map((e) => <option key={e} value={e}>{fmtExp(e)}</option>)}</select></Field>
        <div><span className="label">Compare now with</span>
          <div className="seg">{WINDOWS.map((w) => <button key={w} data-on={win === w} onClick={() => setWin(w)} className="whitespace-nowrap">{w}</button>)}</div></div>
        <Field label="Strikes ±"><select className="input w-20" value={width} onChange={(e) => setWidth(Number(e.target.value))}>{[6, 8, 10, 15, 20].map((x) => <option key={x}>{x}</option>)}</select></Field>
        {isFetching && <Loader2 size={16} className="mb-3 animate-spin text-faint" />}
      </div>
      {isLoading || !data ? <div className="card grid h-48 place-items-center"><Loader2 className="animate-spin text-faint" /></div>
        : data.error ? <div className="card px-4 py-8 text-center text-sm text-muted">{data.error}</div> : <>
        {data.note && <div className="flex gap-2 rounded-lg bg-raised px-3 py-2 text-xs text-muted"><Info size={14} className="mt-px shrink-0" />{data.note}</div>}
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-base font-bold">{data.symbol} <span className="num font-semibold text-muted">· spot {px(data.spot)}</span></h2>
          <span className="text-sm text-muted">changes since {data.since}</span>
          {data.window && data.window !== win && <span className="chip bg-warn/15 text-[11px] text-warn">{win} not available yet: showing vs yesterday</span>}
          {data.as_of && <span className="num text-[11px] text-faint">updated {new Date(data.as_of * 1000).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
            {" "}· refreshes every {win === "5 min" || win === "15 min" ? 30 : 60}s</span>}
          <span className={clsx("chip text-[12px]", data.tilt === "Bullish" ? "bg-up/15 text-up" : data.tilt === "Bearish" ? "bg-down/15 text-down" : "bg-raised text-muted")}>
            Writers lean {data.tilt}</span>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <ActCard title="Put OI added" items={data.put_add} total={data.totals.pe_add} bull note="put writers adding · support building" />
          <ActCard title="Call OI added" items={data.call_add} total={data.totals.ce_add} note="call writers adding · resistance building" />
          <ActCard title="Call OI reduced" items={data.call_cut} total={data.totals.ce_cut} bull note="call writers exiting · resistance weakening" />
          <ActCard title="Put OI reduced" items={data.put_cut} total={data.totals.pe_cut} note="put writers exiting · support weakening" />
        </div>
        <p className="text-[11px] text-muted">Lean = (put OI added + call OI reduced) vs (call OI added + put OI reduced), near the money. The small tags check the premium too: writing = OI up and premium down,
          buying = OI up and premium up. Over a whole day premiums also move with the index and time decay, so the tags mean most on the short windows.</p>

        <div className="card p-4">
          <SectionHead title="OI change by strike" />
          <div className="mt-2"><StrikeBars rows={data.rows.map((r) => ({ strike: r.strike, call: r.CE.doi, put: r.PE.doi, note: `calls ${r.CE.act.toLowerCase()} · puts ${r.PE.act.toLowerCase()}` }))}
            spot={data.spot} atm={data.atm} callLabel="Call OI change" putLabel="Put OI change" /></div>
          <p className="mt-2 text-[11px] text-muted">Above zero = positions added, below = closed. Tall red bars above the price = call writers defending that level (resistance);
            tall green bars below the price = put writers defending (support).</p>
        </div>

        <div className="card overflow-hidden">
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full min-w-[760px] text-[12.5px]">
              <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
                <tr>{["Call action", "Call ΔOI", "Call Δprem", "Call OI", "Strike", "Put OI", "Put Δprem", "Put ΔOI", "Put action"].map((h, i) =>
                  <th key={h} className={clsx("px-3 py-2 font-semibold", i === 4 ? "text-center" : i === 0 ? "text-left" : i === 8 ? "text-right" : "text-right")}>{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-line/50">
                {data.rows.map((r) => (
                  <tr key={r.strike} className={clsx(r.strike === data.atm && "bg-accent/10")}>
                    <td className={clsx("px-3 py-1.5 font-semibold", ACT_TONE.CE[r.CE.act])}>{r.CE.act}</td>
                    <td className="num px-3 text-right">{fmtOI(r.CE.doi)}</td>
                    <td className="num px-3 text-right text-muted">{r.CE.dpx == null ? "—" : `${r.CE.dpx > 0 ? "+" : ""}${r.CE.dpx.toFixed(2)}`}</td>
                    <td className="num px-3 text-right text-muted">{fmtOI(r.CE.oi)}</td>
                    <td className={clsx("num px-3 text-center font-bold", r.strike === data.atm && "text-accent")}>{r.strike.toLocaleString("en-IN")}</td>
                    <td className="num px-3 text-right text-muted">{fmtOI(r.PE.oi)}</td>
                    <td className="num px-3 text-right text-muted">{r.PE.dpx == null ? "—" : `${r.PE.dpx > 0 ? "+" : ""}${r.PE.dpx.toFixed(2)}`}</td>
                    <td className="num px-3 text-right">{fmtOI(r.PE.doi)}</td>
                    <td className={clsx("px-3 text-right font-semibold", ACT_TONE.PE[r.PE.act])}>{r.PE.act}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {data.timeline.length >= 2 ? (
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="card p-4"><SectionHead title="OI near the money today" /><div className="mt-2 h-56"><Timeline rows={data.timeline} kind="oi" /></div></div>
            <div className="card p-4"><SectionHead title="PCR near the money" /><div className="mt-2 h-56"><Timeline rows={data.timeline} kind="pcr" /></div></div>
          </div>
        ) : <p className="text-[11px] text-faint">The intraday OI timeline appears after a few snapshots (one every 2 minutes during market hours while the app is in use).</p>}
      </>}
    </div>
  );
}

function ActCard({ title, items, total, bull, note }: { title: string; items: Item[]; total: number; bull?: boolean; note: string }) {
  return (
    <div className="card p-4">
      <div className="flex items-baseline justify-between">
        <div className={clsx("text-sm font-semibold", bull ? "text-up" : "text-down")}>{bull ? "▲" : "▼"} {title}</div>
        <div className="num text-xs text-muted">{fmtOI(total)}</div>
      </div>
      <div className="mt-2 space-y-1 text-[13px]">
        {items.length ? items.map((x) => (
          <div key={x.strike} className="flex justify-between"><span className="num">{x.strike.toLocaleString("en-IN")} <span className="text-[11px] text-faint">{x.act.toLowerCase()}</span></span><b className="num">{fmtOI(Math.abs(x.oi))}</b></div>
        )) : <div className="text-xs text-faint">none in range</div>}
      </div>
      <div className="mt-2 text-[11px] text-muted">{note}</div>
    </div>
  );
}

const col = (n: string, a = 1) => `rgba(${getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim().split(" ").join(",")},${a})`;

/** Today's OI near the money (calls vs puts, one unit) or the PCR, from the 2-minute snapshots. */
function Timeline({ rows, kind }: { rows: OC["timeline"]; kind: "oi" | "pcr" }) {
  const box = useRef<HTMLDivElement>(null);
  const [dark] = useTheme();
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true, layout: { background: { color: "transparent" }, textColor: col("muted"), fontFamily: "Inter", fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: col("line", 0.6) } }, rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false },
      localization: { priceFormatter: (p: number) => (kind === "pcr" ? p.toFixed(2) : fmtOI(p)) },
    });
    if (kind === "oi") {
      const a = c.addLineSeries({ color: col("down"), lineWidth: 2, title: "Calls", priceLineVisible: false });
      a.setData(rows.map((r) => ({ time: r.t as Time, value: r.call_oi })));
      const b = c.addLineSeries({ color: col("up"), lineWidth: 2, title: "Puts", priceLineVisible: false });
      b.setData(rows.map((r) => ({ time: r.t as Time, value: r.put_oi })));
    } else {
      const s = c.addLineSeries({ color: col("accent"), lineWidth: 2, priceLineVisible: false });
      s.setData(rows.filter((r) => r.pcr != null).map((r) => ({ time: r.t as Time, value: r.pcr! })));
      s.createPriceLine({ price: 1, color: col("faint"), lineStyle: LineStyle.Dotted, lineWidth: 1, title: "1.0", axisLabelVisible: false });
    }
    c.timeScale().fitContent();
    return () => c.remove();
  }, [rows, kind, dark]);
  return <div ref={box} className="h-full w-full" />;
}
