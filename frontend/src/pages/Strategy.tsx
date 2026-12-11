import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Flame, GraduationCap, Landmark, Lightbulb, ListChecks, SlidersHorizontal, Loader2, Minus, Plus, RotateCcw, Trash2, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { useUI } from "../lib/ui";
import { inr, inrSigned, px } from "../lib/format";
import type { Quote } from "../lib/types";
import {
  type Chain, type Leg, type Opt, type Priced, type Side, type Template, type View, TEMPLATES, fromTemplate, impliedVol, netGreeks, newId,
  pnlAt, price as priceAt, stats, strikeStep, yearsTo,
} from "../lib/strategy";
import { MiniPayoff, PayoffChart } from "../components/PayoffChart";
import { LearnDrawer, LessonCard } from "../components/StrategyGuide";
import { type IdeaLeg, StrategyIdeas } from "../components/StrategyIdeas";
import { MyStrategies, useMyStrategies } from "../components/MyStrategies";
import { fmtExp } from "./OptionsView";
import { Field } from "./Scanner";

type Seg = "Index" | "Stock" | "Commodity";
const MARKETS: [Seg, string, typeof Landmark][] = [["Index", "Indices", Landmark], ["Stock", "Stocks", Building2], ["Commodity", "MCX", Flame]];
const VIEWS: [View, string][] = [["Bullish", "text-up"], ["Bearish", "text-down"], ["Neutral", "text-accent"], ["Volatile", "text-warn"]];
const shortExp = (s: string) => new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
const keep = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
const saved = (k: string, d: string) => { try { return localStorage.getItem(k) || d; } catch { return d; } };

/** Price one builder leg off its chain (live LTP when streaming). Legs whose chain isn't loaded yet borrow the
 *  main chain's IV for the same strike and are priced theoretically. */
function priceLeg(l: { side: Side; opt: Opt; strike: number; expiry: string; lots: number; price: number | null }, chains: Record<string, Chain>,
  main: Chain, quotes: Record<string, Quote>, mcx: boolean): (Priced & { key?: string }) | null {
  const c = chains[l.expiry], T = yearsTo(l.expiry, mcx);
  const own = c?.rows.find((r) => r.strike === l.strike)?.[l.opt];
  const ref = own || main.rows.find((r) => r.strike === l.strike)?.[l.opt];
  if (!ref) return null;
  const F = c ? c.forward : main.forward;
  const ltp = (own?.key && quotes[own.key]?.ltp) || own?.ltp || 0;
  let iv = (ref.iv || 0) / 100;
  if (!(iv > 0)) iv = impliedVol(ltp || ref.ltp || 0, F, l.strike, T, l.opt);
  const theo = ltp || (iv > 0 ? priceAt(F, l.strike, T, iv, l.opt) : 0);
  return { side: l.side, opt: l.opt, strike: l.strike, lots: l.lots, entry: l.price ?? theo, ltp: theo, iv, T, expiry: l.expiry, key: own?.key };
}

