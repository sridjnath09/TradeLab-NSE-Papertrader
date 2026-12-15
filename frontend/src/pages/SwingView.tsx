import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BarChart3, Check, ChevronDown, ChevronRight, Clock, Plus } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { usePortfolio } from "../lib/portfolio";
import { useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { JobLoading, JobStamp, type JobResp } from "../components/Job";

type Rec = { n: number; wins?: number; pop?: number; pop_lo?: number; pop_hi?: number; avg_r?: number; hit_t1?: number; hit_t2?: number;
  hold_med?: number; hold_p25?: number; hold_p75?: number; hold_win_med?: number | null; trigger_rate?: number };
type Pick = { symbol: string; name: string; sector: string; key: string; score: number; band: number; signal_date: string; close: number;
  entry: number; stop: number; t1: number; t2: number; risk_pct: number; atr: number; rsi: number; new_high: boolean; room: number | null;
  vol_x: number | null; rs: number; mkt: boolean; parts: Record<string, number>; pop: number | null; pop_lo: number | null; pop_hi: number | null;
  pop_n: number; avg_r: number | null; hold_med: number | null; hold_p25: number | null; hold_p75: number | null; hold_win_med: number | null;
  hit_t1: number | null; own: { n: number; wins: number; avg_r: number | null };
  active: { signal_date: string; status: string; source: string; half: boolean } | null };
type Near = { symbol: string; name: string; sector: string; key: string; score: number; close: number; entry: number; stop: number; missing: string };
type Band = Rec & { band: number; lo: number; hi: number };
type Result = { asof: number; signal_date: string; picks: Pick[]; near: Near[]; universe: number; edges: number[]; bands: Band[]; overall: Rec;
  market_split: { up?: Rec; down?: Rec }; market: { up: boolean; nifty: number; ema50: number }; history_from: string; setups: number;
  rules: { key: string; label: string }[]; plan: { valid: number; max_hold: number; t1_r: number; t2_r: number } };
type Resp = { status: "ready" | "loading"; busy: boolean; progress: [number, number, string]; error: string | null; result: Result | null };
type Row = { id: number; signal_date: string; rank: number; symbol: string; key: string; score: number; entry: number; stop: number; t1: number; t2: number;
  risk_pct: number; source: "live" | "backfill"; status: string; status_text: string; fill_date: string | null; fill: number | null;
  exit_date: string | null; exit: number | null; r: number | null; held: number | null; half: boolean };
type Stats = { picks: number; triggered: number; closed: number; wins: number; win_rate: number | null; avg_r: number | null; total_r: number;
  best: number | null; worst: number | null; hold_med: number | null; open: number; waiting: number; expired: number };
type Hist = { rows: Row[]; all: Stats; live: Stats; backfill: Stats; curve: { date: string; r: number; cum: number; symbol: string }[];
  months: { month: string; n: number; wins: number; total_r: number }[]; since: string | null; live_since: string | null };

const PART_LABEL: Record<string, [string, number]> = { trend: ["Trend", 25], strength: ["Strength vs Nifty", 25], pullback: ["Pullback quality", 20],
  room: ["Room to run", 15], volume: ["Bounce volume", 10], market: ["Market", 5] };
const kept = { view: "picks" as "picks" | "track", src: "all" as "all" | "live" | "backfill", st: "all" };
const day = (s: string | null) => (s ? new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "—");
const rr = (x: number | null | undefined, d = 2) => (x == null ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}R`);
const pc = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(100 * x)}%`);

