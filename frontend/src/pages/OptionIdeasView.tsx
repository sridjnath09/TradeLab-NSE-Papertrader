import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BarChart3, ChevronDown, ChevronRight, Clock, Plus } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { usePortfolio } from "../lib/portfolio";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { JobLoading, JobStamp, type JobResp } from "../components/Job";
import { Level } from "./SwingView";

type Rec = { n: number; pop?: number; avg_r?: number };
export type Opt = { contract: { key: string; symbol: string; expiry: string; days_left: number; strike: number; side: "CE" | "PE"; lot: number };
  spot: number; shift?: number; levels?: { entry: number; stop: number; t1: number; t2: number }; premium: number; bid: number | null; ask: number | null; ltp: number | null; spread_pct: number | null; iv: number; hv20: number | null;
  delta: number | null; theta: number | null; volume: number; oi: number; est: { entry: number; stop: number; t1: number; t2: number }; hold_days: number;
  per_lot: { cost: number; now: number; risk: number; t1: number; t2: number; theta: number }; stop_pct: number | null; t1_pct: number | null; t2_pct: number | null;
  quotes_live: boolean; breakeven: number; warnings: string[]; tradable: boolean;
  spread: { sell_strike: number; sell_premium: number; debit: number; max_profit: number; cost_lot: number; max_profit_lot: number; breakeven: number } | null };
export type Pick = { symbol: string; name?: string; sector?: string; key: string; side: 1 | -1; score: number; entry: number; stop: number; t1: number; t2: number;
  risk_pct: number; pop: number | null; pop_lo: number | null; pop_hi: number | null; pop_n: number; avg_r: number | null; hold_med: number | null;
  hold_p25: number | null; hold_p75: number | null; option: Opt };
export type PlanRules = { valid: number; max_hold: number; t1_r: number; t2_r: number };
type Variant = { key: string; label: string; train: Rec; test: Rec };
type Result = { rows: Pick[]; checked: number; skipped?: number; error?: string; asof: number; signal_date: string; universe: number; chosen: string;
  variants: Variant[]; split: string; history_from: string; plan: { valid: number; max_hold: number; t1_r: number; t2_r: number } };
type Resp = { status: "ready" | "loading"; busy: boolean; progress: [number, number, string]; error: string | null; result: Result | null };

const day = (s: string | null) => (s ? new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "—");
const yr = (s: string) => new Date(s + "T00:00").getFullYear();
const rr = (x: number | null | undefined) => (x == null ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(2)}R`);
const pc = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(100 * x)}%`);
const inr = (x: number | null | undefined) => (x == null ? "—" : `₹${Math.round(x).toLocaleString("en-IN")}`);

/** Stock option ideas: the futures engine's long / short signals, each planned as an option BUY (calls for longs, puts
 *  for shorts). Chains are fetched only here, for the top few signals. */
