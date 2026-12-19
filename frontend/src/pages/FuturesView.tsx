import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BarChart3, Check, ChevronDown, ChevronRight, CircleHelp, Clock, Plus, ShieldX } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { usePortfolio } from "../lib/portfolio";
import { useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { px } from "../lib/format";
import { JobLoading, JobStamp, type JobResp } from "../components/Job";
import { Curve, Kpi, Level, StatusChip } from "./SwingView";

type Rec = { n: number; wins?: number; pop?: number; pop_lo?: number; pop_hi?: number; avg_r?: number; hit_t1?: number; hit_t2?: number;
  hold_med?: number; hold_p25?: number; hold_p75?: number; hold_win_med?: number | null };
type OIRead = { label: string; price_chg: number; oi_chg: number; since?: string };
type Pick = { symbol: string; name: string; sector: string; key: string; side: 1 | -1; score: number; rank_score: number; signal_date: string;
  close: number; entry: number; stop: number; t1: number; t2: number; risk_pct: number; rsi: number; adx: number; vol_x: number | null; rs: number;
  mkt: boolean; parts: Record<string, number>; pop: number | null; pop_lo: number | null; pop_hi: number | null; pop_n: number; avg_r: number | null;
  hold_med: number | null; hold_p25: number | null; hold_p75: number | null; hold_win_med: number | null;
  own: { n: number; wins: number; avg_r: number | null };
  contract: { key: string; symbol: string; expiry: string; days_left: number; rolled: boolean; lot: number; ltp: number | null };
  spot: number; basis: number | null; fut: { entry: number; stop: number; t1: number; t2: number };
  per_lot: { value: number; risk: number; t1: number; t2: number; margin: number | null };
  oi: { today: OIRead | null; five: OIRead | null; agree: "confirms" | "weak" | "against" | "unknown"; adj: number };
  checks?: CheckItem[] };
type CheckItem = { key: string; label: string; status: "ok" | "warn" | "unknown"; detail: string;
  headlines?: { title: string; link: string; source: string; mood: string; age: string }[] };
type Variant = { key: string; label: string; all: Rec; train: Rec; test: Rec; long: Rec; short: Rec };
type Band = Rec & { band: number; lo: number; hi: number };
type Result = { asof: number; signal_date: string; picks: Pick[]; removed?: { symbol: string; side: number; reason: string }[]; candidates: number; universe: number; chosen: string; variants: Variant[];
  split: string; history_from: string; bands: Band[]; overall: Rec; market: { up: boolean; nifty: number; longs?: boolean; shorts?: boolean }; live_error?: string; chosen_fixed?: boolean; weekly?: boolean; last_session?: string;
  rules: { key: string; label: string }[]; plan: { valid: number; max_hold: number; t1_r: number; t2_r: number; stop_atr: number; cost: number; stop_text?: string } };
type Resp = { status: "ready" | "loading"; busy: boolean; progress: [number, number, string]; error: string | null; result: Result | null };
type Row = { signal_date: string; rank: number; symbol: string; key: string; side: 1 | -1; score: number; entry: number; stop: number; t1: number; t2: number;
  status: string; status_text: string; fill_date: string | null; fill: number | null; exit_date: string | null; exit: number | null;
  r: number | null; held: number | null; half: boolean };
type Stats = { picks: number; closed: number; wins: number; win_rate: number | null; avg_r: number | null; total_r: number; best: number | null;
  worst: number | null; hold_med: number | null; open: number; waiting: number; expired: number; long: { n: number; avg_r: number | null };
  short: { n: number; avg_r: number | null }; curve: { date: string; r: number; cum: number; symbol: string }[];
  months: { month: string; n: number; wins: number; total_r: number }[] };
type Hist = { rows: Row[]; stats: Stats; since: string | null };

const PART_LABEL: Record<string, [string, number]> = { momentum: ["How extreme the 6-month momentum is", 70], trend: ["Trend strength (ADX)", 30] };
const AGREE: Record<string, [string, string]> = { confirms: ["OI confirms", "bg-up/15 text-up"], weak: ["OI: covering / unwinding", "bg-raised text-muted"],
  against: ["OI against", "bg-down/15 text-down"], unknown: ["OI n/a", "bg-raised text-faint"] };
const kept = { view: "picks" as "picks" | "track", side: "all" as "all" | "long" | "short" };
const day = (s: string | null) => (s ? new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "—");
const yr = (s: string) => new Date(s + "T00:00").getFullYear();
const rr = (x: number | null | undefined, d = 2) => (x == null ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}R`);
const pc = (x: number | null | undefined) => (x == null ? "—" : `${Math.round(100 * x)}%`);
const inr = (x: number | null | undefined) => (x == null ? "—" : `₹${Math.round(x).toLocaleString("en-IN")}`);
const sgn = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}%`;

/** Stock futures: long and short picks on F&O stocks with a futures plan, odds from the replay, and the rebuilt record. */
export function FuturesView() {
  const seg = useScanUI((s) => s.seg), setSeg = useScanUI((s) => s.setSeg);
  const [view, setView] = useState(kept.view);
  Object.assign(kept, { view });
  const { data, refetch } = useQuery({ queryKey: ["futures"], queryFn: () => api.get<Resp>("/api/futures"),
    refetchInterval: (q) => (q.state.data?.status === "ready" && !q.state.data.busy ? 60_000 : 4000), staleTime: 30_000, gcTime: 30 * 60_000 });
  const res = data?.result;
  const job: JobResp<unknown> | undefined = data && { result: null, asof: res?.asof ?? null, error: data.error, busy: data.busy,
    progress: [data.progress[0], data.progress[1]] };

  if (seg !== "Stock") return <div className="card px-4 py-8 text-center text-sm text-muted">Futures picks cover F&O stocks.{" "}
    <button className="font-semibold text-accent hover:underline" onClick={() => setSeg("Stock")}>Switch to Stocks</button></div>;
  if (!res) return <JobLoading job={job} what={data?.progress[2] || "Replaying the futures rules on every F&O stock"} />;
  const ch = res.variants.find((v) => v.key === res.chosen)!;
  const neg = (ch.test.avg_r ?? 0) < 0;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="seg w-60">
          <button data-on={view === "picks"} onClick={() => setView("picks")}>Today's picks</button>
          <button data-on={view === "track"} onClick={() => setView("track")}>Track record</button>
        </div>
        <span className="text-xs text-muted">Signals from the {day(res.signal_date)} close · {res.universe} F&O stocks · {res.market.longs === undefined
          ? `Nifty ${res.market.up ? "above" : "below"} its 50 EMA` : `market gate: longs ${res.market.longs ? "on" : "off"}, shorts ${res.market.shorts ? "on" : "off"}`}</span>
        {job && <JobStamp job={job} onRefresh={() => api.get("/api/futures?force=true").then(() => refetch())} />}
      </div>
      <div className={clsx("flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px]", neg ? "border-warn/40 bg-warn/10" : "border-line bg-raised/50")}>
        <AlertTriangle size={16} className={clsx("mt-0.5 shrink-0", neg ? "text-warn" : "text-muted")} />
        <div>
          <b>How these rules have done:</b> {res.chosen_fixed ? <>the "{ch.label}" rules won a 10-year test of 14 strategies on F&O stocks (+0.087R a trade, 54% wins, 7 of 9 years in profit).
          On this app's 3-year replay, up to {day(res.split)} {yr(res.split)} they made {rr(ch.train.avg_r)} a trade ({ch.train.n} trades); since then they made</> : <>the "{ch.label}" entry was chosen on {day(res.history_from)} {yr(res.history_from)} – {day(res.split)} {yr(res.split)} data
          ({rr(ch.train.avg_r)} a trade). On the later data it was never tuned on it made</>} <b className={neg ? "text-down" : "text-up"}>{rr(ch.test.avg_r)}</b> a trade
          ({pc(ch.test.pop)} in profit, {ch.test.n} trades) after costs{neg ? ": a losing record. Treat picks as study and paper-trading material" : ""}.
          A futures lot is large: one stop-out costs the "risk per lot" shown on each card. This is analysis, not financial advice.
        </div>
      </div>
      {view === "picks" ? <Picks res={res} /> : <Track />}
    </div>
  );
}

