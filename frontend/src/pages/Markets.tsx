import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, GitCompareArrows, Grid3x3, Layers, Loader2, Target, TrendingDown, TrendingUp } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuote } from "../lib/live";
import { useIsMobile, useRoute, useTheme, useUI } from "../lib/ui";
import type { AnalyzeResp, Analysis, Position } from "../lib/types";
import { Watchlist } from "../components/Watchlist";
import { CHART_TYPES, PriceChart, type ChartType, type Mark, type OIProfile, type Overlays } from "../components/PriceChart";
import { Change, Price } from "../components/Price";
import { SignalBadge } from "../components/SignalBadge";
import { usePortfolio } from "../lib/portfolio";
import { useScanUI } from "../lib/scan";
import { NewsPanel } from "../components/NewsPanel";
import { inrSigned, px, tone } from "../lib/format";

const TFS: [string, string][] = [["1m", "1m"], ["5m", "5m"], ["15m", "15m"], ["30m", "30m"], ["1h", "1H"], ["5h", "5H"], ["D", "D"], ["W", "W"], ["M", "M"]];
type OILevels = { symbol: string; error?: string; expiry: string; atm: number; straddle: number; max_pain: number;
  call_walls: { strike: number; oi: number }[]; put_walls: { strike: number; oi: number }[];
  rows: { strike: number; CE: { oi: number | null }; PE: { oi: number | null } }[] };
const TF_NAME: Record<string, string> = { "1m": "1 Min", "5m": "5 Min", "15m": "15 Min", "30m": "30 Min", "1h": "Hourly", "5h": "5 Hours", D: "Daily", W: "Weekly", M: "Monthly" };

export function Markets() {
  const mobile = useIsMobile();
  const [chartOpen, setChartOpen] = useState(false);
  if (mobile) {
    return chartOpen
      ? <ChartScreen onBack={() => setChartOpen(false)} />
      : <div className="h-full bg-surface"><Watchlist onOpen={() => setChartOpen(true)} /></div>;
  }
  return (
    <div className="grid h-full min-h-0 grid-cols-[340px_1fr]">
      <aside className="min-h-0 border-r border-line bg-surface"><Watchlist /></aside>
      <ChartScreen />
    </div>
  );
}