export function OptionIdeasView() {
  const { data, refetch } = useQuery({ queryKey: ["option-ideas"], queryFn: () => api.get<Resp>("/api/options-ideas"),
    refetchInterval: (q) => (q.state.data?.status === "ready" && !q.state.data.busy ? 120_000 : 4000), staleTime: 60_000, gcTime: 30 * 60_000 });
  const res = data?.result;
  const job: JobResp<unknown> | undefined = data && { result: null, asof: res?.asof ?? null, error: data.error, busy: data.busy,
    progress: [data.progress[0], data.progress[1]] };
  const { data: pf } = usePortfolio();
  const quotes = useQuotes((s) => s.quotes);
  useLive((res?.rows || []).flatMap((p) => [p.key, p.option.contract.key]));
  if (!res) return <JobLoading job={job} what={data?.progress[2] || "Finding the stock signals"} />;
  const ch = res.variants.find((v) => v.key === res.chosen);
  const live = res.rows.some((r) => r.option.quotes_live);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-muted">Signals from the {day(res.signal_date)} close · {res.universe} F&O stocks · option chains checked for the top {res.checked}
          {!live && res.rows.length > 0 && " · market closed: option quotes are from the last session"}</span>
        {job && <JobStamp job={job} onRefresh={() => api.get("/api/options-ideas?force=true").then(() => refetch())} />}
      </div>
      {ch && <div className={clsx("flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]", (ch.test.avg_r ?? 0) < 0 ? "border-warn/40 bg-warn/10" : "border-line bg-raised/50")}>
        <AlertTriangle size={16} className={clsx("mt-0.5 shrink-0", (ch.test.avg_r ?? 0) < 0 ? "text-warn" : "text-muted")} />
        <div>
          <b>Read this first:</b> these use the same stock signals as Futures. On data the rules were never tuned on ({day(res.split)} {yr(res.split)} onward) those signals
          made <b className={(ch.test.avg_r ?? 0) < 0 ? "text-down" : "text-up"}>{rr(ch.test.avg_r)}</b> a trade on the stock ({pc(ch.test.pop)} in profit).
          The options themselves were <b>not backtested</b>: their result also depends on implied volatility and time decay. Premiums at the stop and targets are
          estimates (today's IV, after the typical holding time). Buying options limits the loss to the premium paid. This is analysis, not financial advice.
        </div>
      </div>}
      {res.error && <div className="card px-4 py-6 text-center text-sm text-muted">{res.error}</div>}
      {!res.error && (res.rows.length === 0
        ? <div className="card px-4 py-8 text-center text-sm text-muted">No stock signal with a tradable option on {day(res.signal_date)}. Five is a ceiling, not a quota.</div>
        : <div className="grid gap-3 xl:grid-cols-2">
          {res.rows.map((p, i) => <OptionCard key={p.key + p.side} p={p} rank={i + 1} spot={quotes[p.key]?.ltp} prem={quotes[p.option.contract.key]?.ltp}
            equity={pf?.account.equity ?? 0} plan={res.plan} />)}
        </div>)}
      <p className="text-[10px] leading-relaxed text-faint">
        How each idea is built: the stock signal (trend, ADX, strength vs Nifty, liquidity, and the "{ch?.label}" entry, mirrored for shorts) gives the stock's trigger,
        stop (1.5 ATR), T1 = {res.plan.t1_r}R and T2 = {res.plan.t2_r}R, valid {res.plan.valid} sessions, out by session {res.plan.max_hold}. The option is a call for a long and a put for a short, on the
        first monthly expiry at least 20 days away, at the strike whose delta is nearest 0.55 (slightly in the money: follows the stock, decays slower than cheap
        out-of-the-money options). Exit on the STOCK's levels; the premium figures show what that is likely to mean for the option. The spread alternative buys the
        same strike and sells the one nearest the stock's T2: cheaper and less hurt by falling IV, but the profit is capped. Odds are the stock signal's record
        from the replay. Liquidity: wide bid/ask spreads or no trades make the real fill worse than shown. Paper trading only.
      </p>
    </div>
  );
}

