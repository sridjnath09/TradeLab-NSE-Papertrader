import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Info, Loader2, RefreshCw, Sparkles } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { inr, inrSigned, px } from "../lib/format";
import type { Opt, Side } from "../lib/strategy";

export type IdeaLeg = { side: Side; opt: Opt; strike: number; lots: number; price: number; expiry: string };
type Idea = { name: string; view: string; fit: number; score: number; legs: IdeaLeg[]; why: string[]; max_profit: number; max_loss: number;
  unlimited_profit: boolean; open_profit: boolean; breakevens: number[]; pop: number | null; net: number; rr: number | null;
  margin: number | null; roi: number | null };
type Reason = { k: string; v: string; p: number };
type Resp = { symbol: string; segment: string; root: string; expiry: string; days: number; spot: number; lot: number; call_wall: number | null;
  put_wall: number | null; max_pain: number | null; move_pct: number | null; sigma_pts: number; as_of: string; ideas: Idea[];
  reading: { view: string; points: number; why: Reason[]; trend: number | null; iv: number; hv: number | null; iv_hv: number | null; vol: string } };

const INDICES = ["NIFTY 50", "SENSEX", "BANK NIFTY"];
const VIEW_TONE: Record<string, string> = { Bullish: "bg-up/15 text-up", Bearish: "bg-down/15 text-down", Neutral: "bg-accent/15 text-accent", Volatile: "bg-warn/15 text-warn" };
const VOL_TONE: Record<string, string> = { rich: "text-up", cheap: "text-warn", fair: "text-muted" };
const n0 = (x: number | null | undefined) => (x == null ? "—" : x.toLocaleString("en-IN", { maximumFractionDigits: 0 }));
const shortExp = (s: string) => new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" });

/** Market reading plus ranked, defined-risk strategy ideas for one underlying. */
export function StrategyIdeas({ onOpen }: { onOpen: (symbol: string, segment: string, legs: IdeaLeg[], name: string) => void }) {
  const [symbol, setSymbol] = useState(INDICES[0]);
  const { data: stocks = [] } = useQuery({ queryKey: ["optsyms", "Stock"], queryFn: () => api.get<string[]>("/api/options/symbols?seg=Stock"), staleTime: 3600_000 });
  const { data: mcx = [] } = useQuery({ queryKey: ["optsyms", "Commodity"], queryFn: () => api.get<string[]>("/api/options/symbols?seg=Commodity"), staleTime: 3600_000 });
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ["strat-ideas", symbol], refetchInterval: 120_000, retry: false,
    queryFn: () => api.get<Resp>(`/api/strategy/ideas?symbol=${encodeURIComponent(symbol)}`),
  });
  const other = !INDICES.includes(symbol);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Index</span><div className="seg">
          {INDICES.map((s) => <button key={s} data-on={symbol === s} onClick={() => setSymbol(s)} className="whitespace-nowrap">{s}</button>)}
        </div></div>
        <label className="block"><span className="label">Or a stock / MCX</span>
          <select className={clsx("input w-48", other && "border-accent")} value={other ? symbol : ""} onChange={(e) => e.target.value && setSymbol(e.target.value)}>
            <option value="">Choose…</option>
            <optgroup label="MCX">{mcx.map((s) => <option key={s}>{s}</option>)}</optgroup>
            <optgroup label="F&O stocks">{stocks.map((s) => <option key={s}>{s}</option>)}</optgroup>
          </select></label>
        <button className="btn-ghost mb-0.5 border border-line py-1.5 text-xs" onClick={() => refetch()} disabled={isFetching}>
          {isFetching ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}Refresh</button>
        {data && <span className="mb-2 text-xs text-faint">as of {data.as_of}</span>}
      </div>

      {error ? <div className="card px-4 py-8 text-center text-sm text-muted">{(error as Error).message}</div>
        : !data || data.symbol !== symbol ? <div className="card grid h-56 place-items-center text-sm text-muted"><span className="flex items-center gap-2"><Loader2 className="animate-spin" size={16} />Reading {symbol}'s trend, OI and volatility…</span></div> : <>
        <Reading d={data} />
        <div className="flex items-center gap-2"><Sparkles size={16} className="text-accent" /><h2 className="text-sm font-semibold">Ranked ideas for {data.root} · {shortExp(data.expiry)} expiry</h2>
          <span className="chip bg-raised text-muted">{data.ideas.length}</span></div>
        {data.ideas.length ? <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
          {data.ideas.map((x, i) => <IdeaCard key={x.name} x={x} rank={i + 1} root={data.root} onOpen={() => onOpen(data.symbol, data.segment, x.legs, x.name)} />)}
        </div> : <div className="card px-4 py-8 text-center text-sm text-muted">No defined-risk strategy fits the current reading.</div>}
        <div className="card flex gap-2 p-3 text-[11.5px] leading-relaxed text-muted"><Info size={15} className="mt-0.5 shrink-0 text-faint" /><div>
          <b className="text-ink">How ideas are picked.</b> The market view adds up the daily trend score (±1 or ±2), the OI put-call ratio (±0.5), today's OI change near the money (±1) and the futures build-up (±0.5):
          +1.5 or more is bullish, −1.5 or less bearish, otherwise neutral. Strategies against the view are dropped; only defined-risk ones are shown, plus plain bought options.
          Short strikes are placed at the OI walls (the writers' defended strikes) when they're on the right side of the price, otherwise about 0.6σ away.
          Score = 40% probability of profit + 25% reward-to-risk + 35% fit with the view, ±8 when options look rich or cheap (IV vs 20-day realised volatility).
          <br />With fair option prices, a higher probability of profit always comes with a smaller reward than risk, so no idea is "free money". POP uses a lognormal price at the ATM IV and ignores trends and gaps.
          Prices are last-traded, so fills will differ a little. {data.segment === "Commodity" && "Upstox's MCX margin gives little hedge benefit, so MCX spreads show a large margin. "}This is analysis, not financial advice.
        </div></div>
      </>}
    </div>
  );
}

