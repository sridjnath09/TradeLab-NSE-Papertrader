import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { api } from "../lib/api";
import { BUILDUPS, BUILDUP_DIR, useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { Buildup } from "../components/IdeasTable";
import { Field } from "./Scanner";
import { JobLoading, JobStamp, type JobResp } from "./TriggersView";

type Day = { day: string; label: string; price_chg: number | null; oi_chg: number | null };
type Cyc = { symbol: string; segment: "Index" | "Stock"; root: string; label: string; streak: number; last_flip: string | null;
  mix: Record<string, number>; days: Day[]; since: string; price: number };

const CELL: Record<string, string> = { "Long build-up": "bg-up text-white", "Short covering": "bg-up/30 text-up",
  "Short build-up": "bg-down text-white", "Long unwinding": "bg-down/30 text-down" };
const ABBR: Record<string, string> = { "Long build-up": "LB", "Short covering": "SC", "Short build-up": "SB", "Long unwinding": "LU" };

/** Futures build-up day by day: is today's reading a habit or a one-off? */
export function CycleView() {
  const seg = useScanUI((s) => s.seg);
  const { data, refetch } = useQuery({ queryKey: ["cycle"], queryFn: () => api.get<JobResp<Cyc[]>>("/api/cycle"),
    refetchInterval: (q) => (q.state.data?.result ? 120_000 : 4000) });
  const [lab, setLab] = useState("");
  const [minStreak, setMinStreak] = useState(1);
  const [sort, setSort] = useState<"streak" | "symbol">("streak");
  const [q, setQ] = useState("");
  const { setSymbol } = useUI();
  const [, go] = useRoute();
  const rows = useMemo(() => (data?.result || []).filter((r) => r.segment === seg), [data, seg]);
  const f = rows.filter((r) => (!lab || r.label === lab) && r.streak >= minStreak && (!q || r.symbol.includes(q.toUpperCase())))
    .sort((a, b) => (sort === "streak" ? b.streak - a.streak || a.symbol.localeCompare(b.symbol) : a.symbol.localeCompare(b.symbol)));
  const days = useMemo(() => [...new Set(rows.flatMap((r) => r.days.map((d) => d.day)))].sort().slice(-10), [rows]);

  if (seg === "Commodity") return <div className="card px-4 py-8 text-center text-sm text-muted">The build-up cycle covers NSE/BSE index and stock futures. Switch to Indices or Stocks.</div>;
  if (!data?.result) return <JobLoading job={data} what="Loading daily futures open interest" />;
  const since = rows[0]?.since;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">Each day's futures reading from price and open interest (OI summed over the live contracts, so the monthly roll doesn't count as new positions):
        <b className="text-up"> LB</b> long build-up (price ▲ OI ▲) · <b className="text-up">SC</b> short covering (price ▲ OI ▼) · <b className="text-down">SB</b> short build-up (price ▼ OI ▲) · <b className="text-down">LU</b> long unwinding (price ▼ OI ▼).
        {since && ` History starts after the ${new Date(since + "T00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} expiry and grows each day.`}</p>
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Today's reading</span>
          <div className="flex flex-wrap gap-1">
            {BUILDUPS.map((b) => {
              const n = rows.filter((r) => r.label === b).length, d = BUILDUP_DIR[b];
              return <button key={b} onClick={() => setLab(lab === b ? "" : b)} className={clsx("chip border py-1 transition", lab === b ? (d > 0 ? "border-up bg-up/15 text-up" : "border-down bg-down/15 text-down") : "border-line text-muted hover:text-ink")}>
                {d > 0 ? "▲" : "▼"} {b} <span className="text-faint">{n}</span></button>;
            })}
          </div>
        </div>
        <Field label="Streak at least"><select className="input w-24" value={minStreak} onChange={(e) => setMinStreak(Number(e.target.value))}>{[1, 2, 3, 4, 5].map((x) => <option key={x} value={x}>{x} day{x > 1 ? "s" : ""}</option>)}</select></Field>
        <Field label="Sort"><select className="input w-28" value={sort} onChange={(e) => setSort(e.target.value as "streak" | "symbol")}><option value="streak">Streak</option><option value="symbol">Symbol</option></select></Field>
        <Field label="Search"><input className="input w-32" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol" /></Field>
        <JobStamp job={data} onRefresh={() => api.get("/api/cycle?force=true").then(() => refetch())} />
      </div>
      <div className="card overflow-hidden">
        <div className="scroll-thin overflow-x-auto">
          <table className="w-full min-w-[980px] text-[13px]">
            <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
              <tr>
                <th className="px-3 py-2 text-left font-semibold">Symbol</th><th className="px-3 py-2 text-left font-semibold">Today</th>
                <th className="px-3 py-2 text-right font-semibold">Streak</th><th className="px-3 py-2 text-right font-semibold">Last flip</th>
                {days.map((d) => <th key={d} className="w-9 px-0.5 py-2 text-center font-semibold">{new Date(d + "T00:00").toLocaleDateString("en-IN", { day: "numeric", month: "numeric" })}</th>)}
                <th className="px-3 py-2 text-left font-semibold">Mix</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60">
              {f.map((r) => {
                const byDay = Object.fromEntries(r.days.map((d) => [d.day, d]));
                return (
                  <tr key={r.symbol} className="cursor-pointer hover:bg-raised/60" onClick={() => { setSymbol(r.symbol); go("markets"); }}>
                    <td className="px-3 py-2"><div className="font-semibold">{r.symbol}</div><div className="num text-[11px] text-faint">{px(r.price)}</div></td>
                    <td className="px-3"><Buildup label={r.label} /></td>
                    <td className="num px-3 text-right font-semibold">{r.streak} d</td>
                    <td className="num px-3 text-right text-muted">{r.last_flip ? new Date(r.last_flip + "T00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "—"}</td>
                    {days.map((d) => {
                      const x = byDay[d];
                      return <td key={d} className="px-0.5 py-1 text-center">{x ? (
                        <span title={`${d}: ${x.label} · price ${x.price_chg != null ? x.price_chg.toFixed(2) : "—"}% · OI ${x.oi_chg != null ? x.oi_chg.toFixed(2) : "—"}%`}
                          className={clsx("inline-block w-8 rounded py-0.5 text-[10px] font-bold", CELL[x.label] || "bg-raised text-faint")}>{ABBR[x.label] || "—"}</span>) : <span className="text-faint">·</span>}</td>;
                    })}
                    <td className="px-3">
                      <div className="flex h-2 w-28 overflow-hidden rounded-full bg-raised" title={BUILDUPS.map((b) => `${b}: ${r.mix[b] || 0}`).join(" · ")}>
                        {BUILDUPS.map((b) => <span key={b} className={CELL[b].split(" ")[0]} style={{ width: `${(100 * (r.mix[b] || 0)) / Math.max(1, r.days.length)}%` }} />)}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!f.length && <div className="px-4 py-8 text-center text-sm text-muted">Nothing matches.</div>}
      </div>
    </div>
  );
}
