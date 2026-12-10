import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, GitCompareArrows } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI, useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { pct, px, tone } from "../lib/format";
import { SectionHead } from "./Scanner";
import { JobLoading, JobStamp, type JobResp } from "./TriggersView";

type Trap = { symbol: string; segment: "Index" | "Stock"; side: string; dir: number; wall: number; wall_oi: number; still_open: number;
  beyond: number; price: number; chg: number; expiry: string; stage?: string; day?: string; entry?: number; now?: number | null;
  ret?: number | null; sessions?: number };

/** Option writers caught on the wrong side: yesterday's biggest wall near the price broken today. */
export function TrapsView() {
  const seg = useScanUI((s) => s.seg);
  const { data, refetch } = useQuery({ queryKey: ["traps"],
    queryFn: () => api.get<JobResp<{ traps: Trap[]; trap_history: Trap[]; market_open: boolean }>>("/api/traps"),
    refetchInterval: (q) => (q.state.data?.result ? 60_000 : 4000) });
  const now = useMemo(() => (data?.result?.traps || []).filter((t) => t.segment === seg), [data, seg]);
  const hist = useMemo(() => (data?.result?.trap_history || []).filter((t) => t.segment === seg), [data, seg]);
  const scored = hist.filter((t) => t.sessions && t.ret != null);
  const hit = scored.filter((t) => (t.ret ?? 0) > 0).length;

  if (seg === "Commodity") return <div className="card px-4 py-8 text-center text-sm text-muted">The trap indicator covers NSE/BSE indices and F&O stocks. Switch to Indices or Stocks.</div>;
  if (!data?.result) return <JobLoading job={data} what="Looking for trapped option writers" />;
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted">Writers defend the strike where they hold the most open interest. When price breaks <b>yesterday's</b> biggest wall near the money
        (within twice the expected move) by more than {0.25}% and closes the day in that direction, those writers are losing and may have to buy back, which can push price further:
        <b className="text-up"> call writers trapped</b> = bullish, <b className="text-down">put writers trapped</b> = bearish. During market hours a trap is <i>forming</i>; after the close it is <i>confirmed</i> and followed below.
        This is analysis, not financial advice.</p>
      <div className="flex items-center"><SectionHead title={data.result.market_open ? "Forming now" : "Confirmed at the last close"} count={now.length} />
        <JobStamp job={data} onRefresh={() => api.get("/api/traps?force=true").then(() => refetch())} /></div>
      {now.length ? <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{now.map((t) => <TrapCard key={t.symbol} t={t} />)}</div>
        : <div className="card px-4 py-8 text-center text-sm text-muted">No traps right now.</div>}

      <div className="flex items-baseline gap-3"><SectionHead title="Confirmed traps, last 15 sessions" count={hist.length} />
        {scored.length > 0 && <span className="text-xs text-muted">{hit} of {scored.length} moving in the signal's direction so far</span>}</div>
      {hist.length ? (
        <div className="card overflow-hidden">
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full min-w-[720px] text-[13px]">
              <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
                <tr>{["Day", "Symbol", "Trap", "Wall", "Entry (close)", "Now", "Sessions", "Return in signal direction"].map((h, i) =>
                  <th key={h} className={clsx("px-3 py-2 font-semibold", i <= 2 ? "text-left" : "text-right")}>{h}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-line/60">
                {hist.map((t) => (
                  <tr key={`${t.day}${t.symbol}`}>
                    <td className="num px-3 py-2 text-muted">{new Date(t.day + "T00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td>
                    <td className="px-3 font-semibold">{t.symbol}</td>
                    <td className="px-3"><span className={clsx("chip", t.dir > 0 ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{t.dir > 0 ? "▲ Call writers" : "▼ Put writers"}</span></td>
                    <td className="num px-3 text-right">{t.wall.toLocaleString("en-IN")}</td>
                    <td className="num px-3 text-right">{px(t.entry)}</td><td className="num px-3 text-right">{px(t.now)}</td>
                    <td className="num px-3 text-right text-muted">{t.sessions}</td>
                    <td className={clsx("num px-3 text-right font-semibold", tone(t.ret))}>{t.sessions ? pct(t.ret) : "today"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : <div className="card px-4 py-6 text-center text-xs text-muted">Confirmed traps are saved each day after 15:35 (when the app is opened after the close) and followed here. The list starts today.</div>}
      <p className="text-[10.5px] text-faint">Past results don't guarantee future results, and a short history says little: judge it over many weeks.</p>
    </div>
  );
}

function TrapCard({ t }: { t: Trap }) {
  const { setSymbol } = useUI();
  const openOptions = useScanUI((s) => s.openOptions);
  const [, go] = useRoute();
  const bull = t.dir > 0;
  return (
    <div className={clsx("card border-l-4 p-4", bull ? "border-l-up" : "border-l-down")}>
      <div className="flex items-start justify-between">
        <div><div className="font-semibold">{t.symbol}</div><div className="num text-sm">{px(t.price)} <span className={tone(t.chg)}>{pct(t.chg)}</span></div></div>
        <div className="text-right"><span className={clsx("chip", bull ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{bull ? "▲" : "▼"} {t.side}</span>
          <div className="mt-1 text-[11px] text-muted">{t.stage}</div></div>
      </div>
      <dl className="mt-3 space-y-1 text-[13px]">
        <div className="flex justify-between"><dt className="text-muted">Yesterday's {bull ? "call" : "put"} wall</dt><dd className="num font-semibold">{t.wall.toLocaleString("en-IN")} <span className="text-[11px] font-normal text-faint">{fmtOI(t.wall_oi)}</span></dd></div>
        <div className="flex justify-between"><dt className="text-muted">Price beyond the wall</dt><dd className="num">{t.beyond.toFixed(2)}%</dd></div>
        <div className="flex justify-between"><dt className="text-muted">Writers still in</dt><dd className="num" title="Today's OI at the wall as a share of yesterday's">{t.still_open}% of yesterday's OI</dd></div>
      </dl>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <button className="btn-ghost border border-line py-1.5 text-xs" onClick={() => { setSymbol(t.symbol); go("markets"); }}><BarChart3 size={14} />Chart</button>
        <button className="btn-ghost border border-line py-1.5 text-xs" onClick={() => openOptions(t.symbol, t.segment, "oichange")}><GitCompareArrows size={14} />OI change</button>
      </div>
    </div>
  );
}