function Picks({ res }: { res: Result }) {
  const { data: pf } = usePortfolio();
  const equity = pf?.account.equity ?? 0;
  const quotes = useQuotes((s) => s.quotes);
  useLive(res.picks.flatMap((p) => [p.key, p.contract.key]));
  return (
    <div className="space-y-4">
      {res.live_error && <p className="text-xs text-warn">Live futures quotes are unavailable right now; contract, premium and OI will appear when they return.</p>}
      {(res.removed?.length ?? 0) > 0 && <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-[13px]">
        <ShieldX size={16} className="mt-0.5 shrink-0 text-warn" />
        <div><b>Removed by the risk checks:</b> {res.removed!.map((r) => `${r.symbol} ${r.side > 0 ? "long" : "short"} (${r.reason})`).join(" · ")}</div>
      </div>}
      {res.picks.length === 0 ? <div className="card px-4 py-8 text-center text-sm text-muted">No pick is waiting for entry from the {day(res.signal_date)} signals. {res.weekly ? "Signals come once a week, from the first session's close; entries stay valid for 2 sessions." : "The rules are strict on purpose."}</div>
        : <>
          {res.picks.length < 5 && <p className="text-xs text-muted">Only {res.picks.length} stock{res.picks.length === 1 ? "" : "s"} passed every rule on {day(res.signal_date)}. Five is a ceiling, not a quota.</p>}
          <div className="grid gap-3 xl:grid-cols-2">
            {res.picks.map((p, i) => <PickCard key={p.key + p.side} p={p} rank={i + 1} spot={quotes[p.key]?.ltp} fut={quotes[p.contract.key]?.ltp} equity={equity} res={res} />)}
          </div>
        </>}
      <Variants res={res} />
      <Footer res={res} />
    </div>
  );
}