/** Swing top 5: stocks passing every rule on the daily chart, with plan, odds from the replay, and the track record. */
export function SwingView() {
  const seg = useScanUI((s) => s.seg), setSeg = useScanUI((s) => s.setSeg);
  const [view, setView] = useState(kept.view);
  Object.assign(kept, { view });
  const { data, refetch } = useQuery({ queryKey: ["swing"], queryFn: () => api.get<Resp>("/api/swing"),
    refetchInterval: (q) => (q.state.data?.status === "ready" && !q.state.data.busy ? 120_000 : 4000), staleTime: 60_000, gcTime: 30 * 60_000 });
  const res = data?.result;
  const job: JobResp<unknown> | undefined = data && { result: null, asof: res?.asof ?? null, error: data.error, busy: data.busy,
    progress: [data.progress[0], data.progress[1]] };

  if (seg !== "Stock") return <div className="card px-4 py-8 text-center text-sm text-muted">Swing picks cover stocks.{" "}
    <button className="font-semibold text-accent hover:underline" onClick={() => setSeg("Stock")}>Switch to Stocks</button></div>;
  if (!res) return <JobLoading job={job} what={data?.progress[2] || "Replaying the swing rules on every stock"} />;
  const o = res.overall;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="seg w-60">
          <button data-on={view === "picks"} onClick={() => setView("picks")}>Today's picks</button>
          <button data-on={view === "track"} onClick={() => setView("track")}>Track record</button>
        </div>
        <span className="text-xs text-muted">Signals from the {day(res.signal_date)} close · {res.universe} stocks · Nifty {res.market.up ? "above" : "below"} its 50 EMA</span>
        {job && <JobStamp job={job} onRefresh={() => api.get("/api/swing?force=true").then(() => refetch())} />}
      </div>
      {o.n > 0 && (
        <div className={clsx("flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]", (o.avg_r ?? 0) < 0 ? "border-warn/40 bg-warn/10" : "border-line bg-raised/50")}>
          <AlertTriangle size={16} className={clsx("mt-0.5 shrink-0", (o.avg_r ?? 0) < 0 ? "text-warn" : "text-muted")} />
          <div>
            <b>How these rules have done:</b> {o.n.toLocaleString("en-IN")} triggered setups from {day(res.history_from)} {new Date(res.history_from).getFullYear()} to now:{" "}
            <b>{pc(o.pop)}</b> closed in profit, average <b className={(o.avg_r ?? 0) < 0 ? "text-down" : "text-up"}>{rr(o.avg_r)}</b> per trade after costs
            {(o.avg_r ?? 0) < 0 ? " — a losing record overall: more small losses than the wins made up for." : "."}{" "}
            Use these for study and paper trading; the track record below keeps score. This is analysis, not financial advice.
          </div>
        </div>
      )}
      {view === "picks" ? <Picks res={res} /> : <Track />}
    </div>
  );
}

function Picks({ res }: { res: Result }) {
  const { data: pf } = usePortfolio();
  const equity = pf?.account.equity ?? 0;
  const quotes = useQuotes((s) => s.quotes);
  useLive([...res.picks.slice(0, 5), ...res.near].map((p) => p.key));
  const picks = res.picks.slice(0, 5);
  return (
    <div className="space-y-4">
      {picks.length === 0 ? <div className="card px-4 py-8 text-center text-sm text-muted">No stock passed every rule on {day(res.signal_date)}. The rules are strict on purpose; check "Almost there" below.</div>
        : <>
          {picks.length < 5 && <p className="text-xs text-muted">Only {picks.length} stock{picks.length === 1 ? "" : "s"} passed every rule on {day(res.signal_date)}. Five is a ceiling, not a quota.</p>}
          <div className="grid gap-3 xl:grid-cols-2">
            {picks.map((p, i) => <PickCard key={p.key} p={p} rank={i + 1} ltp={quotes[p.key]?.ltp} equity={equity} res={res} />)}
          </div>
        </>}
      {res.near.length > 0 && <div className="card overflow-hidden">
        <div className="px-4 pb-1 pt-3 text-sm font-semibold">Almost there <span className="font-normal text-muted">· one rule short on {day(res.signal_date)}: a watchlist, not picks</span></div>
        <div className="scroll-thin overflow-x-auto"><table className="w-full min-w-[560px] text-[13px]">
          <thead className="text-[10px] uppercase tracking-wide text-muted"><tr>{["Symbol", "Missing", "Score", "LTP", "Would buy above"].map((h, i) =>
            <th key={h} className={clsx("px-3 py-2 font-semibold", i < 2 ? "text-left" : "text-right", i === 0 && "pl-4")}>{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-line/60">{res.near.map((n) => (
            <tr key={n.key}><td className="py-2 pl-4 pr-3"><div className="font-semibold">{n.symbol}</div><div className="text-[10.5px] text-faint">{n.sector}</div></td>
              <td className="px-3 text-muted">{n.missing}</td><td className="num px-3 text-right">{n.score.toFixed(0)}</td>
              <td className="num px-3 text-right">{px(quotes[n.key]?.ltp ?? n.close)}</td><td className="num px-3 text-right">{px(n.entry)}</td></tr>))}</tbody>
        </table></div>
      </div>}
      <BandTable res={res} />
      <Footer res={res} />
    </div>
  );
}

