import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, Grid3x3 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI, useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { Field } from "./Scanner";
import { JobLoading, JobStamp, type JobResp } from "./TriggersView";

type U = { symbol: string; segment: "Index" | "Stock"; expiry: string; strike: number; side: "CE" | "PE"; ltp: number; prem_chg: number | null;
  volume: number; vol_x: number; oi: number; oi_chg_pct: number; turnover_cr: number; moneyness: number; action: string; mood: number; spot: number };

/** Option strikes trading far more than their neighbours today, with a real change in open interest. */
export function UOAView() {
  const seg = useScanUI((s) => s.seg);
  const { data, refetch } = useQuery({ queryKey: ["uoa"], queryFn: () => api.get<JobResp<{ uoa: U[]; market_open: boolean }>>("/api/uoa"),
    refetchInterval: (q) => (q.state.data?.result ? 60_000 : 4000) });
  const [mood, setMood] = useState(0);
  const [side, setSide] = useState("");
  const [act, setAct] = useState("");
  const [otm, setOtm] = useState(false);
  const [q, setQ] = useState("");
  const { setSymbol } = useUI();
  const openOptions = useScanUI((s) => s.openOptions);
  const [, go] = useRoute();
  const rows = useMemo(() => (data?.result?.uoa || []).filter((r) => r.segment === seg), [data, seg]);
  const f = rows.filter((r) => (!mood || r.mood === mood) && (!side || r.side === side) && (!act || r.action === act)
    && (!otm || (r.side === "CE" ? r.moneyness > 0 : r.moneyness < 0)) && (!q || r.symbol.includes(q.toUpperCase())));
  const bull = rows.filter((r) => r.mood > 0).length, bear = rows.length - bull;

  if (seg === "Commodity") return <div className="card px-4 py-8 text-center text-sm text-muted">Unusual options activity covers NSE/BSE indices and F&O stocks. Switch to Indices or Stocks.</div>;
  if (!data?.result) return <JobLoading job={data} what="Scanning every option chain for unusual activity" />;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">A strike is flagged when its volume today is at least <b>3×</b> the typical volume of the neighbouring strikes on the same side <b>and</b> its open interest rose 25%+,
        or when its open interest more than doubled (and the added OI is at least 1% of that side's total). The action comes from open interest and premium:
        <b> buying</b> = OI ▲ premium ▲ · <b>writing</b> = OI ▲ premium ▼ · <b>short covering</b> = OI ▼ premium ▲ · <b>unwinding</b> = OI ▼ premium ▼. Ranked by how unusual (volume multiple × OI jump); strikes with under ₹50 lakh traded are left out. This is analysis, not financial advice.</p>
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Reading</span><div className="seg">
          <button data-on={mood === 0} onClick={() => setMood(0)}>All {rows.length}</button>
          <button data-on={mood === 1} onClick={() => setMood(1)}><span className="text-up">▲</span> Bullish {bull}</button>
          <button data-on={mood === -1} onClick={() => setMood(-1)}><span className="text-down">▼</span> Bearish {bear}</button>
        </div></div>
        <Field label="Side"><select className="input w-24" value={side} onChange={(e) => setSide(e.target.value)}><option value="">Both</option><option value="CE">Calls</option><option value="PE">Puts</option></select></Field>
        <Field label="Action"><select className="input w-36" value={act} onChange={(e) => setAct(e.target.value)}><option value="">Any</option>{["Buying", "Writing", "Short covering", "Unwinding"].map((x) => <option key={x}>{x}</option>)}</select></Field>
        <label className="flex h-[38px] cursor-pointer items-center gap-2 text-sm"><input type="checkbox" checked={otm} onChange={(e) => setOtm(e.target.checked)} className="accent-[rgb(var(--accent))]" />Out of the money only</label>
        <Field label="Search"><input className="input w-32" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol" /></Field>
        <JobStamp job={data} onRefresh={() => api.get("/api/uoa?force=true").then(() => refetch())} />
      </div>
      <div className="card overflow-hidden">
        <div className="scroll-thin overflow-x-auto">
          <table className="w-full min-w-[960px] text-[13px]">
            <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
              <tr>{["Symbol", "Option", "Reading", "Premium", "Volume vs nearby", "OI change", "Traded (₹ cr)", "Distance", ""].map((h, i) =>
                <th key={h + i} className={clsx("px-3 py-2 font-semibold", i <= 2 ? "text-left" : "text-right")}>{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {f.map((r) => (
                <tr key={`${r.symbol}${r.strike}${r.side}`} className="hover:bg-raised/60">
                  <td className="px-3 py-2"><div className="font-semibold">{r.symbol}</div><div className="num text-[11px] text-faint">spot {px(r.spot)}</div></td>
                  <td className="px-3"><span className="num font-semibold">{r.strike.toLocaleString("en-IN")}</span> <span className={clsx("chip", r.side === "CE" ? "bg-down/12 text-down" : "bg-up/12 text-up")}>{r.side}</span>
                    <div className="text-[11px] text-faint">exp {new Date(r.expiry + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</div></td>
                  <td className="px-3"><span className={clsx("chip whitespace-nowrap", r.mood > 0 ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{r.mood > 0 ? "▲" : "▼"} {r.side === "CE" ? "Call" : "Put"} {r.action.toLowerCase()}</span></td>
                  <td className="num px-3 text-right">{px(r.ltp)}<div className={clsx("text-[11px]", (r.prem_chg ?? 0) >= 0 ? "text-up" : "text-down")}>{r.prem_chg == null ? "—" : `${r.prem_chg > 0 ? "+" : ""}${r.prem_chg.toFixed(0)}%`}</div></td>
                  <td className="num px-3 text-right font-semibold">{r.vol_x.toFixed(1)}×<div className="text-[11px] font-normal text-faint">{fmtOI(r.volume)}</div></td>
                  <td className="num px-3 text-right">{r.oi_chg_pct > 0 ? "+" : ""}{r.oi_chg_pct.toFixed(0)}%<div className="text-[11px] text-faint">OI {fmtOI(r.oi)}</div></td>
                  <td className="num px-3 text-right font-semibold">{r.turnover_cr.toFixed(2)}</td>
                  <td className="num px-3 text-right text-muted">{r.moneyness > 0 ? "+" : ""}{r.moneyness.toFixed(1)}%</td>
                  <td className="px-3 text-right">
                    <span className="inline-flex gap-1">
                      <button title="Chart" className="btn-ghost p-1.5" onClick={() => { setSymbol(r.symbol); go("markets"); }}><BarChart3 size={15} /></button>
                      <button title="Option chain" className="btn-ghost p-1.5" onClick={() => openOptions(r.symbol, r.segment, "options")}><Grid3x3 size={15} /></button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!f.length && <div className="px-4 py-8 text-center text-sm text-muted">Nothing unusual matches right now.</div>}
      </div>
      <p className="text-[10.5px] text-faint">Every option has a buyer and a seller, so "buying" or "writing" is the side that pushed the price, not certainty about who opened the position.
        Distance = strike vs spot. Volume and OI are in shares (lots × lot size).</p>
    </div>
  );
}