function PickCard({ p, rank, spot, fut, equity, res }: { p: Pick; rank: number; spot?: number; fut?: number; equity: number; res: Result }) {
  const [open, setOpen] = useState(false);
  const { setSymbol, openPad } = useUI();
  const [, go] = useRoute();
  const long = p.side > 0;
  const f = fut ?? p.contract.ltp ?? null;
  const basis = f != null && (spot ?? p.spot) ? f - (spot ?? p.spot) : p.basis ?? 0;
  const lv = (x: number) => Math.round((x + basis) * 100) / 100;                 // spot level -> futures, at today's premium
  const entry = lv(p.entry), stop = lv(p.stop), t1 = lv(p.t1), t2 = lv(p.t2);
  const triggered = f != null && (long ? f >= entry : f <= entry);
  const riskShare = equity > 0 ? p.per_lot.risk / equity : null;
  const ag = AGREE[p.oi.agree];
  const oiLine = (o: OIRead | null, what: string) => o ? <div><span className="text-muted">{what}:</span> <b>{o.label === "—" ? "OI flat" : o.label}</b> <span className="num text-faint">(price {sgn(o.price_chg)}, OI {sgn(o.oi_chg)})</span></div> : null;
  return (
    <div className="card p-4">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent/15 text-sm font-bold text-accent">#{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className={clsx("chip font-bold", long ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{long ? "LONG" : "SHORT"}</span>
            <span className="text-base font-bold">{p.symbol}</span>
            <span className="truncate text-xs text-muted">{p.sector}</span></div>
          <div className="text-xs text-muted">{p.contract.symbol} · expires {day(p.contract.expiry)} ({p.contract.days_left} days){p.contract.rolled && " · next month: the current one expires too soon"}</div>
          <div className="text-xs text-muted">Futures <span className="num text-ink">{px(f)}</span> · premium <span className="num">{px(basis)}</span> over the stock ·{" "}
            {triggered ? <span className={long ? "text-up" : "text-down"}>past the trigger</span> : <span>{f ? `${Math.abs(100 * (entry / f - 1)).toFixed(1)}% from the trigger` : "—"}</span>}</div>
        </div>
        <span className="inline-flex gap-1">
          <button title="Chart" className="btn-ghost p-1.5" onClick={() => { setSymbol(p.symbol); go("markets"); }}><BarChart3 size={16} /></button>
          <button title={`Paper ${long ? "buy" : "sell"} this future`} className="btn-ghost p-1.5"
            onClick={() => openPad({ symbol: p.symbol, side: long ? "BUY" : "SELL", kind: "FUT", contract: p.contract.key, product: "NRML", planOn: "contract",
              plan: { dir: p.side, how: long ? "Buy above (stop order)" : "Sell below (stop order)", entry, sl: stop, risk_pct: p.risk_pct, targets: [t1, t2], rr: [res.plan.t1_r, res.plan.t2_r] } })}><Plus size={16} /></button>
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Level label={long ? "Buy above" : "Sell below"} v={entry} sub={`stock ${px(p.entry)} · ${res.plan.valid} sessions`} />
        <Level label="Stop-loss" v={stop} sub={`${long ? "−" : "+"}${p.risk_pct.toFixed(1)}% · 1R`} tone={long ? "down" : "up"} />
        <Level label="T1 · book half" v={t1} sub="then stop to entry" tone={long ? "up" : "down"} />
        <Level label="T2 · exit rest" v={t2} sub={`or day ${res.plan.max_hold} close`} tone={long ? "up" : "down"} />
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 text-[12.5px] sm:grid-cols-3">
        <div className={clsx("rounded-lg px-3 py-2", riskShare != null && riskShare > 0.02 ? "bg-warn/10" : "bg-raised/60")}>
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">One lot ({p.contract.lot.toLocaleString("en-IN")})</div>
          <div className="mt-0.5 text-lg font-bold">{inr(p.per_lot.risk)} <span className="text-xs font-normal text-muted">at risk</span></div>
          <div className="text-[11px] text-muted">margin {inr(p.per_lot.margin)} · full lot at T1 {inr(p.per_lot.t1)}, at T2 {inr(p.per_lot.t2)} · booking half needs 2 lots</div>
          {riskShare != null && <div className={clsx("text-[11px]", riskShare > 0.02 ? "font-semibold text-warn" : "text-muted")}>
            {(100 * riskShare).toFixed(1)}% of your paper capital{riskShare > 0.02 ? ": over the 2% most traders cap a single trade at" : ""}</div>}
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">Probability of profit</div>
          <div className="mt-0.5 text-lg font-bold">{pc(p.pop)}</div>
          <div className="text-[11px] text-muted">likely {pc(p.pop_lo)}–{pc(p.pop_hi)} · {p.pop_n} past setups with a similar score · avg {rr(p.avg_r)}</div>
        </div>
        <div className="rounded-lg bg-raised/60 px-3 py-2">
          <div className="flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted"><Clock size={11} />Expected holding</div>
          <div className="mt-0.5 text-lg font-bold">~{p.hold_med?.toFixed(0) ?? "—"} sessions</div>
          <div className="text-[11px] text-muted">half took {p.hold_p25?.toFixed(0)}–{p.hold_p75?.toFixed(0)}; max {res.plan.max_hold}</div>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-start gap-x-4 gap-y-1 rounded-lg border border-line px-3 py-2 text-[12px]">
        <span className={clsx("chip", ag[1])}>{ag[0]}</span>
        {oiLine(p.oi.five, `5 sessions${p.oi.five?.since ? ` since ${day(p.oi.five.since)}` : ""}`)}
        {oiLine(p.oi.today, "Today")}
        {!p.oi.five && !p.oi.today && <span className="text-muted">No futures OI reading yet.</span>}
      </div>
      {p.checks && <Checks items={p.checks} />}

      <button className="mt-3 flex items-center gap-1 text-xs font-semibold text-muted hover:text-ink" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Why it qualifies</button>
      {open && <div className="mt-2 grid gap-4 text-[12px] lg:grid-cols-2">
        <div className="space-y-1">{res.rules.map((r) => <div key={r.key} className="flex items-start gap-1.5"><Check size={14} className="mt-px shrink-0 text-up" />{r.label}</div>)}
          <div className="flex items-start gap-1.5"><Check size={14} className="mt-px shrink-0 text-up" />{res.variants.find((v) => v.key === res.chosen)?.label}</div>
          <div className="pt-1 text-muted">ADX {p.adx.toFixed(0)} · RSI {p.rsi.toFixed(0)} · volume {p.vol_x?.toFixed(1) ?? "—"}× · {Math.abs(100 * p.rs).toFixed(1)} pts {p.rs >= 0 ? "ahead of" : "behind"} Nifty over 3 months
            {p.own.n >= 3 ? ` · this stock, this side: ${p.own.wins}/${p.own.n} past setups in profit (avg ${rr(p.own.avg_r)})` : ""}
            {p.oi.adj ? ` · order ${p.oi.adj > 0 ? "raised" : "lowered"} ${Math.abs(p.oi.adj)} points for OI (score ${p.score.toFixed(0)} → ${p.rank_score.toFixed(0)})` : ""}</div></div>
        <div className="space-y-1.5">{Object.entries(PART_LABEL).map(([k, [lab, max]]) => (
          <div key={k}><div className="flex justify-between text-muted"><span>{lab}</span><span className="num">{(p.parts[k] ?? 0).toFixed(0)}/{max}</span></div>
            <div className="h-1.5 rounded-full bg-raised"><div className="h-full rounded-full bg-accent" style={{ width: `${(100 * (p.parts[k] ?? 0)) / max}%` }} /></div></div>))}</div>
      </div>}
    </div>
  );
}