function PickCard({ p, rank, ltp, equity, res }: { p: Pick; rank: number; ltp?: number; equity: number; res: Result }) {
  const [open, setOpen] = useState(false);
  const { setSymbol, openPad } = useUI();
  const [, go] = useRoute();
  const R = p.entry - p.stop;
  const qty = equity > 0 && R > 0 ? Math.floor((0.01 * equity) / R) : 0;
  const price = ltp ?? p.close;
  const toTrigger = 100 * (p.entry / price - 1);
  return (
    <div className="card p-4">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent/15 text-sm font-bold text-accent">#{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2"><span className="text-base font-bold">{p.symbol}</span>
            <span className="truncate text-xs text-muted">{p.name && !/^\d+$/.test(p.name) ? `${p.name} · ` : ""}{p.sector}</span></div>
          <div className="text-xs text-muted">Score <b className="text-ink">{p.score.toFixed(0)}</b>/100 · LTP <span className="num text-ink">{px(price)}</span>{" "}
            {price >= p.entry ? <span className="text-up">· above the trigger</span> : <span>· {toTrigger.toFixed(1)}% below the trigger</span>}</div>
          {p.active && <div className="mt-1 inline-block rounded-md bg-accent/10 px-2 py-0.5 text-[11px] text-accent">
            Already an active pick from {day(p.active.signal_date)} ({p.active.status === "OPEN" ? (p.active.half ? "in trade, T1 booked" : "in trade") : "waiting for entry"}): tracked once, not added again</div>}
        </div>
        <span className="inline-flex gap-1">
          <button title="Chart" className="btn-ghost p-1.5" onClick={() => { setSymbol(p.symbol); go("markets"); }}><BarChart3 size={16} /></button>
          <button title="Paper buy with this plan" className="btn-ghost p-1.5" onClick={() => openPad({ symbol: p.symbol, side: "BUY",
            plan: { dir: 1, how: "Buy above (breakout trigger)", entry: p.entry, sl: p.stop, risk_pct: p.risk_pct, targets: [p.t1, p.t2], rr: [res.plan.t1_r, res.plan.t2_r] } })}><Plus size={16} /></button>
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Level label="Buy above" v={p.entry} sub={`valid ${res.plan.valid} sessions`} />
        <Level label="Stop-loss" v={p.stop} sub={`−${p.risk_pct.toFixed(1)}% · 1R`} tone="down" />
        <Level label="T1 · book half" v={p.t1} sub={`+${(100 * (p.t1 / p.entry - 1)).toFixed(1)}% · then stop to entry`} tone="up" />
        <Level label="T2 · exit rest" v={p.t2} sub={`+${(100 * (p.t2 / p.entry - 1)).toFixed(1)}% · or day ${res.plan.max_hold} close`} tone="up" />
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 text-[12.5px] sm:grid-cols-3">
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Probability of profit</div>
          <div className="mt-0.5 text-lg font-bold">{pc(p.pop)}</div>
          <div className="text-[11px] text-muted">likely {pc(p.pop_lo)}–{pc(p.pop_hi)} · {p.pop_n} past setups with a similar score · avg {rr(p.avg_r)}</div>
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted"><Clock size={11} />Expected holding</div>
          <div className="mt-0.5 text-lg font-bold">~{p.hold_med?.toFixed(0) ?? "—"} sessions</div>
          <div className="text-[11px] text-muted">half took {p.hold_p25?.toFixed(0)}–{p.hold_p75?.toFixed(0)}; winners ~{p.hold_win_med?.toFixed(0) ?? "—"}; max {res.plan.max_hold}</div>
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Size for 1% risk</div>
          <div className="mt-0.5 text-lg font-bold">{qty ? `${qty.toLocaleString("en-IN")} shares` : "—"}</div>
          <div className="text-[11px] text-muted">{qty ? `₹${Math.round(qty * p.entry).toLocaleString("en-IN")} position, ₹${Math.round(qty * R).toLocaleString("en-IN")} at risk` : "paper equity not loaded"}</div>
        </div>
      </div>

      <button className="mt-3 flex items-center gap-1 text-xs font-semibold text-muted hover:text-ink" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Why it qualifies</button>
      {open && <div className="mt-2 grid gap-4 text-[12px] lg:grid-cols-2">
        <div className="space-y-1">{res.rules.map((r) => <div key={r.key} className="flex items-start gap-1.5"><Check size={14} className="mt-px shrink-0 text-up" />{r.label}</div>)}
          <div className="pt-1 text-muted">RSI {p.rsi.toFixed(0)} · {p.new_high ? "at a new 1-year high" : `1-year high ${p.room?.toFixed(1)}R above the entry`} · bounce volume {p.vol_x?.toFixed(1) ?? "—"}× ·
            {" "}{(100 * p.rs).toFixed(1)} pts ahead of Nifty over 3 months{p.own.n >= 3 ? ` · this stock: ${p.own.wins}/${p.own.n} past setups in profit (avg ${rr(p.own.avg_r)})` : ""}</div></div>
        <div className="space-y-1.5">{Object.entries(PART_LABEL).map(([k, [lab, max]]) => (
          <div key={k}><div className="flex justify-between text-muted"><span>{lab}</span><span className="num">{(p.parts[k] ?? 0).toFixed(0)}/{max}</span></div>
            <div className="h-1.5 rounded-full bg-raised"><div className="h-full rounded-full bg-accent" style={{ width: `${(100 * (p.parts[k] ?? 0)) / max}%` }} /></div></div>))}</div>
      </div>}
    </div>
  );
}

