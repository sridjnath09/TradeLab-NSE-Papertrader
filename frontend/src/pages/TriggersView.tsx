import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, Grid3x3, Loader2, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI, type Seg, useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { Field } from "./Scanner";

type Trig = { symbol: string; segment: Seg; sector: string; expiry: string; price: number; ce_wall: number; ce_oi: number;
  ce_chg: number; ce_chg_pct: number | null; pe_wall: number; pe_oi: number; pe_chg: number; pe_chg_pct: number | null;
  dist_ce: number; dist_pe: number; pcr: number | null; reading: string };
export type JobResp<T> = { result: T | null; asof: number | null; error: string | null; busy: boolean; progress: [number, number] };

const READINGS: [string, number, string][] = [
  ["Breakout", 2, "Price above the biggest call-OI strike and call writers are leaving"],
  ["Contested breakout", 1, "Above the call wall but call writers are still adding: may get pushed back"],
  ["Nearing breakout", 1, "Within 1.5% below the call wall"],
  ["In range", 0, "Between the walls"],
  ["Nearing breakdown", -1, "Within 1.5% above the put wall"],
  ["Contested breakdown", -1, "Below the put wall but put writers are still adding"],
  ["Breakdown", -2, "Price below the biggest put-OI strike and put writers are leaving"],
];
const TONE: Record<string, number> = Object.fromEntries(READINGS.map(([r, d]) => [r, d]));

export function Reading({ r }: { r: string }) {
  const d = TONE[r] ?? 0;
  return <span className={clsx("chip whitespace-nowrap", d === 2 ? "bg-up text-white" : d === 1 ? "bg-up/15 text-up" : d === -1 ? "bg-down/15 text-down" : d === -2 ? "bg-down text-white" : "bg-raised text-muted")}>
    {d > 0 ? "▲" : d < 0 ? "▼" : "•"} {r}</span>;
}