/** Confirmation checklist: shown for judgement. Ban and results inside the hold window already removed the pick upstream. */
function Checks({ items }: { items: CheckItem[] }) {
  const warns = items.filter((i) => i.status === "warn").length;
  const news = items.find((i) => i.key === "news")?.headlines ?? [];
  return (
    <div className="mt-3 rounded-lg border border-line px-3 py-2 text-[12px]">
      <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wide text-muted">
        <span>Confirmation checks</span>
        <span className={warns ? "text-warn" : "text-up"}>{warns ? `${warns} to look at` : "All clear"}</span></div>
      <div className="grid gap-1 sm:grid-cols-2">
        {items.map((i) => (
          <div key={i.key} className="flex items-start gap-1.5">
            {i.status === "ok" ? <Check size={14} className="mt-px shrink-0 text-up" /> : i.status === "warn"
              ? <AlertTriangle size={14} className="mt-px shrink-0 text-warn" /> : <CircleHelp size={14} className="mt-px shrink-0 text-faint" />}
            <span><b>{i.label}:</b> <span className={i.status === "warn" ? "text-warn" : "text-muted"}>{i.detail}</span></span>
          </div>))}
      </div>
      {news.length > 0 && <div className="mt-2 space-y-0.5 border-t border-line/70 pt-1.5">
        {news.map((h) => (
          <a key={h.link} href={h.link} target="_blank" rel="noreferrer" className="flex items-baseline gap-1.5 hover:text-accent">
            <span className={clsx("h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-full", h.mood === "positive" ? "bg-up" : h.mood === "negative" ? "bg-down" : "bg-faint")} />
            <span className="min-w-0 truncate">{h.title}</span><span className="shrink-0 text-faint">{h.source} · {h.age}</span>
          </a>))}
      </div>}
      <p className="mt-1.5 text-[11px] text-faint">OI and news are for your judgement: neither improved results in testing. Picks in the F&O ban or with results due within the hold are removed.</p>
    </div>
  );
}