function ChartScreen({ onBack }: { onBack?: () => void }) {
  const { symbol, openPad } = useUI();
  const [tf, setTf] = useState(() => { try { return localStorage.getItem("tf") || "D"; } catch { return "D"; } });
  const [ov, setOv] = useState<Overlays>({ ema: true, st: false, levels: true, plan: true });
  const [oiOn, setOiOn] = useState(() => { try { return localStorage.getItem("oiLevels") !== "0"; } catch { return true; } });
  const toggleOi = () => { setOiOn(!oiOn); try { localStorage.setItem("oiLevels", oiOn ? "0" : "1"); } catch { /* private mode */ } };
  const [ctype, setCtype] = useState<ChartType>(() => { try { return (localStorage.getItem("chartType") as ChartType) || "candles"; } catch { return "candles"; } });
  const pickType = (t: ChartType) => { setCtype(t); try { localStorage.setItem("chartType", t); } catch { /* private mode */ } };
  const [dark] = useTheme();
  const { data, isFetching, error } = useQuery({
    queryKey: ["analyze", symbol, tf], queryFn: () => api.get<AnalyzeResp>(`/api/analyze?symbol=${encodeURIComponent(symbol)}&tf=${tf}`),
    placeholderData: keepPreviousData, refetchInterval: 60_000,
  });
  const inst = data?.instrument;
  useLive([inst?.key]);
  const q = useQuote(inst?.key);
  const { data: pf } = usePortfolio();
  const a = data?.instrument?.symbol === symbol ? data.analysis : null;
  const mine = useMemo(() => (pf?.positions || []).filter((p) => inst && (p.key === inst.key || p.underlying === symbol
    || p.underlying === inst.symbol.replace("NIFTY 50", "NIFTY").replace("BANK NIFTY", "BANKNIFTY"))), [pf, inst, symbol]);
  const fno = !!inst?.fno && inst.symbol === symbol;
  const { data: oiData } = useQuery({
    queryKey: ["oi-levels", symbol], enabled: fno && oiOn, staleTime: 30_000, refetchInterval: 60_000, retry: 0,
    queryFn: () => api.get<OILevels>(`/api/options?symbol=${encodeURIComponent(symbol)}&width=12`),
  });
  const oiMarks: Mark[] = useMemo(() => {
    if (!fno || !oiOn || !oiData || oiData.error || oiData.symbol !== symbol) return [];
    const l = (n: number) => (n >= 1e7 ? `${(n / 1e7).toFixed(1)}Cr` : n >= 1e5 ? `${(n / 1e5).toFixed(1)}L` : `${Math.round(n / 1e3)}K`);
    // the bars show every strike's OI; lines mark only the main call / put wall (thin, so candles stay readable)
    const out: Mark[] = [
      ...oiData.call_walls.slice(0, 1).map((w) => ({ price: w.strike, color: "rgba(244,63,94,.7)", title: `Call wall ${l(w.oi)}`, style: "solid" as const, width: 1 })),
      ...oiData.put_walls.slice(0, 1).map((w) => ({ price: w.strike, color: "rgba(34,197,94,.7)", title: `Put wall ${l(w.oi)}`, style: "solid" as const, width: 1 })),
    ];
    if (oiData.max_pain) out.push({ price: oiData.max_pain, color: "#a855f7", title: "Max pain", style: "dotted", width: 1 });
    if (oiData.straddle && oiData.atm) {
      out.push({ price: oiData.atm + oiData.straddle, color: "#94a3b8", title: "Exp. high", style: "dotted", width: 1 });
      out.push({ price: oiData.atm - oiData.straddle, color: "#94a3b8", title: "Exp. low", style: "dotted", width: 1 });
    }
    return out;
  }, [fno, oiOn, oiData, symbol]);
  const profile: OIProfile | undefined = useMemo(() => (!fno || !oiOn || !oiData?.rows || oiData.symbol !== symbol) ? undefined
    : oiData.rows.map((r) => ({ strike: r.strike, ce: r.CE.oi ?? 0, pe: r.PE.oi ?? 0 })), [fno, oiOn, oiData, symbol]);
  const marks: Mark[] = useMemo(() => mine.filter((p) => p.key === inst?.key).flatMap((p) => [
    { price: p.avg, color: "#a855f7", title: "Your avg" },
    ...(p.sl ? [{ price: p.sl, color: "#f43f5e", title: "Your SL" }] : []),
    ...(p.target ? [{ price: p.target, color: "#22c55e", title: "Your target" }] : []),
  ]), [mine, inst]);
  const allMarks = useMemo(() => [...oiMarks, ...marks], [oiMarks, marks]);
  const setTF = (t: string) => { setTf(t); try { localStorage.setItem("tf", t); } catch { /* private mode */ } };
  const ltp = q?.ltp ?? a?.price;

  return (
    <div className="flex flex-col lg:h-full lg:overflow-y-auto xl:flex-row xl:overflow-hidden">
      <section className="flex min-w-0 flex-col xl:min-h-0 xl:flex-1">
        {/* header */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-surface px-4 py-3">
          {onBack && <button className="btn-ghost -ml-2 p-1.5" onClick={onBack}><ArrowLeft size={18} /></button>}
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-bold tracking-tight">{symbol}</h1>
              {inst && <span className="chip bg-raised text-muted">{inst.segment}</span>}
              {isFetching && <Loader2 size={14} className="animate-spin text-faint" />}
            </div>
            <div className="truncate text-xs text-muted">{inst?.name}{inst?.lot ? ` · F&O lot ${inst.lot}` : ""}</div>
          </div>
          <div className="flex items-baseline gap-2">
            <Price value={ltp} className="text-2xl font-bold" />
            <Change pctValue={q?.chg_pct ?? a?.chg} abs={q?.chg} className="text-sm font-semibold" />
          </div>
          <div className="ml-auto flex gap-2">
            <button className="btn-buy px-5" onClick={() => openPad({ symbol, side: "BUY" })}>Buy</button>
            <button className="btn-sell px-5" onClick={() => openPad({ symbol, side: "SELL" })}>Sell</button>
          </div>
        </div>

        {/* signals on every timeframe */}
        <div className="scroll-thin flex gap-1.5 overflow-x-auto border-b border-line bg-surface px-4 py-2.5">
          {TFS.map(([t, lab]) => {
            const s = data?.scores?.[t];
            return (
              <button key={t} onClick={() => setTF(t)}
                className={clsx("min-w-[92px] shrink-0 rounded-lg border px-2.5 py-1.5 text-left transition",
                  tf === t ? "border-accent bg-accent/10" : "border-line hover:border-faint")}>
                <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-muted">
                  <span>{TF_NAME[t]}</span><span className="text-faint">{lab}</span>
                </div>
                <div className="mt-1"><SignalBadge signal={s?.signal || "—"} small /></div>
              </button>
            );
          })}
        </div>

        {/* chart */}
        <div className="relative h-[58vh] min-h-[340px] bg-surface xl:h-auto xl:min-h-0 xl:flex-1">
          <div className="absolute left-3 right-3 top-2 z-10 flex flex-wrap items-center gap-1">
            <label className="relative mr-1 inline-flex items-center" title="Chart type">
              <select value={ctype} onChange={(e) => pickType(e.target.value as ChartType)}
                className="chip cursor-pointer appearance-none border border-accent/40 bg-accent/10 py-[3px] pl-2 pr-6 text-accent outline-none">
                {CHART_TYPES.map(([v, lab]) => <option key={v} value={v}>{lab}</option>)}
              </select>
              <ChevronDown size={12} className="pointer-events-none absolute right-1.5 text-accent" />
            </label>
            {fno && (
              <button onClick={toggleOi} title="Option-chain levels for the nearest expiry: biggest call / put OI strikes, max pain and the straddle's expected range"
                className={clsx("chip border transition", oiOn ? "border-accent/40 bg-accent/10 text-accent" : "border-line bg-surface/80 text-faint")}>
                OI{oiOn && oiData?.expiry ? ` · ${new Date(oiData.expiry + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}` : ""}
              </button>
            )}
            {([["ema", "EMA"], ["st", "Supertrend"], ["levels", "S/R"], ["plan", "Plan"]] as const).map(([k, lab]) => (
              <button key={k} onClick={() => setOv({ ...ov, [k]: !ov[k] })}
                className={clsx("chip border transition", ov[k] ? "border-accent/40 bg-accent/10 text-accent" : "border-line bg-surface/80 text-faint")}>{lab}</button>
            ))}
          </div>
          {data?.chart && data.instrument.symbol === symbol
            ? <div className="absolute inset-0 pt-8"><PriceChart data={data.chart} analysis={a} marks={allMarks} profile={profile} overlays={ov} live={q?.ltp} dark={dark} type={ctype} /></div>
            : <div className="grid h-full place-items-center text-sm text-muted">
                {error ? (error as Error).message : data && !data.chart ? "Not enough candles for this timeframe yet." : <Loader2 className="animate-spin" />}
              </div>}
          {data?.throttled && <div className="absolute bottom-2 left-3 chip bg-warn/15 text-warn">{data.throttled}</div>}
        </div>
      </section>

      {/* analysis column */}
      <aside className="scroll-thin w-full shrink-0 space-y-3 border-line bg-bg p-3 xl:w-[340px] xl:overflow-y-auto xl:border-l">
        {mine.length > 0 && <Holding positions={mine} />}
        {a ? <AnalysisCards a={a} tf={tf} /> : <div className="card p-4 text-sm text-muted">Loading analysis…</div>}
        {inst?.fno && <OptionLinks symbol={symbol} seg={inst.segment} />}
        <div className="card overflow-hidden pb-1"><NewsPanel symbol={symbol} compact /></div>
        <p className="px-1 text-[10px] leading-relaxed text-faint">
          This is analysis, not financial advice. Signals come from price indicators (EMAs, Supertrend, MACD, RSI, ADX) and
          past performance doesn't guarantee future results. Paper trading only.
        </p>
      </aside>
    </div>
  );
}

function Holding({ positions }: { positions: Position[] }) {
  return (
    <div className="card p-3">
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted">You hold</div>
      {positions.map((p) => (
        <div key={p.id} className="flex items-center justify-between py-1 text-sm">
          <span className="min-w-0 truncate">
            <span className={p.direction > 0 ? "text-up" : "text-down"}>{p.direction > 0 ? "▲" : "▼"}</span> {p.symbol}
            <span className="text-muted"> × {p.qty}</span>
          </span>
          <span className={clsx("num font-semibold", tone(p.pnl))}>{inrSigned(p.pnl)}</span>
        </div>
      ))}
    </div>
  );
}

function AnalysisCards({ a, tf }: { a: Analysis; tf: string }) {
  const p = a.plan;
  const long = p.dir > 0;
  const gauge = (a.score + 100) / 2;
  return (
    <>
      <div className="card p-4">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{TF_NAME[tf]} signal</div>
          <SignalBadge signal={a.signal} />
        </div>
        <div className="mt-3">
          <div className="relative h-2 rounded-full bg-gradient-to-r from-down via-faint/40 to-up">
            <div className="absolute top-1/2 h-4 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink ring-2 ring-surface" style={{ left: `${gauge}%` }} />
          </div>
          <div className="mt-1 flex justify-between text-[10px] text-faint"><span>Strong Sell</span><span className="num font-semibold text-ink">{a.score > 0 ? "+" : ""}{a.score}</span><span>Strong Buy</span></div>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
          {[["RSI", a.rsi?.toFixed(0)], ["ADX", a.adx?.toFixed(0)], ["ATR", `${a.atr_pct?.toFixed(1)}%`]].map(([k, v]) => (
            <div key={k} className="rounded-lg bg-raised py-1.5"><div className="text-[10px] text-muted">{k}</div><div className="num text-sm font-semibold">{v}</div></div>
          ))}
        </div>
        <ul className="mt-3 space-y-1 text-xs text-muted">
          {a.why.slice(0, 6).map((w) => <li key={w} className="flex gap-1.5"><span className="text-faint">•</span>{w}</li>)}
        </ul>
        {a.setups.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-1">
            {a.setups.map((s) => (
              <span key={s.name} title={s.note} className={clsx("chip", s.dir > 0 ? "bg-up/15 text-up" : s.dir < 0 ? "bg-down/15 text-down" : "bg-raised text-muted")}>
                {s.dir > 0 ? <TrendingUp size={11} /> : s.dir < 0 ? <TrendingDown size={11} /> : <Layers size={11} />}{s.name}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted"><Target size={13} />Trade plan</div>
          <span className={clsx("chip", long ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{long ? "Long" : "Short"}</span>
        </div>
        <div className="mb-2 text-xs text-muted">{p.how}</div>
        <div className="space-y-1.5 text-sm">
          <Row k="Entry" v={px(p.entry)} />
          <Row k="Stop-loss" v={px(p.sl)} sub={`${p.risk_pct.toFixed(1)}% risk`} cls="text-down" />
          {p.targets.map((t, i) => <Row key={i} k={`Target ${i + 1}`} v={px(t)} sub={`${p.rr[i].toFixed(1)}R`} cls="text-up" />)}
        </div>
      </div>

      <div className="card p-4">
        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted">Support & resistance</div>
        <div className="space-y-1.5 text-sm">
          {[...a.levels.resistances].reverse().map((l) => <Row key={`r${l.price}`} k={`R · ${kindName(l.kind, l.touches)}`} v={px(l.price)} cls="text-down" />)}
          <div className="my-1 flex items-center gap-2 text-[11px] text-faint"><span className="h-px flex-1 bg-line" />price {px(a.price)}<span className="h-px flex-1 bg-line" /></div>
          {a.levels.supports.map((l) => <Row key={`s${l.price}`} k={`S · ${kindName(l.kind, l.touches)}`} v={px(l.price)} cls="text-up" />)}
        </div>
      </div>
    </>
  );
}

function OptionLinks({ symbol, seg }: { symbol: string; seg: "Index" | "Stock" | "Commodity" }) {
  const openOptions = useScanUI((s) => s.openOptions);
  const [, go] = useRoute();
  const open = (tab: string) => { openOptions(symbol, seg, tab); go("scanner"); };
  return (
    <div className="grid grid-cols-2 gap-2">
      <button className="btn-ghost border border-line bg-surface py-2 text-xs" onClick={() => open("options")}><Grid3x3 size={14} />Option chain</button>
      <button className="btn-ghost border border-line bg-surface py-2 text-xs" onClick={() => open("oichange")}><GitCompareArrows size={14} />OI change</button>
    </div>
  );
}

const kindName = (k: string, t: number) => k === "swing" ? `swing ×${t}` : k.replace("10-bar", "10-bar").replace("range", "range extreme");

function Row({ k, v, sub, cls }: { k: string; v: string; sub?: string; cls?: string }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted">{k}</span>
      <span className="num"><span className={clsx("font-semibold", cls)}>{v}</span>{sub && <span className="ml-2 text-[11px] text-faint">{sub}</span>}</span>
    </div>
  );
}