/** One option-buy idea. `under` names what the levels are on: the stock, or (MCX) the option month's futures. */
export function OptionCard({ p, rank, spot, prem, equity, plan, under = "stock" }: { p: Pick; rank: number; spot?: number; prem?: number; equity: number;
  plan: PlanRules; under?: "stock" | "futures" }) {
  const [open, setOpen] = useState(false);
  const { setSymbol, openPad } = useUI();
  const [, go] = useRoute();
  const o = p.option, c = o.contract, long = p.side > 0;
  const L = o.levels ?? { entry: p.entry, stop: p.stop, t1: p.t1, t2: p.t2 };   // in the option's own underlying
  const s = spot ?? o.spot;
  const triggered = long ? s >= L.entry : s <= L.entry;
  const U = under === "stock" ? "Stock" : "Futures", u = under;
  const riskShare = equity > 0 ? o.per_lot.risk / equity : null;
  const costShare = equity > 0 ? o.per_lot.cost / equity : null;
  const lots2 = "booking half at T1 needs 2 lots";
  return (
    <div className={clsx("card p-4", !o.tradable && "opacity-90")}>
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent/15 text-sm font-bold text-accent">#{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className={clsx("chip font-bold", long ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{long ? "BUY CALL" : "BUY PUT"}</span>
            <span className="text-base font-bold">{p.symbol}</span>
            {p.sector && <span className="truncate text-xs text-muted">{p.sector}</span>}</div>
          <div className="text-xs text-muted"><span className="font-semibold text-ink">{c.symbol}</span> · {c.days_left} days to expiry · lot {c.lot.toLocaleString("en-IN")}</div>
          <div className="text-xs text-muted">Premium <span className="num text-ink">{px(prem ?? o.premium)}</span>
            {o.bid != null && o.ask != null && <span className="num"> (bid {px(o.bid)} / ask {px(o.ask)})</span>} · IV {o.iv}%{o.hv20 != null && ` vs ${o.hv20}% realised`} · delta {o.delta?.toFixed(2) ?? "—"}</div>
          <div className="text-xs text-muted">{U} <span className="num text-ink">{px(s)}</span> · {triggered
            ? <span className={long ? "text-up" : "text-down"}>past the trigger</span>
            : <span>{Math.abs(100 * (L.entry / s - 1)).toFixed(1)}% from the trigger</span>}</div>
        </div>
        <span className="inline-flex gap-1">
          <button title="Chart" className="btn-ghost p-1.5" onClick={() => { setSymbol(p.symbol); go("markets"); }}><BarChart3 size={16} /></button>
          <button title={`Paper buy this ${long ? "call" : "put"}`} className="btn-ghost p-1.5"
            onClick={() => openPad({ symbol: p.symbol, side: long ? "BUY" : "SELL", kind: "OPT", product: "NRML",
              option: { expiry: c.expiry, strike: c.strike, slPct: o.stop_pct ?? 40, tgPct: o.t1_pct ?? 50 } })}><Plus size={16} /></button>
        </span>
      </div>
      {o.warnings.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{o.warnings.map((w) => <span key={w} className="chip bg-warn/15 text-[11px] text-warn">{w}</span>)}</div>}

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Level label={`Buy when ${u} ${long ? ">" : "<"}`} v={L.entry} sub={`option ≈ ${px(o.est.entry)} · ${plan.valid} sessions`} />
        <Level label={`Exit if ${u} hits`} v={L.stop} sub={`option ≈ ${px(o.est.stop)} (−${o.stop_pct}%)`} tone={long ? "down" : "up"} />
        <Level label="T1 · book half" v={L.t1} sub={`option ≈ ${px(o.est.t1)} (+${o.t1_pct}%)`} tone={long ? "up" : "down"} />
        <Level label="T2 · exit rest" v={L.t2} sub={`option ≈ ${px(o.est.t2)} (+${o.t2_pct}%)`} tone={long ? "up" : "down"} />
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 text-[12.5px] sm:grid-cols-3">
        <div className={clsx("rounded-lg px-3 py-2", riskShare != null && riskShare > 0.02 ? "bg-warn/10" : "bg-raised/60")}>
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">One lot</div>
          <div className="mt-0.5 text-lg font-bold">{inr(o.per_lot.cost)} <span className="text-xs font-normal text-muted">to buy</span></div>
          <div className="text-[11px] text-muted">≈ {inr(o.per_lot.risk)} lost at the stop · most you can lose {inr(o.per_lot.cost)} · T1 {inr(o.per_lot.t1)}, T2 {inr(o.per_lot.t2)} · {lots2}</div>
          {riskShare != null && <div className={clsx("text-[11px]", riskShare > 0.02 ? "font-semibold text-warn" : "text-muted")}>
            stop-out = {(100 * riskShare).toFixed(1)}% of your paper capital{costShare != null && ` (premium ${(100 * costShare).toFixed(1)}%)`}</div>}
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{U} signal's odds</div>
          <div className="mt-0.5 text-lg font-bold">{p.pop == null ? "—" : pc(p.pop)}</div>
          <div className="text-[11px] text-muted">{p.pop == null ? `only ${p.pop_n} past signals: too few to estimate odds` : <>likely {pc(p.pop_lo)}–{pc(p.pop_hi)} · {p.pop_n} past setups · avg {rr(p.avg_r)}</>} on the {u} (options not backtested)</div>
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted"><Clock size={11} />Expected holding</div>
          <div className="mt-0.5 text-lg font-bold">~{p.hold_med?.toFixed(0) ?? "—"} sessions</div>
          <div className="text-[11px] text-muted">time decay ≈ {inr(Math.abs(o.per_lot.theta))} a day per lot now; max {plan.max_hold} sessions</div>
        </div>
      </div>

      {o.spread && <div className="mt-3 rounded-lg border border-line px-3 py-2 text-[12px]">
        <span className="font-semibold">Cheaper alternative:</span> buy {c.strike} {c.side}, sell {o.spread.sell_strike} {c.side} · {inr(o.spread.cost_lot)} a lot ·
        max profit {inr(o.spread.max_profit_lot)} if the {u} is {long ? "above" : "below"} {px(o.spread.sell_strike)} at expiry · breakeven {px(o.spread.breakeven)}
      </div>}

      <button className="mt-3 flex items-center gap-1 text-xs font-semibold text-muted hover:text-ink" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Details</button>
      {open && <div className="mt-2 space-y-1 text-[12px] text-muted">
        <div>Breakeven at expiry: {u} {long ? "above" : "below"} <b className="text-ink">{px(o.breakeven)}</b> (strike {c.strike} {long ? "+" : "−"} premium).</div>
        <div>Liquidity at this strike: {o.spread_pct != null ? `bid/ask spread ${o.spread_pct}% of the premium` : "no two-sided quote"} · volume {o.volume.toLocaleString("en-IN")} · open interest {o.oi.toLocaleString("en-IN")}.</div>
        <div>Premium estimates assume IV stays at {o.iv}%. If IV falls (common after results or a calm spell) the option gains less than shown, even when the {u} moves your way.</div>
        <div>{U} plan: stop {p.risk_pct.toFixed(1)}% away (1.5 ATR); the option moves about {Math.abs(o.delta ?? 0.5).toFixed(2)} for each ₹1 of the {u} at first, more as it goes into the money.</div>
        {!!o.shift && <div>The option settles on the {c.expiry.slice(0, 7)} futures, which trade {px(Math.abs(o.shift))} {o.shift > 0 ? "above" : "below"} the front month: the levels above are shifted by that gap.</div>}
      </div>}
    </div>
  );
}