function Variants({ res }: { res: Result }) {
  const cell = (s: Rec) => <><td className={clsx("num px-3 text-right", (s.avg_r ?? 0) < 0 ? "text-down" : "text-up")}>{s.n ? rr(s.avg_r) : "—"}</td>
    <td className="num px-3 text-right text-muted">{s.n ? `${pc(s.pop)} · ${s.n}` : "—"}</td></>;
  return (
    <div className="card overflow-hidden">
      <div className="px-4 pt-3 text-sm font-semibold">Every entry rule tested <span className="font-normal text-muted">· declared before testing; {res.chosen_fixed ? "the 10-year test's winner is used, the other is shown for comparison" : "the first period picks, the second checks"}</span></div>
      <div className="scroll-thin overflow-x-auto"><table className="w-full min-w-[760px] text-[13px]">
        <thead className="text-[10px] uppercase tracking-wide text-muted">
          <tr><th className="py-2 pl-4 text-left font-semibold">Entry rule</th>
            <th colSpan={2} className="px-3 text-right font-semibold">Picked on · {day(res.history_from)} {yr(res.history_from)} – {day(res.split)} {yr(res.split)}</th>
            <th colSpan={2} className="px-3 text-right font-semibold">Checked on · after {day(res.split)} {yr(res.split)}</th>
            <th colSpan={2} className="px-3 text-right font-semibold">Longs · all</th><th colSpan={2} className="px-3 text-right font-semibold">Shorts · all</th></tr>
        </thead>
        <tbody className="divide-y divide-line/60">{res.variants.map((v) => (
          <tr key={v.key} className={v.key === res.chosen ? "bg-accent/5" : ""}>
            <td className="py-2 pl-4 pr-3">{v.label}{v.key === res.chosen && <span className="chip ml-2 bg-accent/15 text-accent">used</span>}</td>
            {cell(v.train)}{cell(v.test)}{cell(v.long)}{cell(v.short)}</tr>))}</tbody>
      </table></div>
      <p className="px-4 pb-3 pt-1 text-[11px] text-muted">Average result per trade after costs, then the share in profit and the number of trades. If the "checked on" column is negative, the rule
        that looked best didn't hold up. Looking at the long/short columns after the fact and picking the better side would be hindsight, so the picks keep both.</p>
    </div>
  );
}