export function Level({ label, v, sub, tone }: { label: string; v: number; sub: string; tone?: "up" | "down" }) {
  return <div className="rounded-lg border border-line px-3 py-2"><div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{label}</div>
    <div className={clsx("num text-[15px] font-bold", tone === "up" ? "text-up" : tone === "down" ? "text-down" : "")}>{px(v)}</div>
    <div className="text-[10.5px] text-faint">{sub}</div></div>;
}

function BandTable({ res }: { res: Result }) {
  const best = Math.max(...res.bands.map((b) => b.pop ?? 0));
  return (
    <div className="card overflow-hidden">
      <div className="px-4 pt-3 text-sm font-semibold">Record by score <span className="font-normal text-muted">· every setup that passed all rules since {day(res.history_from)} {new Date(res.history_from).getFullYear()}</span></div>
      <div className="scroll-thin overflow-x-auto"><table className="w-full min-w-[620px] text-[13px]">
        <thead className="text-[10px] uppercase tracking-wide text-muted"><tr>{["Score", "Setups", "In profit", "Reached T1", "Reached T2", "Avg result", "Typical hold"].map((h, i) =>
          <th key={h} className={clsx("px-3 py-2 font-semibold", i === 0 ? "pl-4 text-left" : "text-right")}>{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-line/60">{[...res.bands].reverse().map((b) => (
          <tr key={b.band}><td className="py-2 pl-4 pr-3">{b.lo.toFixed(0)}–{b.hi.toFixed(0)}</td><td className="num px-3 text-right">{b.n}</td>
            <td className={clsx("num px-3 text-right", b.pop === best && "font-semibold")}>{pc(b.pop)}</td><td className="num px-3 text-right">{pc(b.hit_t1)}</td>
            <td className="num px-3 text-right">{pc(b.hit_t2)}</td><td className={clsx("num px-3 text-right", (b.avg_r ?? 0) < 0 ? "text-down" : "text-up")}>{rr(b.avg_r)}</td>
            <td className="num px-3 text-right">{b.hold_med?.toFixed(0)} sessions</td></tr>))}</tbody>
      </table></div>
      <p className="px-4 pb-3 pt-1 text-[11px] text-muted">If higher scores don't show clearly better results here, the ranking is only an ordering, not an edge. Picks are ranked by score; the probability shown with each is its band's record.</p>
    </div>
  );
}