function Reading({ d }: { d: Resp }) {
  const r = d.reading;
  return (
    <div className="card grid gap-4 p-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">Market reading · {d.symbol}</h2>
          <span className={clsx("chip text-[12px]", VIEW_TONE[r.view])}>{r.view}</span>
          <span className="num text-xs text-muted">score {r.points > 0 ? "+" : ""}{r.points}</span>
        </div>
        <ul className="mt-2 divide-y divide-line/60 text-[13px]">
          {r.why.map((w) => (
            <li key={w.k} className="flex items-center gap-3 py-1.5">
              <span className="w-44 shrink-0 text-muted">{w.k}</span><span className="min-w-0 flex-1">{w.v}</span>
              <span className={clsx("num w-10 shrink-0 text-right font-semibold", w.p > 0 ? "text-up" : w.p < 0 ? "text-down" : "text-faint")}>{w.p > 0 ? "+" : ""}{w.p}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="grid grid-cols-2 gap-px self-start overflow-hidden rounded-lg border border-line bg-line text-[13px]">
        <Cell k={d.segment === "Commodity" ? "Futures" : "Spot"} v={px(d.spot)} />
        <Cell k="Expiry" v={`${shortExp(d.expiry)} · ${d.days}d`} />
        <Cell k="ATM IV vs realised" v={`${r.iv?.toFixed(1)}% / ${r.hv ? r.hv.toFixed(1) + "%" : "—"}`} sub={<span className={VOL_TONE[r.vol]}>options look {r.vol}{r.vol === "rich" ? ": favours selling" : r.vol === "cheap" ? ": favours buying" : ""}</span>} />
        <Cell k="Expected move (1σ)" v={`±${n0(d.sigma_pts)}`} sub={`±${(100 * d.sigma_pts / d.spot).toFixed(2)}% by expiry`} />
        <Cell k="Put wall (support)" v={n0(d.put_wall)} c="text-up" />
        <Cell k="Call wall (resistance)" v={n0(d.call_wall)} c="text-down" />
        <Cell k="Max pain" v={n0(d.max_pain)} />
        <Cell k="Lot" v={String(d.lot)} />
      </div>
    </div>
  );
}

function Cell({ k, v, sub, c }: { k: string; v: string; sub?: React.ReactNode; c?: string }) {
  return <div className="bg-surface px-3 py-2"><div className="text-[10px] font-medium uppercase tracking-wide text-muted">{k}</div>
    <div className={clsx("num font-semibold", c)}>{v}</div>{sub && <div className="text-[11px]">{sub}</div>}</div>;
}

function IdeaCard({ x, rank, root, onOpen }: { x: Idea; rank: number; root: string; onOpen: () => void }) {
  const pop = x.pop == null ? null : Math.round(x.pop * 100);
  return (
    <div className="card flex flex-col p-4">
      <div className="flex items-start gap-2">
        <span className="num grid h-6 w-6 shrink-0 place-items-center rounded-full bg-raised text-xs font-bold">{rank}</span>
        <div className="min-w-0 flex-1">
          <div className="font-semibold">{x.name}</div>
          <div className="mt-0.5 flex flex-wrap gap-1"><span className={clsx("chip", VIEW_TONE[x.view])}>{x.view}</span>
            <span className={clsx("chip", x.fit >= 1 ? "bg-up/12 text-up" : "bg-raised text-muted")}>{x.fit >= 1 ? "fits the view" : "partial fit"}</span></div>
        </div>
        <div className="text-right"><div className="text-[10px] uppercase tracking-wide text-muted">Score</div><div className="num text-lg font-bold">{x.score.toFixed(0)}</div></div>
      </div>

      <div className="mt-3">
        <div className="flex items-baseline justify-between text-xs"><span className="text-muted">Probability of profit</span><span className="num text-base font-bold">{pop == null ? "—" : `${pop}%`}</span></div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-raised"><div className={clsx("h-full rounded-full", (pop ?? 0) >= 50 ? "bg-up" : "bg-warn")} style={{ width: `${pop ?? 0}%` }} /></div>
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-2 text-[12.5px]">
        <Kv k="Max profit" v={x.open_profit ? "Open-ended" : inrSigned(x.max_profit)} c="text-up" />
        <Kv k="Max loss" v={inrSigned(x.max_loss)} c="text-down" />
        <Kv k="Reward : risk" v={x.rr == null ? "—" : `${x.rr.toFixed(2)}`} />
        <Kv k={x.legs.some((l) => l.side === "SELL") ? "Margin" : "Cost"} v={inr(x.margin)} />
        <Kv k="Max return" v={x.roi == null ? "—" : `${x.roi.toFixed(1)}%`} />
        <Kv k="Breakeven" v={x.breakevens.map(n0).join(" · ") || "—"} />
      </dl>

      <ul className="mt-3 space-y-1 rounded-lg bg-raised/60 px-3 py-2 text-[12.5px]">
        {x.legs.map((l, i) => <li key={i} className="num flex justify-between">
          <span><span className={clsx("mr-1.5 font-bold", l.side === "BUY" ? "text-buy" : "text-sell")}>{l.side === "BUY" ? "B" : "S"}</span>{root} {n0(l.strike)} {l.opt}</span>
          <span className="text-muted">@ {px(l.price)}</span></li>)}
        <li className="flex justify-between border-t border-line/60 pt-1 text-muted"><span>{x.net >= 0 ? "Net credit" : "Net debit"}</span><span className="num font-semibold text-ink">{inr(Math.abs(x.net))}</span></li>
      </ul>
      <ul className="mt-2 flex-1 list-disc space-y-0.5 pl-4 text-[12px] text-muted marker:text-faint">{x.why.map((w) => <li key={w}>{w}</li>)}</ul>
      <button className="btn-buy mt-3 w-full py-1.5 text-sm" onClick={onOpen}>Open in builder<ArrowRight size={15} /></button>
    </div>
  );
}

function Kv({ k, v, c }: { k: string; v: string; c?: string }) {
  return <div><dt className="text-[10px] uppercase tracking-wide text-muted">{k}</dt><dd className={clsx("num truncate font-semibold", c)} title={v}>{v}</dd></div>;
}