function Footer({ res }: { res: Result }) {
  return <p className="text-[10px] leading-relaxed text-faint">
    Rules (all must hold on the last completed daily bar, mirrored for shorts): {res.rules.map((r) => r.label).join(" · ")}. Plan: stop order 0.1% beyond the signal day's
    high (low), valid {res.plan.valid} sessions; stop {res.plan.stop_text ?? `${res.plan.stop_atr} ATR away`}; book half at {res.plan.t1_r}R and move the stop to the entry; the rest at {res.plan.t2_r}R, the stop, or
    the close of session {res.plan.max_hold}; {(100 * res.plan.cost).toFixed(1)}% round-trip cost. Replayed on the stock's own daily price; futures levels add today's premium. Expiry and
    rollover are not simulated; the contract shown switches to next month when fewer than 10 days remain. Futures OI is shown and moves a pick ±10 points in the order, but is not
    in the replay (only ~60 days of OI history exist). The F&O list is today's, so stocks that left it are missing (survivorship bias). Futures are leveraged: losses can exceed
    the margin. Past results don't promise future ones. This is analysis, not financial advice. Paper trading only.
  </p>;
}

// ---------------- track record ----------------
function Track() {
  const [side, setSide] = useState(kept.side);
  Object.assign(kept, { side });
  const { data } = useQuery({ queryKey: ["futures-history"], queryFn: () => api.get<Hist>("/api/futures/history"), refetchInterval: 120_000, staleTime: 60_000 });
  const rows = useMemo(() => (data?.rows || []).filter((r) => side === "all" || (side === "long" ? r.side > 0 : r.side < 0)), [data, side]);
  if (!data) return <div className="card grid h-40 place-items-center text-sm text-muted">Loading the track record…</div>;
  const s = data.stats;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Side</span><div className="seg w-56">
          {([["all", "All"], ["long", "Longs"], ["short", "Shorts"]] as const).map(([k, l]) => <button key={k} data-on={side === k} onClick={() => setSide(k)}>{l}</button>)}
        </div></div>
        <p className="max-w-2xl text-xs text-muted">The top 5 the same rules chose each session since {day(data.since)}, rebuilt from daily bars every evening (the choice uses no hindsight;
          outcomes are simulated on the stock price). Results in R: 1R = the planned risk, after costs.</p>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        <Kpi label="Picks" v={s.picks.toLocaleString("en-IN")} sub={`${s.expired} never triggered`} />
        <Kpi label="Closed" v={s.closed.toLocaleString("en-IN")} sub={`${s.open} open · ${s.waiting} waiting`} />
        <Kpi label="In profit" v={pc(s.win_rate)} sub={`${s.wins} of ${s.closed}`} />
        <Kpi label="Avg result" v={rr(s.avg_r)} tone={s.avg_r} sub="per closed trade" />
        <Kpi label="Total" v={rr(s.total_r, 1)} tone={s.total_r} sub="sum of closed trades" />
        <Kpi label="Longs" v={rr(s.long.avg_r)} tone={s.long.avg_r} sub={`${s.long.n} closed`} />
        <Kpi label="Shorts" v={rr(s.short.avg_r)} tone={s.short.avg_r} sub={`${s.short.n} closed`} />
      </div>
      {s.curve.length > 1 && side === "all" && <Curve pts={s.curve} />}
      {s.months.length > 0 && side === "all" && <div className="flex flex-wrap gap-2">{s.months.slice(0, 8).map((m) => (
        <div key={m.month} className="rounded-lg border border-line px-3 py-1.5 text-[12px]"><span className="text-muted">{new Date(m.month + "-01").toLocaleDateString("en-IN", { month: "short", year: "2-digit" })}</span>{" "}
          <b className={m.total_r >= 0 ? "text-up" : "text-down"}>{rr(m.total_r, 1)}</b> <span className="text-faint">· {m.wins}/{m.n}</span></div>))}</div>}
      <div className="card overflow-hidden"><div className="scroll-thin max-h-[560px] overflow-auto">
        <table className="w-full min-w-[960px] text-[13px]">
          <thead className="sticky top-0 bg-raised text-[10px] uppercase tracking-wide text-muted"><tr>{["Signal", "#", "Symbol", "Side", "Status", "Entry", "Stop", "T1 / T2", "Filled", "Exited", "Held", "Result"].map((h, i) =>
            <th key={h} className={clsx("px-2.5 py-2 font-semibold", i <= 4 ? "text-left" : "text-right", i === 0 && "pl-4")}>{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-line/60">{rows.map((r) => (
            <tr key={r.signal_date + r.key + r.side} className="hover:bg-raised/60">
              <td className="whitespace-nowrap py-2 pl-4 pr-2.5">{day(r.signal_date)}</td><td className="px-2.5 text-muted">{r.rank}</td>
              <td className="px-2.5 font-semibold">{r.symbol}</td>
              <td className={clsx("px-2.5 text-[11px] font-bold", r.side > 0 ? "text-up" : "text-down")}>{r.side > 0 ? "LONG" : "SHORT"}</td>
              <td className="px-2.5"><StatusChip r={r} /></td>
              <td className="num px-2.5 text-right">{px(r.entry)}</td><td className="num px-2.5 text-right">{px(r.stop)}</td>
              <td className="num px-2.5 text-right">{px(r.t1)} <span className="text-faint">/</span> {px(r.t2)}</td>
              <td className="num whitespace-nowrap px-2.5 text-right">{r.fill_date ? <>{px(r.fill)}<div className="text-[10.5px] text-faint">{day(r.fill_date)}</div></> : "—"}</td>
              <td className="num whitespace-nowrap px-2.5 text-right">{r.exit_date ? <>{px(r.exit)}<div className="text-[10.5px] text-faint">{day(r.exit_date)}</div></> : "—"}</td>
              <td className="num px-2.5 text-right">{r.held ?? "—"}</td>
              <td className={clsx("num px-2.5 text-right font-semibold", r.r == null ? "text-muted" : r.r > 0 ? "text-up" : r.r < 0 ? "text-down" : "")}>{rr(r.r)}{r.status === "OPEN" && <div className="text-[10.5px] font-normal text-faint">open</div>}</td>
            </tr>))}</tbody>
        </table>
        {!rows.length && <div className="px-4 py-8 text-center text-sm text-muted">Nothing here yet.</div>}
      </div></div>
      <p className="text-[11px] text-muted">Prices in this table are the stock's (the replay runs on it); the futures traded a little above by the premium.</p>
    </div>
  );
}