function Footer({ res }: { res: Result }) {
  return <p className="text-[10px] leading-relaxed text-faint">
    Rules (all must hold on the last completed daily bar; long only): {res.rules.map((r) => r.label).join(" · ")}. Plan: buy-stop 0.1% over the signal day's high,
    valid {res.plan.valid} sessions; stop 0.2 ATR under the 5-session low; book half at {res.plan.t1_r}R and move the stop to the entry; exit the rest at {res.plan.t2_r}R,
    at the stop, or at the close of session {res.plan.max_hold}. Odds and holding times replay the same rules on the same stocks ({res.setups.toLocaleString("en-IN")} setups):
    a gap through the stop exits at the open, a bar touching both stop and target counts as a stop, and every result is after a 0.25% round-trip cost. The stock list is today's,
    so names that were delisted or dropped out are missing (survivorship bias): the real record was likely a little worse. The 1R/2R targets were picked from six
    pre-declared variants on Oct 2024–Oct 2025 data and checked on later data; none had a positive average. Past results don't promise future ones. This is analysis, not financial advice. Paper trading only.
  </p>;
}

// ---------------- track record ----------------
function Track() {
  const [src, setSrc] = useState(kept.src);
  const [st, setSt] = useState(kept.st);
  Object.assign(kept, { src, st });
  const { data } = useQuery({ queryKey: ["swing-history"], queryFn: () => api.get<Hist>("/api/swing/history"), refetchInterval: 120_000, staleTime: 60_000 });
  const quotes = useQuotes((s) => s.quotes);
  const rows = useMemo(() => (data?.rows || []).filter((r) => (src === "all" || r.source === src)
    && (st === "all" || (st === "active" ? ["WAITING", "OPEN"].includes(r.status) : st === "closed" ? !["WAITING", "OPEN", "EXPIRED"].includes(r.status) : r.status === "EXPIRED"))), [data, src, st]);
  useLive(rows.filter((r) => r.status === "OPEN" || r.status === "WAITING").map((r) => r.key));
  if (!data) return <div className="card grid h-40 place-items-center text-sm text-muted">Loading the track record…</div>;
  const s = src === "all" ? data.all : data[src];
  const curve = src === "all" ? data.curve : data.curve.filter((c) => rows.some((r) => r.symbol === c.symbol && r.exit_date === c.date));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Picks</span><div className="seg w-72">
          {([["all", "All"], ["live", "Recorded live"], ["backfill", "Rebuilt"]] as const).map(([k, l]) => <button key={k} data-on={src === k} onClick={() => setSrc(k)}>{l}</button>)}
        </div></div>
        <div><span className="label">Status</span><div className="seg w-80">
          {([["all", "All"], ["active", "Active"], ["closed", "Closed"], ["expired", "Expired"]] as const).map(([k, l]) => <button key={k} data-on={st === k} onClick={() => setSt(k)}>{l}</button>)}
        </div></div>
      </div>
      <p className="text-xs text-muted">"Rebuilt" picks are the top 5 the same rules would have chosen each day for the last ~6 months, replayed from the daily bars (no hindsight in the choice; outcomes simulated).
        "Recorded live" picks were saved on the evening they were made{data.live_since ? `, since ${day(data.live_since)}` : " (from today on)"}. Results are in R: 1R = the planned risk, after 0.25% costs.</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <Kpi label="Picks" v={s.picks.toLocaleString("en-IN")} sub={`${s.expired} never triggered`} />
        <Kpi label="Closed" v={s.closed.toLocaleString("en-IN")} sub={`${s.open} open · ${s.waiting} waiting`} />
        <Kpi label="In profit" v={pc(s.win_rate)} sub={`${s.wins} of ${s.closed}`} />
        <Kpi label="Avg result" v={rr(s.avg_r)} tone={s.avg_r} sub="per closed trade" />
        <Kpi label="Total" v={rr(s.total_r, 1)} tone={s.total_r} sub="sum of closed trades" />
        <Kpi label="Best / worst" v={`${rr(s.best, 1)} / ${rr(s.worst, 1)}`} sub="single trade" />
        <Kpi label="Typical hold" v={s.hold_med == null ? "—" : `${s.hold_med} sessions`} sub="closed trades" />
      </div>
      {curve.length > 1 && <Curve pts={curve} />}
      {data.months.length > 0 && src === "all" && <div className="flex flex-wrap gap-2">{data.months.slice(0, 8).map((m) => (
        <div key={m.month} className="rounded-lg border border-line px-3 py-1.5 text-[12px]"><span className="text-muted">{new Date(m.month + "-01").toLocaleDateString("en-IN", { month: "short", year: "2-digit" })}</span>{" "}
          <b className={m.total_r >= 0 ? "text-up" : "text-down"}>{rr(m.total_r, 1)}</b> <span className="text-faint">· {m.wins}/{m.n}</span></div>))}</div>}
      <div className="card overflow-hidden"><div className="scroll-thin max-h-[560px] overflow-auto">
        <table className="w-full min-w-[1000px] text-[13px]">
          <thead className="sticky top-0 bg-raised text-[10px] uppercase tracking-wide text-muted"><tr>{["Signal", "#", "Symbol", "Status", "Entry", "Stop", "T1 / T2", "Filled", "Exited", "Held", "Result", ""].map((h, i) =>
            <th key={h + i} className={clsx("px-2.5 py-2 font-semibold", i <= 3 ? "text-left" : "text-right", i === 0 && "pl-4")}>{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-line/60">{rows.map((r) => {
            const ltp = quotes[r.key]?.ltp, R = r.entry - r.stop;
            const live = r.status === "OPEN" && ltp != null && r.fill != null ? (r.half ? 0.5 * (r.t1 - r.fill) / R + 0.5 * (ltp - r.fill) / R : (ltp - r.fill) / R) : null;
            const res = r.status === "OPEN" ? live ?? r.r : r.r;
            return (
              <tr key={r.id} className="hover:bg-raised/60">
                <td className="whitespace-nowrap py-2 pl-4 pr-2.5">{day(r.signal_date)}</td><td className="px-2.5 text-muted">{r.rank}</td>
                <td className="px-2.5 font-semibold">{r.symbol}</td>
                <td className="px-2.5"><StatusChip r={r} /></td>
                <td className="num px-2.5 text-right">{px(r.entry)}</td><td className="num px-2.5 text-right text-down">{px(r.stop)}</td>
                <td className="num px-2.5 text-right text-up">{px(r.t1)} <span className="text-faint">/</span> {px(r.t2)}</td>
                <td className="num whitespace-nowrap px-2.5 text-right">{r.fill_date ? <>{px(r.fill)}<div className="text-[10.5px] text-faint">{day(r.fill_date)}</div></> : "—"}</td>
                <td className="num whitespace-nowrap px-2.5 text-right">{r.exit_date ? <>{px(r.exit)}<div className="text-[10.5px] text-faint">{day(r.exit_date)}</div></> : r.status === "OPEN" && ltp ? <span className="text-muted">LTP {px(ltp)}</span> : "—"}</td>
                <td className="num px-2.5 text-right">{r.held ?? "—"}</td>
                <td className={clsx("num px-2.5 text-right font-semibold", res == null ? "text-muted" : res > 0 ? "text-up" : res < 0 ? "text-down" : "")}>{rr(res)}{r.status === "OPEN" && <div className="text-[10.5px] font-normal text-faint">open</div>}</td>
                <td className="px-2.5 text-right text-[10.5px] text-faint">{r.source === "backfill" ? "rebuilt" : "live"}</td>
              </tr>);
          })}</tbody>
        </table>
        {!rows.length && <div className="px-4 py-8 text-center text-sm text-muted">Nothing here yet.</div>}
      </div></div>
    </div>
  );
}