/** Where price sits against the strikes holding the most call and put OI (the "walls") for the nearest expiry. */
export function TriggersView() {
  const seg = useScanUI((s) => s.seg);
  const { data, refetch } = useQuery({ queryKey: ["triggers"], queryFn: () => api.get<JobResp<Trig[]>>("/api/triggers"),
    refetchInterval: (q) => (q.state.data?.result ? 60_000 : 4000) });
  const [on, setOn] = useState<string[]>([]);
  const [dist, setDist] = useState(0);
  const [q, setQ] = useState("");
  const { setSymbol } = useUI();
  const openOptions = useScanUI((s) => s.openOptions);
  const [, go] = useRoute();
  const rows = useMemo(() => (data?.result || []).filter((r) => (seg === "Commodity" ? false : r.segment === seg)), [data, seg]);
  const counts = useMemo(() => Object.fromEntries(READINGS.map(([r]) => [r, rows.filter((x) => x.reading === r).length])), [rows]);
  const f = rows.filter((r) => (!on.length || on.includes(r.reading))
    && (!dist || Math.min(Math.abs(r.dist_ce), Math.abs(r.dist_pe)) <= dist)
    && (!q || r.symbol.includes(q.toUpperCase())))
    .sort((a, b) => Math.abs(TONE[b.reading] ?? 0) - Math.abs(TONE[a.reading] ?? 0) || Math.min(Math.abs(a.dist_ce), Math.abs(a.dist_pe)) - Math.min(Math.abs(b.dist_ce), Math.abs(b.dist_pe)));

  if (seg === "Commodity") return <div className="card px-4 py-8 text-center text-sm text-muted">Option triggers cover NSE/BSE indices and F&O stocks. Switch to Indices or Stocks.</div>;
  if (!data?.result) return <JobLoading job={data} what="Reading the option chain of every F&O index and stock" />;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">The <b className="text-down">call wall</b> is the strike with the most call OI and the <b className="text-up">put wall</b> the strike with the most put OI (nearest expiry).
        Price breaking a wall that writers are abandoning is a trigger; a wall writers keep adding to is "contested". This is analysis, not financial advice.</p>
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Reading</span>
          <div className="flex flex-wrap gap-1">
            {READINGS.map(([r, d, tip]) => (
              <button key={r} title={tip} onClick={() => setOn(on.includes(r) ? on.filter((x) => x !== r) : [...on, r])}
                className={clsx("chip border py-1 transition", on.includes(r) ? (d > 0 ? "border-up bg-up/15 text-up" : d < 0 ? "border-down bg-down/15 text-down" : "border-faint bg-raised text-ink") : "border-line text-muted hover:text-ink")}>
                {r} <span className="text-faint">{counts[r]}</span>
              </button>
            ))}
          </div>
        </div>
        <Field label="Distance to a wall"><select className="input w-28" value={dist} onChange={(e) => setDist(Number(e.target.value))}>
          {[[0, "Any"], [0.5, "≤ 0.5%"], [1, "≤ 1%"], [2, "≤ 2%"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Search"><input className="input w-36" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol" /></Field>
        <JobStamp job={data} onRefresh={() => api.get("/api/triggers?force=true").then(() => refetch())} />
      </div>
      <div className="card overflow-hidden">
        <div className="scroll-thin overflow-x-auto">
          <table className="w-full min-w-[900px] text-[13px]">
            <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
              <tr>{["Symbol", "Price", "Reading", "Call wall", "Writers at call wall", "Put wall", "Writers at put wall", "PCR", ""].map((h, i) =>
                <th key={h + i} className={clsx("px-3 py-2 font-semibold", i < 1 || i === 2 ? "text-left" : "text-right")}>{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {f.map((r) => (
                <tr key={r.symbol} className="hover:bg-raised/60">
                  <td className="px-3 py-2"><div className="font-semibold">{r.symbol}</div><div className="text-[10.5px] text-faint">exp {new Date(r.expiry + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</div></td>
                  <td className="num px-3 text-right">{px(r.price)}</td>
                  <td className="px-3"><Reading r={r.reading} /></td>
                  <td className="num px-3 text-right"><b className="text-down">{r.ce_wall.toLocaleString("en-IN")}</b><div className="text-[11px] text-faint">{r.dist_ce > 0 ? `${r.dist_ce.toFixed(1)}% away` : `${Math.abs(r.dist_ce).toFixed(1)}% below price`}</div></td>
                  <td className="num px-3 text-right"><Writers chg={r.ce_chg} pct={r.ce_chg_pct} oi={r.ce_oi} /></td>
                  <td className="num px-3 text-right"><b className="text-up">{r.pe_wall.toLocaleString("en-IN")}</b><div className="text-[11px] text-faint">{r.dist_pe > 0 ? `${r.dist_pe.toFixed(1)}% away` : `${Math.abs(r.dist_pe).toFixed(1)}% above price`}</div></td>
                  <td className="num px-3 text-right"><Writers chg={r.pe_chg} pct={r.pe_chg_pct} oi={r.pe_oi} /></td>
                  <td className="num px-3 text-right text-muted">{px(r.pcr)}</td>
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
        {!f.length && <div className="px-4 py-8 text-center text-sm text-muted">Nothing matches.</div>}
      </div>
    </div>
  );
}

function Writers({ chg, pct, oi }: { chg: number; pct: number | null; oi: number }) {
  return (
    <span>
      <span className={clsx("font-semibold", chg > 0 ? "text-ink" : chg < 0 ? "text-warn" : "text-muted")}>{chg > 0 ? "Adding" : chg < 0 ? "Unwinding" : "No change"}</span>
      <div className="text-[11px] text-faint">{chg > 0 ? "+" : ""}{fmtOI(chg)}{pct != null && ` (${pct > 0 ? "+" : ""}${pct.toFixed(0)}%)`} · OI {fmtOI(oi)}</div>
    </span>
  );
}

export function JobLoading({ job, what }: { job?: JobResp<unknown>; what: string }) {
  const [a, b] = job?.progress || [0, 0];
  return (
    <div className="card flex flex-col items-center gap-3 px-4 py-14 text-center">
      <Loader2 className="animate-spin text-accent" />
      <div className="text-sm font-semibold">{what}…</div>
      {b > 0 && <div className="w-64"><div className="h-1.5 rounded-full bg-raised"><div className="h-full rounded-full bg-accent transition-all" style={{ width: `${(100 * a) / b}%` }} /></div>
        <div className="num mt-1 text-[11px] text-muted">{a} / {b}</div></div>}
      {job?.error && <div className="text-xs text-warn">{job.error}</div>}
      <div className="max-w-md text-xs text-muted">Runs in the background, so you can use other tabs meanwhile. Afterwards it refreshes on its own while markets are open.</div>
    </div>
  );
}

export function JobStamp({ job, onRefresh }: { job?: JobResp<unknown>; onRefresh: () => void }) {
  const at = job?.asof ? new Date(job.asof * 1000) : null;
  const t = at ? (at.toDateString() === new Date().toDateString() ? "" : at.toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) + ", ")
    + at.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "";
  return (
    <div className="ml-auto flex items-center gap-1 text-[11px] text-faint">
      {job?.busy ? `updating ${job.progress[0]}/${job.progress[1]}…` : t && `as of ${t}`}
      <button className="btn-ghost p-1.5" title="Refresh now" onClick={onRefresh}><RefreshCw size={14} className={job?.busy ? "animate-spin" : ""} /></button>
    </div>
  );
}