export function Strategy() {
  const [seg, setSegRaw] = useState<Seg>(() => saved("stratSeg", "Index") as Seg);
  const setSeg = (s: Seg) => { setSegRaw(s); keep("stratSeg", s); setSym(null); setExp(undefined); setLegs([]); };
  const { data: syms = [] } = useQuery({ queryKey: ["optsyms", seg], queryFn: () => api.get<string[]>(`/api/options/symbols?seg=${seg}`), staleTime: 3600_000 });
  const [sym, setSym] = useState<string | null>(() => saved("stratSym", "") || null);
  const symbol = sym && syms.includes(sym) ? sym : syms[0];
  const [exp, setExp] = useState<string | undefined>();
  const [legs, setLegs] = useState<Leg[]>([]);
  const [name, setName] = useState("Custom strategy");
  const [view, setView] = useState<View>("Bullish");
  const [mult, setMult] = useState(1);
  const [days, setDays] = useState(0);
  const [ivShift, setIvShift] = useState(0);
  const [withPos, setWithPos] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [learn, setLearn] = useState<{ open: boolean; focus?: string }>({ open: false });
  const quotes = useQuotes((s) => s.quotes);
  type Mode = "builder" | "ideas" | "mine";
  const [mode, setModeRaw] = useState<Mode>(() => saved("stratMode", "ideas") as Mode);
  const setMode = (m: Mode) => { setModeRaw(m); keep("stratMode", m); };
  useEffect(() => {                                                // a notification can ask for "My strategies"
    const f = (e: Event) => setModeRaw((e as CustomEvent<Mode>).detail);
    window.addEventListener("strat-mode", f); return () => window.removeEventListener("strat-mode", f);
  }, []);
  const { data: mine } = useMyStrategies();
  const needs = (mine?.open || []).filter((x) => x.health?.level !== "ok" && !x.health?.good).length;
  const pending = useRef<{ symbol: string; legs: Leg[]; name: string; expiry: string } | null>(null);

  const { data: chain, isLoading, error } = useQuery({
    queryKey: ["strat-chain", symbol, exp], enabled: !!symbol, placeholderData: keepPreviousData, refetchInterval: 15_000,
    queryFn: () => api.get<Chain>(`/api/strategy/chain?symbol=${encodeURIComponent(symbol!)}${exp ? `&expiry=${exp}` : ""}`),
  });
  const sameSymbol = chain?.symbol === symbol;
  const others = useMemo(() => [...new Set(legs.map((l) => l.expiry))].filter((e) => e !== chain?.expiry), [legs, chain?.expiry]);
  const extra = useQueries({ queries: others.map((e) => ({
    queryKey: ["strat-chain", symbol, e], refetchInterval: 15_000,
    queryFn: () => api.get<Chain>(`/api/strategy/chain?symbol=${encodeURIComponent(symbol!)}&expiry=${e}`) })) });
  const chains = useMemo(() => {
    const m: Record<string, Chain> = {};
    if (chain && sameSymbol) m[chain.expiry] = chain;
    extra.forEach((q) => { if (q.data && q.data.symbol === symbol) m[q.data.expiry] = q.data; });
    return m;
  }, [chain, sameSymbol, extra, symbol]);

  // a new underlying starts empty; a new expiry moves the legs that were on the old one
  // ("Open in builder" from Trade ideas switches underlying and hands its legs over through `pending`)
  useEffect(() => {
    const p = pending.current;
    if (p && p.symbol === symbol) { pending.current = null; setLegs(p.legs); setName(p.name); setExp(p.expiry); setDays(0); setIvShift(0); return; }
    setLegs([]); setExp(undefined); setDays(0);
  }, [symbol]);
  const openIdea = (s: string, segment: string, ls: IdeaLeg[], n: string, fixed = false) => {
    const lg: Leg[] = ls.map((l) => ({ id: newId(), side: l.side, opt: l.opt, strike: l.strike, expiry: l.expiry, lots: l.lots, price: fixed ? l.price : null, on: true }));
    setMode("builder");
    const t = TEMPLATES.find((x) => x.name === n); if (t) setView(t.view);
    if (s === symbol) { setLegs(lg); setName(n); setExp(ls[0].expiry); setDays(0); setIvShift(0); return; }
    pending.current = { symbol: s, legs: lg, name: n, expiry: ls[0].expiry };
    setSegRaw(segment as Seg); keep("stratSeg", segment); setSym(s); keep("stratSym", s);
  };
  const mcx = chain?.segment === "Commodity";
  const units = chain ? chain.lot * chain.mult : 1;

  const priced = useMemo(() => {
    if (!chain || !sameSymbol) return { legs: [] as (Priced & { key?: string; id: number })[], pos: [] as Priced[] };
    const ls = legs.filter((l) => l.on).map((l) => { const p = priceLeg(l, chains, chain, quotes, mcx); return p && { ...p, id: l.id }; })
      .filter(Boolean) as (Priced & { key?: string; id: number })[];
    const pos = withPos ? chain.positions.map((p) => priceLeg({ ...p, price: p.price }, chains, chain, quotes, mcx)).filter(Boolean) as Priced[] : [];
    return { legs: ls, pos };
  }, [legs, chains, chain, sameSymbol, quotes, mcx, withPos]);
  useLive(priced.legs.map((l) => l.key));
  const all = useMemo(() => [...priced.legs, ...priced.pos], [priced]);

  const atmIv = chain ? (((chain.rows[chain.atm]?.CE.iv || 0) + (chain.rows[chain.atm]?.PE.iv || 0)) / 2) / 100 : 0;
  const frontT = all.length ? Math.min(...all.map((l) => l.T)) : chain ? yearsTo(chain.expiry, mcx) : 0;
  const carry = chain && frontT > 0 && chain.spot ? (chain.forward / chain.spot - 1) / yearsTo(chain.expiry, mcx) : 0;
  const maxDays = Math.max(0, Math.floor(frontT * 365 * 4) / 4);
  useEffect(() => { if (days > maxDays) setDays(maxDays); }, [days, maxDays]);
  const st = useMemo(() => (all.length && chain ? stats(all, chain.spot, units, carry, atmIv) : null), [all, chain, units, carry, atmIv]);
  const gk = useMemo(() => (all.length && chain ? netGreeks(all, chain.forward, units) : null), [all, chain, units]);

  const [product, setProduct] = useState<"NRML" | "MIS">("NRML");
  const orderLegs = legs.filter((l) => l.on).map(({ expiry, strike, opt, side, lots }) => ({ expiry, strike, opt, side, lots }));
  const sig = JSON.stringify(orderLegs);
  const { data: mg, isFetching: mgLoading, error: mgErr } = useQuery({
    queryKey: ["strat-margin", symbol, product, sig], enabled: !!symbol && orderLegs.length > 0, staleTime: 30_000, retry: false,
    queryFn: () => api.post<{ margin: number; hedge_benefit: number }>("/api/strategy/margin", { symbol, product, legs: orderLegs }),
  });

  const legsCard = useRef<HTMLDivElement>(null);
  const load = (t: Template) => {
    if (!chain) return;
    setLegs(fromTemplate(t, chain, mult)); setName(t.name); setDays(0); setIvShift(0);
    if (window.innerWidth < 1280) window.setTimeout(() => legsCard.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };
  const edit = (id: number, f: Partial<Leg>) => setLegs((ls) => ls.map((l) => (l.id === id ? { ...l, ...f } : l)));
  const addLeg = () => chain && setLegs((ls) => [...ls, { id: newId(), side: "BUY", opt: "CE", strike: chain.rows[chain.atm].strike, expiry: chain.expiry, lots: mult, price: null, on: true }]);
  const pickExpiry = (e: string) => { setLegs((ls) => ls.map((l) => (l.expiry === chain?.expiry ? { ...l, expiry: e, price: null } : l))); setExp(e); };

  const templateLegs = useMemo(() => {
    if (!chain || !sameSymbol) return {};
    const m: Record<string, Priced[]> = {};
    for (const t of TEMPLATES) m[t.name] = fromTemplate(t, chain).map((l) => priceLeg(l, chains, chain, quotes, mcx)).filter(Boolean) as Priced[];
    return m;
    // live quotes only nudge these thumbnails; recompute when the chain refreshes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, sameSymbol, chains, mcx]);

  return (
    <div className="mx-auto max-w-[1500px] space-y-4 p-3 lg:p-5">
      <div className="scroll-thin flex items-center overflow-x-auto border-b border-line">
        {([["ideas", "Trade ideas", Lightbulb], ["builder", "Builder", SlidersHorizontal], ["mine", "My strategies", ListChecks]] as const).map(([k, lab, Icon]) => (
          <button key={k} onClick={() => setMode(k)} className={clsx("-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 py-2 text-sm font-semibold transition sm:px-4",
            mode === k ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink")}><Icon size={15} />{lab}
            {k === "mine" && !!mine?.open.length && <span className={clsx("chip", needs ? "bg-down/15 text-down" : "bg-raised text-muted")}>{needs ? `${needs} need attention` : mine.open.length}</span>}</button>
        ))}
        {mode === "ideas" && <button className="btn-ghost mb-1 ml-auto shrink-0 py-1.5 text-xs" title="Learn options" onClick={() => setLearn({ open: true })}><GraduationCap size={15} /><span className="hidden sm:inline">Learn options</span></button>}
      </div>
      {mode === "ideas" ? <StrategyIdeas onOpen={openIdea} /> : mode === "mine" ? (
        <MyStrategies onNew={() => setMode("ideas")} onEdit={(m) => openIdea(m.symbol, m.segment,
          m.legs.map((g) => ({ side: g.side, opt: g.opt, strike: g.strike, lots: g.lots, price: g.entry, expiry: g.expiry })), m.name, true)} />
      ) : <>
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Market</span><div className="seg">
          {MARKETS.map(([k, lab, Icon]) => <button key={k} data-on={seg === k} onClick={() => setSeg(k)} className="flex items-center gap-1.5"><Icon size={14} />{lab}</button>)}
        </div></div>
        <Field label="Underlying"><select className="input w-44" value={symbol || ""} onChange={(e) => { setSym(e.target.value); keep("stratSym", e.target.value); }}>{syms.map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Expiry"><select className="input w-40" value={chain?.expiry || ""} onChange={(e) => pickExpiry(e.target.value)}>{(chain?.expiries || []).map((e) => <option key={e} value={e}>{fmtExp(e)}</option>)}</select></Field>
        <button className="btn-ghost order-last ml-auto border border-line py-1.5 text-xs xl:order-none" onClick={() => setLearn({ open: true })}><GraduationCap size={15} />Learn options</button>
        {chain && sameSymbol && (
          <div className="flex flex-wrap gap-x-5 gap-y-1 pb-1 text-xs">
            <Stat k={mcx ? "Futures" : "Spot"} v={px(chain.spot)} />
            {!mcx && <Stat k="Forward" v={px(chain.forward)} />}
            <Stat k="ATM IV" v={atmIv ? `${(atmIv * 100).toFixed(1)}%` : "—"} />
            <Stat k="Days left" v={(yearsTo(chain.expiry, mcx) * 365).toFixed(1)} />
            <Stat k="Lot" v={`${chain.lot}${chain.mult !== 1 ? ` × ${chain.mult}` : ""}`} />
          </div>
        )}
      </div>

      {error ? <div className="card px-4 py-8 text-center text-sm text-muted">{(error as Error).message}</div>
        : isLoading || !chain ? <div className="card grid h-64 place-items-center"><Loader2 className="animate-spin text-faint" /></div> : (
        <div className="grid gap-4 xl:grid-cols-[330px_minmax(0,1fr)]">
          {/* ready-made strategies */}
          <div className="card self-start p-3">
            <div className="mb-2 flex items-center justify-between"><h2 className="text-sm font-semibold">Ready-made strategies</h2>
              <label className="flex items-center gap-1.5 text-xs text-muted">Lots
                <select className="input w-16 py-1" value={mult} onChange={(e) => setMult(Number(e.target.value))}>{[1, 2, 3, 4, 5, 10].map((x) => <option key={x}>{x}</option>)}</select></label></div>
            <div className="seg mb-3">{VIEWS.map(([v, c]) => <button key={v} data-on={view === v} onClick={() => setView(v)}><span className={view === v ? c : ""}>{v}</span></button>)}</div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-2">
              {TEMPLATES.filter((t) => t.view === view).map((t) => (
                <button key={t.name} onClick={() => load(t)} title={t.note}
                  className={clsx("flex flex-col items-center gap-1 rounded-lg border px-2 py-2 text-center text-xs font-semibold transition hover:border-accent hover:bg-raised",
                    name === t.name && legs.length ? "border-accent bg-accent/5" : "border-line")}>
                  <MiniPayoff legs={templateLegs[t.name] || []} spot={chain.spot} units={units} />{t.name}
                </button>
              ))}
            </div>
            {TEMPLATES.find((t) => t.name === name) && legs.length > 0 ? <p className="mt-3 text-xs text-muted"><b className="text-ink">{name}:</b> {TEMPLATES.find((t) => t.name === name)!.note}{" "}
              <button className="font-semibold text-accent hover:underline" onClick={() => setLearn({ open: true, focus: name })}>Full lesson →</button></p>
              : <button className="mt-3 flex w-full items-center gap-2 rounded-lg bg-accent/10 px-3 py-2 text-left text-xs text-accent hover:bg-accent/15" onClick={() => setLearn({ open: true })}>
                <GraduationCap size={15} className="shrink-0" /><span><b>New to options?</b> Start with the basics, then try each strategy here.</span></button>}
          </div>

          <div className="min-w-0 space-y-4">
            {/* legs */}
            <div ref={legsCard} className="card scroll-mt-3 overflow-hidden">
              <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
                <h2 className="text-sm font-semibold">{legs.length ? name : "Legs"}</h2>
                {legs.length > 0 && <span className="chip bg-raised text-muted">{legs.filter((l) => l.on).length} legs</span>}
                <div className="ml-auto flex items-center gap-1">
                  {chain.positions.length > 0 && <label className="mr-2 flex cursor-pointer items-center gap-1.5 text-xs font-medium">
                    <input type="checkbox" checked={withPos} onChange={(e) => setWithPos(e.target.checked)} className="accent-[rgb(var(--accent))]" />
                    Include my {chain.positions.length} open {chain.root} position{chain.positions.length > 1 ? "s" : ""}</label>}
                  <button className="btn-ghost px-2 py-1 text-xs" onClick={addLeg}><Plus size={14} />Add leg</button>
                  {legs.length > 0 && <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setLegs([])}><Trash2 size={14} />Clear</button>}
                </div>
              </div>
              {legs.length ? (
                <div className="scroll-thin overflow-x-auto">
                  <table className="w-full min-w-[640px] text-[13px]">
                    <thead className="text-[10px] uppercase tracking-wide text-muted"><tr>
                      {["", "B/S", "Expiry", "Strike", "Type", "Lots", "Entry price", "LTP", ""].map((h, i) => <th key={i} className={clsx("px-2 py-1.5 font-semibold", i >= 6 ? "text-right" : "text-left")}>{h}</th>)}
                    </tr></thead>
                    <tbody className="divide-y divide-line/60">
                      {legs.map((l) => <LegRow key={l.id} l={l} chain={chains[l.expiry] || chain} expiries={chain.expiries}
                        p={priced.legs.find((x) => x.id === l.id)} edit={(f) => edit(l.id, f)} remove={() => setLegs((ls) => ls.filter((x) => x.id !== l.id))} />)}
                    </tbody>
                  </table>
                </div>
              ) : <div className="px-4 py-6 text-center text-sm text-muted">Pick a ready-made strategy or add legs yourself.</div>}
            </div>

            {/* numbers */}
            {st && (
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-4">
                <Box k="Max profit" v={st.unlimitedProfit ? "Unlimited" : inrSigned(st.maxProfit)} c="text-up" />
                <Box k="Max loss" v={st.unlimitedLoss ? "Unlimited" : inrSigned(st.maxLoss)} c="text-down" />
                <Box k="Probability of profit" v={st.pop == null ? "—" : `${(st.pop * 100).toFixed(0)}%`} />
                <Box k={st.net >= 0 ? "Net credit" : "Net debit"} v={inr(Math.abs(st.net))} />
                <Box k="Breakevens" v={st.breakevens.length ? st.breakevens.map((b) => b.toLocaleString("en-IN", { maximumFractionDigits: 0 })).join(" · ") : "None"}
                  sub={st.breakevens.map((b) => `${b >= chain.spot ? "+" : "−"}${Math.abs(100 * (b / chain.spot - 1)).toFixed(1)}%`).join(" · ")} />
                <Box k="Margin needed" v={mgLoading && !mg ? "…" : mgErr ? "—" : mg ? inr(mg.margin) : "—"}
                  sub={mgErr ? (mgErr as Error).message : mg?.hedge_benefit ? `hedge benefit ${inr(mg.hedge_benefit)}` : product === "MIS" ? "intraday" : "carry (NRML)"} />
                <Box k="Reward : risk" v={st.rr == null ? "—" : `${st.rr.toFixed(2)} : 1`} />
                <Box k="Theta (time decay)" v={gk ? `${inrSigned(gk.theta)} / day` : "—"}
                  sub={gk ? `delta ${gk.delta >= 0 ? "+" : ""}${gk.delta.toFixed(1)} · vega ${inrSigned(gk.vega)}/IV pt · gamma ${gk.gamma.toFixed(3)}` : undefined} />
              </div>
            )}

            {/* payoff */}
            <div className="card p-3">
              <div className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-2">
                <h2 className="text-sm font-semibold">Payoff</h2>
                <span className="flex items-center gap-3 text-[11px] text-muted">
                  <span><span className="mr-1 inline-block h-0.5 w-4 bg-up align-middle" />On expiry {chain && shortExp(all.length ? all.reduce((a, b) => (a.T < b.T ? a : b)).expiry : chain.expiry)}</span>
                  <span><span className="mr-1 inline-block w-4 border-t-2 border-dashed border-accent align-middle" />On target date</span>
                  <span><span className="mr-1 inline-block h-2.5 w-3 rounded-sm bg-accent/15 align-middle" />±1σ / ±2σ expected move</span>
                </span>
              </div>
              <PayoffChart legs={all} spot={chain.spot} units={units} carry={carry} days={days} ivShift={ivShift} sigma={atmIv}
                breakevens={st?.breakevens || []} targetLabel={days ? `In ${days} day${days === 1 ? "" : "s"}` : "Today"} />
              <div className="mt-3 grid gap-4 sm:grid-cols-2">
                <label className="block text-xs"><span className="flex justify-between"><span className="label">Target date</span>
                  <span className="num font-semibold">{days ? new Date(Date.now() + days * 864e5).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" }) : "Today"} · {days}d</span></span>
                  <input type="range" min={0} max={maxDays} step={0.25} value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-full accent-[rgb(var(--accent))]" /></label>
                <label className="block text-xs"><span className="flex justify-between"><span className="label">IV change</span>
                  <span className="flex items-center gap-1"><span className="num font-semibold">{ivShift > 0 ? "+" : ""}{ivShift} vol pts</span>
                    {ivShift !== 0 && <button className="text-faint hover:text-ink" onClick={() => setIvShift(0)} title="Reset"><RotateCcw size={12} /></button>}</span></span>
                  <input type="range" min={-15} max={15} step={1} value={ivShift} onChange={(e) => setIvShift(Number(e.target.value))} className="w-full accent-[rgb(var(--accent))]" /></label>
              </div>
            </div>

            {legs.length > 0 && <LessonCard name={name} onLearn={() => setLearn({ open: true, focus: name })}
              live={st && chain && all.length ? { stats: st, spot: chain.spot, root: chain.root, theta: gk?.theta ?? null, margin: mg?.margin ?? null,
                expiry: shortExp(all.reduce((a, b) => (a.T < b.T ? a : b)).expiry), profitAt: (x) => pnlAt(all, x, frontT * 365, units, carry) } : null} />}

            {/* place */}
            <div className="card flex flex-wrap items-center gap-3 p-3">
              <div className="seg w-52"><button data-on={product === "NRML"} onClick={() => setProduct("NRML")}>Carry (NRML)</button><button data-on={product === "MIS"} onClick={() => setProduct("MIS")}>Intraday</button></div>
              <p className="min-w-0 flex-1 text-[11px] text-muted">Paper trade only, filled at market: buys at the ask first, then sells at the bid. Short legs block the basket margin from Upstox.
                Intraday legs are squared off at 15:15. Payoffs exclude charges. POP assumes a lognormal price at the ATM IV. This is analysis, not financial advice.</p>
              <button className="btn-buy px-5" disabled={!orderLegs.length} onClick={() => setConfirm(true)}>Place paper basket</button>
            </div>
          </div>
        </div>
      )}
      </>}
      <LearnDrawer open={learn.open} focus={learn.focus} onClose={() => setLearn({ open: false })}
        onTry={(n) => { const t = TEMPLATES.find((x) => x.name === n); if (t) { setView(t.view); load(t); } }} />
      {confirm && chain && <Confirm name={name} symbol={symbol!} product={product} legs={orderLegs} margin={mg?.margin} net={st?.net} root={chain.root} onClose={() => setConfirm(false)} onPlaced={() => setMode("mine")} />}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return <div><div className="text-[10px] uppercase tracking-wide text-muted">{k}</div><div className="num text-sm font-semibold">{v}</div></div>;
}

function Box({ k, v, sub, c }: { k: string; v: string; sub?: string; c?: string }) {
  return (
    <div className="bg-surface px-3 py-2.5">
      <div className="text-[10.5px] font-medium uppercase tracking-wide text-muted">{k}</div>
      <div className={clsx("num mt-0.5 truncate text-[15px] font-bold", c)}>{v}</div>
      {sub && <div className="num truncate text-[11px] text-faint" title={sub}>{sub}</div>}
    </div>
  );
}

function LegRow({ l, chain, expiries, p, edit, remove }: { l: Leg; chain: Chain; expiries: string[]; p?: Priced; edit: (f: Partial<Leg>) => void; remove: () => void }) {
  const strikes = chain.rows.map((r) => r.strike);
  const step = strikeStep(chain.rows);
  const i = strikes.indexOf(l.strike);
  const atm = chain.rows[chain.atm]?.strike;
  const shift = (d: number) => { const n = strikes[Math.min(strikes.length - 1, Math.max(0, (i < 0 ? chain.atm : i) + d))]; edit({ strike: n, price: null }); };
  return (
    <tr className={clsx(!l.on && "opacity-45")}>
      <td className="pl-3"><input type="checkbox" checked={l.on} onChange={(e) => edit({ on: e.target.checked })} className="accent-[rgb(var(--accent))]" /></td>
      <td className="px-2 py-1.5"><button onClick={() => edit({ side: l.side === "BUY" ? "SELL" : "BUY", price: null })}
        className={clsx("w-8 rounded-md py-1 text-xs font-bold text-white", l.side === "BUY" ? "bg-buy" : "bg-sell")}>{l.side === "BUY" ? "B" : "S"}</button></td>
      <td className="px-2"><select className="input w-[92px] px-2 py-1" value={l.expiry} onChange={(e) => edit({ expiry: e.target.value, price: null })}>{expiries.map((e) => <option key={e} value={e}>{shortExp(e)}</option>)}</select></td>
      <td className="px-2"><div className="flex items-center gap-0.5">
        <button className="btn-ghost p-1" onClick={() => shift(-1)} title={`−${step}`}><Minus size={13} /></button>
        <select className="input w-[120px] px-2 py-1" value={l.strike} onChange={(e) => edit({ strike: Number(e.target.value), price: null })}>
          {(i < 0 ? [l.strike, ...strikes] : strikes).map((s) => <option key={s} value={s}>{s.toLocaleString("en-IN")}{s === atm ? " ATM" : ""}</option>)}</select>
        <button className="btn-ghost p-1" onClick={() => shift(1)} title={`+${step}`}><Plus size={13} /></button></div></td>
      <td className="px-2"><button onClick={() => edit({ opt: l.opt === "CE" ? "PE" : "CE", price: null })}
        className={clsx("chip w-10 justify-center py-1", l.opt === "CE" ? "bg-down/12 text-down" : "bg-up/12 text-up")}>{l.opt}</button></td>
      <td className="px-2"><div className="flex items-center gap-0.5">
        <button className="btn-ghost p-1" onClick={() => edit({ lots: Math.max(1, l.lots - 1) })}><Minus size={13} /></button>
        <span className="num w-6 text-center font-semibold">{l.lots}</span>
        <button className="btn-ghost p-1" onClick={() => edit({ lots: l.lots + 1 })}><Plus size={13} /></button></div></td>
      <td className="px-2 text-right"><div className="flex items-center justify-end gap-1">
        {l.price != null && <button className="text-faint hover:text-ink" title="Follow live price" onClick={() => edit({ price: null })}><RotateCcw size={12} /></button>}
        <input className="input w-20 px-2 py-1 text-right" inputMode="decimal" value={l.price ?? (p ? p.ltp.toFixed(2) : "")}
          onChange={(e) => { const v = parseFloat(e.target.value); edit({ price: isFinite(v) ? v : null }); }} /></div></td>
      <td className="num px-2 text-right text-muted">{p ? px(p.ltp) : "—"}<div className="text-[10.5px] text-faint">{p?.iv ? `IV ${(p.iv * 100).toFixed(1)}` : ""}</div></td>
      <td className="pr-2 text-right"><button className="btn-ghost p-1" onClick={remove} title="Remove"><X size={15} /></button></td>
    </tr>
  );
}

function Confirm({ name, symbol, product, legs, margin, net, root, onClose, onPlaced }: { name: string; symbol: string; product: string; root: string; onPlaced: () => void;
  legs: { expiry: string; strike: number; opt: Opt; side: Side; lots: number }[]; margin?: number; net?: number; onClose: () => void }) {
  const toast = useUI((s) => s.toast);
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: () => api.post<{ ok: boolean; message: string }>("/api/strategy/place", { symbol, product, name, legs }),
    onSuccess: (r) => { toast(r.message, r.ok ? "info" : "error"); qc.invalidateQueries({ queryKey: ["portfolio"] }); qc.invalidateQueries({ queryKey: ["orders"] }); qc.invalidateQueries({ queryKey: ["my-strategies"] }); onClose(); onPlaced(); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4" onClick={onClose}>
      <div className="card w-full max-w-md animate-rise p-4 shadow-pop" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between"><h3 className="font-semibold">Place {name}?</h3><span className="chip bg-warn/15 text-warn">PAPER</span></div>
        <ul className="mt-3 divide-y divide-line/60 text-sm">
          {legs.map((l, i) => <li key={i} className="flex items-center justify-between py-1.5">
            <span><span className={clsx("chip mr-2", l.side === "BUY" ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{l.side}</span>{root} {l.strike.toLocaleString("en-IN")} {l.opt} · {shortExp(l.expiry)}</span>
            <span className="num text-muted">{l.lots} lot{l.lots > 1 ? "s" : ""}</span></li>)}
        </ul>
        <div className="mt-3 grid grid-cols-2 gap-2 text-sm">
          <div className="rounded-lg bg-raised px-3 py-2"><div className="text-[10.5px] uppercase text-muted">Margin (approx.)</div><div className="num font-semibold">{inr(margin)}</div></div>
          <div className="rounded-lg bg-raised px-3 py-2"><div className="text-[10.5px] uppercase text-muted">{(net ?? 0) >= 0 ? "Net credit" : "Net debit"}</div><div className="num font-semibold">{inr(Math.abs(net ?? 0))}</div></div>
        </div>
        <p className="mt-3 text-xs text-muted">{product === "MIS" ? "Intraday: squared off automatically at 15:15." : "Carry: held until you exit or the option expires."} Fills use the live bid/ask, so prices may differ slightly from the builder.</p>
        <div className="mt-4 flex justify-end gap-2">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-buy" disabled={m.isPending} onClick={() => m.mutate()}>{m.isPending && <Loader2 size={15} className="animate-spin" />}Place {legs.length} legs</button>
        </div>
      </div>
    </div>
  );
}