export function StatusChip({ r }: { r: { status: string; status_text: string; r: number | null; half: boolean } }) {
  const good = ["T2"].includes(r.status) || (r.r ?? 0) > 0 && !["WAITING", "OPEN"].includes(r.status);
  const bad = r.status === "STOP" || ((r.r ?? 0) < 0 && !["WAITING", "OPEN"].includes(r.status));
  return <span className={clsx("chip whitespace-nowrap", r.status === "OPEN" ? "bg-accent/15 text-accent" : r.status === "WAITING" ? "bg-raised text-ink"
    : r.status === "EXPIRED" ? "bg-raised text-faint" : good ? "bg-up/15 text-up" : bad ? "bg-down/15 text-down" : "bg-raised text-muted")}>
    {r.status === "OPEN" && r.half ? "In trade · T1 booked" : r.status_text}</span>;
}

export function Kpi({ label, v, sub, tone }: { label: string; v: string; sub: string; tone?: number | null }) {
  return <div className="card px-3 py-2.5"><div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{label}</div>
    <div className={clsx("num text-lg font-bold", tone == null ? "" : tone > 0 ? "text-up" : tone < 0 ? "text-down" : "")}>{v}</div>
    <div className="text-[10.5px] text-faint">{sub}</div></div>;
}

export function Curve({ pts }: { pts: { date: string; r: number; cum: number; symbol: string }[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(800);
  useEffect(() => {                                                   // draw at the real width: crisp text, no stretching
    const el = box.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width)))); ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = 200, P = { l: 44, r: 12, t: 14, b: 24 };
  const ys = pts.map((p) => p.cum), lo = Math.min(0, ...ys), hi = Math.max(0, ...ys), span = hi - lo || 1;
  const x = (i: number) => P.l + (i / (pts.length - 1)) * (W - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - lo) / span) * (H - P.t - P.b);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.cum).toFixed(1)}`).join("");
  const ticks = [0, lo, hi].filter((v, i) => i === 0 || Math.abs(y(v) - y(0)) >= 16);   // skip labels that would collide with 0R
  const h = hover != null ? pts[hover] : null;
  const last = pts[pts.length - 1];
  return (
    <div className="card p-3">
      <div className="mb-1 flex items-baseline justify-between px-1"><span className="text-sm font-semibold">Cumulative result (R), by exit date</span>
        <span className="num text-xs text-muted">{h ? `${day(h.date)} · ${h.symbol} ${rr(h.r)} · total ${rr(h.cum, 1)}` : `total ${rr(last.cum, 1)} over ${pts.length} trades`}</span></div>
      <div ref={box} className="w-full"><svg width={W} height={H} className="block" role="img" aria-label={`Cumulative R, ending at ${last.cum.toFixed(1)}R`}
        onPointerLeave={() => setHover(null)} style={{ touchAction: "pan-y" }}
        onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); const fx = ((e.clientX - b.left) / b.width) * W;
          setHover(Math.max(0, Math.min(pts.length - 1, Math.round(((fx - P.l) / (W - P.l - P.r)) * (pts.length - 1))))); }}>
        {ticks.map((v) => <g key={v}><line x1={P.l} x2={W - P.r} y1={y(v)} y2={y(v)} className="stroke-line" strokeDasharray={v === 0 ? "0" : "3 4"} />
          <text x={P.l - 6} y={y(v) + 4} textAnchor="end" className="fill-faint text-[11px]">{v.toFixed(0)}R</text></g>)}
        <path d={path} fill="none" className={last.cum >= 0 ? "stroke-up" : "stroke-down"} strokeWidth={2} strokeLinejoin="round" />
        {h && hover != null && <><line x1={x(hover)} x2={x(hover)} y1={P.t} y2={H - P.b} className="stroke-faint" />
          <circle cx={x(hover)} cy={y(h.cum)} r={4} className={clsx(h.r >= 0 ? "fill-up" : "fill-down", "stroke-surface")} strokeWidth={2} /></>}
        <text x={P.l} y={H - 6} className="fill-faint text-[11px]">{day(pts[0].date)}</text>
        <text x={W - P.r} y={H - 6} textAnchor="end" className="fill-faint text-[11px]">{day(last.date)}</text>
      </svg></div>
    </div>
  );
}
