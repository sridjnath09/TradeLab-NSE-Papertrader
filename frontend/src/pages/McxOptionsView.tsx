import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Loader2, RefreshCw, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { usePortfolio } from "../lib/portfolio";
import { px } from "../lib/format";
import { OptionCard, type Opt, type PlanRules } from "./OptionIdeasView";

type Rec = { n: number; pop?: number; avg_r?: number };
type Row = { symbol: string; key: string; side: 1 | -1; signal: boolean; score: number; close: number; entry: number; stop: number; t1: number; t2: number;
  risk_pct: number; adx: number; rsi: number; signal_date: string; missing: string[]; pop: number | null; pop_lo: number | null; pop_hi: number | null;
  pop_n: number; avg_r: number | null; hold_med: number | null; hold_p25: number | null; hold_p75: number | null; option?: Opt | null };
type Resp = { rows: Row[]; variant: string; variant_label: string; signal_date: string | null; history_from: string | null; plan: PlanRules;
  rules: string[]; min_n: number; asof: number; stats: { all: Rec; long: Rec; short: Rec } };

const day = (s: string | null) => (s ? new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const NAME: Record<string, string> = { CRUDEOIL: "Crude oil", NATURALGAS: "Natural gas" };

/** MCX option ideas: Crude oil and Natural gas, option BUYS on the futures signal (same rules as stock futures). */
export function McxOptionsView() {
  const { data, isLoading, isFetching, error, refetch } = useQuery({ queryKey: ["mcx-options"], queryFn: () => api.get<Resp>("/api/mcx-options"),
    refetchInterval: 300_000, staleTime: 120_000, gcTime: 30 * 60_000 });
  const { data: pf } = usePortfolio();
  const quotes = useQuotes((s) => s.quotes);
  useLive((data?.rows || []).flatMap((r) => [r.key, r.option?.contract.key]));
  if (error) return <div className="card px-4 py-8 text-center text-sm text-muted">{(error as Error).message}</div>;
  if (isLoading || !data) return <div className="card grid h-48 place-items-center text-sm text-muted"><span className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />Checking Crude oil and Natural gas…</span></div>;
  const n = data.stats.all.n;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
        <span>Signals from the {day(data.signal_date)} close · entry rule: {data.variant_label.toLowerCase()}</span>
        <button className="btn-ghost ml-auto p-1.5" title="Check again now" onClick={() => api.get("/api/mcx-options?force=true").then(() => refetch())}>
          <RefreshCw size={14} className={isFetching ? "animate-spin" : ""} /></button>
      </div>
      <div className="flex items-start gap-2.5 rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-[13px]">
        <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" />
        <div><b>Read this first:</b> the rules are the stock-futures rules applied to each commodity's front-month futures. MCX history stored here starts in
          2025, so only <b>{n} past signal{n === 1 ? "" : "s"}</b> exist since {day(data.history_from)}: too few for odds (shown only from {data.min_n}). The options were
          not backtested; premiums at the levels are estimates (today's IV, after the typical holding time). Buying options limits the loss to the premium.
          This is analysis, not financial advice.</div>
      </div>
      <div className="grid gap-3 xl:grid-cols-2">
        {data.rows.map((r, i) => r.signal && r.option
          ? <OptionCard key={r.symbol} p={{ ...r, name: NAME[r.symbol], sector: NAME[r.symbol], option: r.option }} rank={i + 1} under="futures"
              prem={quotes[r.option.contract.key]?.ltp} equity={pf?.account.equity ?? 0} plan={data.plan} />
          : <Waiting key={r.symbol} r={r} ltp={quotes[r.key]?.ltp} />)}
      </div>
      <p className="text-[10px] leading-relaxed text-faint">
        Rules on the daily futures chart (all must hold, mirrored for shorts): {data.rules.join(" · ")} · entry: {data.variant_label.toLowerCase()} (the rule chosen out of
        sample on F&O stocks). Plan: stop order 0.1% beyond the signal day's high (low), valid {data.plan.valid} sessions; book half at {data.plan.t1_r}R, the rest at
        {" "}{data.plan.t2_r}R or by session {data.plan.max_hold}. The option is a call for a long, a put for a short, on the first monthly expiry at least 15 days away, strike
        with delta nearest 0.55; MCX options settle on their own month's futures, so levels are shifted onto it. Exit on the futures levels. Paper trading only.
      </p>
    </div>
  );
}

function Waiting({ r, ltp }: { r: Row; ltp?: number }) {
  const long = r.side > 0;
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="chip bg-raised font-bold text-muted">NO SIGNAL</span>
        <span className="text-base font-bold">{NAME[r.symbol] ?? r.symbol}</span>
        <span className="text-xs text-muted">futures {px(ltp ?? r.close)} · closest to a {long ? "long (call)" : "short (put)"} setup</span>
      </div>
      <div className="mt-3 text-[12.5px]">
        <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted">Still missing on the {day(r.signal_date)} close</div>
        {r.missing.map((m) => <div key={m} className="flex items-start gap-1.5 text-muted"><X size={14} className="mt-px shrink-0 text-down" />{m}</div>)}
      </div>
      <p className="mt-3 text-[11.5px] text-muted">When every rule holds at a daily close, this card turns into a {long ? "call" : "put"} plan with strike, premium levels and cost per lot.
        For reference, today's levels would be: trigger {px(r.entry)}, stop {px(r.stop)} ({r.risk_pct.toFixed(1)}%), T2 {px(r.t2)} (front-month futures).</p>
      <div className={clsx("mt-2 text-[11px] text-faint")}>ADX {r.adx.toFixed(0)} · RSI {r.rsi.toFixed(0)} · score {r.score.toFixed(0)}/100</div>
    </div>
  );
}
