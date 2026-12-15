import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, ChevronDown, Download, Flame, Landmark, Loader2, Newspaper, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { BUILDUPS, BUILDUP_DIR, type ScanRow, type Seg, useScan, useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { pct, tone } from "../lib/format";
import { IdeasTable } from "../components/IdeasTable";
import { FocusCards } from "../components/FocusCards";
import { NewsPanel } from "../components/NewsPanel";
import { OptionsView } from "./OptionsView";
import { OIChangeView } from "./OIChangeView";
import { TrendingOIView } from "./TrendingOIView";
import { EntriesView } from "./EntriesView";
import { SwingView } from "./SwingView";
import { TriggersView } from "./TriggersView";
import { StraddleView } from "./StraddleView";
import { CycleView } from "./CycleView";
import { FuturesView } from "./FuturesView";
import { UOAView } from "./UOAView";
import { TrapsView } from "./TrapsView";

const LABEL: Record<string, string> = { top: "Top ideas", swing: "Swing top 5", futpicks: "Futures top 5", entries: "Fresh entries", setups: "Breakouts", screener: "Screener", futoi: "Futures OI",
  cycle: "Build-up cycle", options: "Option chain", oichange: "OI change", trendoi: "Trending OI", triggers: "OI triggers", uoa: "Unusual activity",
  traps: "Traps", straddle: "Straddle" };
const TAB_GROUPS: [string, string[]][] = [["Scans", ["top", "swing", "futpicks", "entries", "setups", "screener"]],
  ["F&O tools", ["futoi", "cycle", "options", "oichange", "trendoi", "triggers", "uoa", "traps", "straddle"]]];
const NSE_ONLY = ["cycle", "triggers", "uoa", "traps", "straddle"];
const NOT_STOCKS = ["trendoi"];                                   // Trending OI: indices and MCX only
const MARKETS: [Seg, string, typeof Landmark][] = [["Index", "Indices", Landmark], ["Stock", "Stocks", Building2], ["Commodity", "MCX", Flame]];
const TOOL_TABS: Record<string, () => JSX.Element> = { swing: SwingView, futpicks: FuturesView, entries: EntriesView, options: OptionsView, oichange: OIChangeView, trendoi: TrendingOIView, triggers: TriggersView,
  straddle: StraddleView, cycle: CycleView, uoa: UOAView, traps: TrapsView };
const FOCUS = ["NIFTY 50", "SENSEX", "BANK NIFTY"];

export function Scanner() {
  const { seg, setSeg, tab, setTab } = useScanUI();
  const { data, isLoading } = useScan(seg);
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const [news, setNews] = useState(() => { try { return localStorage.getItem("news") !== "0"; } catch { return true; } });
  const toggleNews = () => { setNews(!news); try { localStorage.setItem("news", news ? "0" : "1"); } catch { /* private mode */ } };
  const refresh = async () => {
    await api.get(`/api/scan?seg=${seg}&force=true`);
    toast("Re-scanning in the background. Results update here when ready.");
    window.setTimeout(() => qc.invalidateQueries({ queryKey: ["scan", seg] }), 8000);
  };
  const rows = data?.rows || [];
  const view = seg === "Stock" && NOT_STOCKS.includes(tab) ? "oichange" : tab;   // hidden for stocks: nearest OI view instead
  const Tool = TOOL_TABS[view];

  return (
    <div className="flex min-h-full">
      <div className="min-w-0 flex-1 space-y-4 p-4 lg:p-5">
        {/* market (what to scan) on its own row, views below as an underlined tab bar */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="hidden text-[11px] font-semibold uppercase tracking-wider text-muted sm:inline">Market</span>
          <div className="flex rounded-xl border border-line bg-surface p-1 shadow-sm">
            {MARKETS.map(([s, lab, Icon]) => (
              <button key={s} onClick={() => setSeg(s)}
                className={clsx("flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition sm:px-4",
                  seg === s ? "bg-accent text-white shadow" : "text-muted hover:bg-raised hover:text-ink")}>
                <Icon size={15} />{lab}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center">
            <ScanStatus asof={data?.asof} busy={data?.busy} apiMin={data?.api_min} throttled={data?.throttled_until} />
            <button className="btn-ghost p-2" title="Re-scan now" onClick={refresh}><RefreshCw size={16} className={data?.busy ? "animate-spin" : ""} /></button>
            <button className={clsx("btn-ghost hidden p-2 2xl:inline-flex", news && "text-accent")} title="News" onClick={toggleNews}><Newspaper size={16} /></button>
          </div>
        </div>
        <div className="scroll-thin -mx-1 flex items-end gap-5 overflow-x-auto border-b border-line px-1">
          {TAB_GROUPS.map(([g, keys]) => (
            <div key={g} className="flex shrink-0 flex-col">
              <span className="px-2 text-[9.5px] font-bold uppercase tracking-wider text-faint">{g}</span>
              <div className="flex">
                {keys.filter((k) => !(seg === "Stock" && NOT_STOCKS.includes(k))).map((k) => {
                  const na = seg === "Commodity" && NSE_ONLY.includes(k);
                  return (
                    <button key={k} onClick={() => setTab(k)} title={na ? "NSE/BSE only: switch Market to Indices or Stocks" : undefined}
                      className={clsx("-mb-px whitespace-nowrap border-b-2 px-2.5 pb-2 pt-1 text-[13px] font-semibold transition",
                        view === k ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink", na && "opacity-40")}>
                      {LABEL[k]}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {Tool ? <Tool />
          : isLoading || data?.status === "loading" ? <Loading seg={seg} />
          : view === "top" ? <TopIdeas rows={rows} seg={seg} />
          : view === "setups" ? <SetupGroups rows={rows} seg={seg} />
          : view === "screener" ? <Screener rows={rows} seg={seg} />
          : <FuturesOI rows={rows} />}
        <p className="text-[10px] leading-relaxed text-faint">
          This is analysis, not financial advice. Scores blend daily and weekly trend (plus 1H/15m for the shortlist), setups, futures OI build-up and
          strength vs Nifty. Rankings use today's universe (Nifty 500 + F&O), so stocks that dropped out of the index are not included. Paper trading only.
        </p>
      </div>
      {news && <aside className="hidden w-[300px] shrink-0 border-l border-line bg-surface 2xl:block"><div className="sticky top-0 h-[calc(100vh-56px)]"><NewsPanel /></div></aside>}
    </div>
  );
}

function ScanStatus({ asof, busy, apiMin, throttled }: { asof?: number | null; busy?: boolean; apiMin?: number; throttled?: number | null }) {
  const t = asof ? new Date(asof * 1000).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : null;
  return (
    <span className="hidden text-[11px] text-faint md:inline" title={`Upstox API calls in the last minute: ${apiMin ?? 0}`}>
      {throttled ? <span className="text-warn">Upstox asked us to slow down · </span> : null}
      {busy ? "scanning…" : t ? `scanned ${t}` : ""}
    </span>
  );
}

function Loading({ seg }: { seg: Seg }) {
  return (
    <div className="card flex flex-col items-center gap-3 px-4 py-16 text-center">
      <Loader2 className="animate-spin text-accent" />
      <div className="text-sm font-semibold">Scanning {seg === "Stock" ? "~500 stocks" : seg === "Index" ? "the indices" : "MCX commodities"}…</div>
      <div className="max-w-md text-xs text-muted">The first scan after the server starts takes a little while. After that it re-scans in the background every 2 minutes while markets are open.</div>
    </div>
  );
}

// ---------------- Top ideas ----------------
type IntraIdea = { symbol: string; key: string; score: number; parts: Record<string, number>; M5: number; M15: number; M30: number | null; H1: number; htf: number;
  ltp: number; chg: number | null; vwap: number | null; vwap_dist: number | null; orb: string; rvol: number | null; tags: string[]; why: string[];
  how: string; entry: number; sl: number; risk_pct: number; t1: number; t2: number; t3: number; rr2: number; session: string };
type IntraResp = { status: "ready" | "loading"; busy: boolean; progress: [number, number]; error: string | null; asof: number | null; rows: IntraIdea[] };
const savedMode = (): "positional" | "intraday" => { try { return localStorage.getItem("ideasMode") === "intraday" ? "intraday" : "positional"; } catch { return "positional"; } };

/** Intraday mode: the same rows, re-scored and re-planned on today's 5m / 15m / 1h action (F&O stocks only). */
function useIntradayIdeas(on: boolean, rows: ScanRow[]) {
  const { data } = useQuery({ queryKey: ["ideas-intraday"], queryFn: () => api.get<IntraResp>("/api/ideas/intraday"), enabled: on,
    refetchInterval: (q) => (q.state.data?.status === "ready" && !q.state.data.busy ? 60_000 : 5000), staleTime: 30_000, gcTime: 30 * 60_000 });
  const merged = useMemo(() => {
    if (!on || data?.status !== "ready") return null;
    const base = new Map(rows.map((r) => [r.symbol, r]));
    return data.rows.flatMap((x): ScanRow[] => {
      const r = base.get(x.symbol);
      if (!r) return [];
      return [{ ...r, score: x.score, direction: x.score >= 0 ? 1 : -1, H1: x.H1, M15: x.M15, M5: x.M5, M30: x.M30, how: x.how, entry: x.entry, sl: x.sl,
        risk_pct: x.risk_pct, t1: x.t1, t2: x.t2, t3: x.t3, rr2: x.rr2, setups: x.tags, setup_notes: x.why.join(" · ") }];
    });
  }, [on, data, rows]);
  return { data, merged };
}

function TopIdeas({ rows, seg }: { rows: ScanRow[]; seg: Seg }) {
  const [minTo, setMinTo] = useState(10);
  const [fno, setFno] = useState(false);
  const [n, setN] = useState(15);
  const [oiF, setOiF] = useState<string[]>([]);
  const [mode, setModeS] = useState(savedMode);
  const setMode = (m: "positional" | "intraday") => { setModeS(m); try { localStorage.setItem("ideasMode", m); } catch { /* private mode */ } };
  const intra = seg === "Stock" && mode === "intraday";
  const { data: idata, merged } = useIntradayIdeas(intra, rows);
  const src = intra ? merged ?? [] : rows;
  const pool = useMemo(() => {
    let p = src.filter((r) => r.segment !== "Stock" || (r.turnover_cr ?? 0) >= minTo);
    if (fno) p = p.filter((r) => r.fno);
    if (seg === "Index") p = p.filter((r) => !FOCUS.includes(r.symbol));
    return p;
  }, [src, minTo, fno, seg]);
  const counts = useMemo(() => Object.fromEntries(BUILDUPS.map((b) => [b, pool.filter((r) => r.buildup === b).length])), [pool]);
  const f = oiF.length ? pool.filter((r) => oiF.includes(r.buildup)) : pool;
  const bull = [...f].filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, n);
  const bear = [...f].filter((r) => r.score < 0).sort((a, b) => a.score - b.score).slice(0, n);
  return (
    <div className="space-y-4">
      {seg === "Index" && <><SectionHead title="Nifty 50 · Sensex · Bank Nifty" /><FocusCards /></>}
      {seg !== "Index" && <>
      {seg === "Stock" && <div className="flex flex-wrap items-center gap-3">
        <div className="seg w-64">
          <button data-on={!intra} onClick={() => setMode("positional")}>Positional</button>
          <button data-on={intra} onClick={() => setMode("intraday")}>Intraday</button>
        </div>
        <span className="text-xs text-muted">{intra
          ? <>F&O stocks ranked on today's action: 15m / 1h / 5m trend, VWAP, opening range, volume vs normal, daily trend.
            {idata?.asof ? ` Updated ${new Date(idata.asof * 1000).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}, after each 15-minute bar.` : ""}
            {idata?.rows?.[0] && idata.rows[0].session !== new Date().toLocaleDateString("en-CA") ? ` From the ${idata.rows[0].session} session (market closed).` : ""}</>
          : "Daily and weekly trend, setups, futures OI and strength vs Nifty: trades held for days to weeks."}</span>
      </div>}
      {intra && !merged ? <div className="card flex items-center justify-center gap-2 px-4 py-12 text-sm text-muted"><Loader2 size={16} className="animate-spin" />
        Scoring F&O stocks on today's intraday charts{idata?.progress?.[1] ? ` (${idata.progress[0]}/${idata.progress[1]})` : ""}…</div> : <>
      <div className="flex flex-wrap items-end gap-3">
        {seg === "Stock" && <Field label="Min turnover ₹ cr/day"><input className="input w-28" type="number" value={minTo} onChange={(e) => setMinTo(Number(e.target.value))} /></Field>}
        {seg === "Stock" && !intra && <Toggle on={fno} set={setFno} label="F&O only" />}
        <Field label="Show top"><select className="input w-24" value={n} onChange={(e) => setN(Number(e.target.value))}>{[10, 15, 25, 40].map((x) => <option key={x}>{x}</option>)}</select></Field>
        <div>
          <span className="label">Futures OI build-up (today)</span>
          <div className="flex flex-wrap gap-1">
            {BUILDUPS.map((b) => {
              const on = oiF.includes(b), d = BUILDUP_DIR[b];
              return (
                <button key={b} onClick={() => setOiF(on ? oiF.filter((x) => x !== b) : [...oiF, b])}
                  className={clsx("chip border py-1 transition", on ? (d > 0 ? "border-up bg-up/15 text-up" : "border-down bg-down/15 text-down") : "border-line text-muted hover:text-ink")}>
                  {d > 0 ? "▲" : "▼"} {b} <span className="text-faint">{counts[b]}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <SectionHead title={intra ? "Intraday longs, ranked" : "Bullish, ranked"} tone="up" count={bull.length} />
      <IdeasTable rows={bull} seg={seg} intraday={!intra} />
      <SectionHead title={intra ? "Intraday shorts, ranked" : "Bearish, ranked"} tone="down" count={bear.length} />
      <IdeasTable rows={bear} seg={seg} intraday={!intra} />
      {intra && <p className="text-[11px] text-muted">Intraday score = 0.55 × (0.45 × 15m + 0.35 × 1h + 0.20 × 5m chart score) ± 10 VWAP ± 8 opening range (first 15 min) ± 8 daily trend,
        plus up to 8 when volume runs above normal for this time of day. Entry, stop and targets come from the 15-minute chart; exit by the close. Futures OI is today's.
        A fixed description of today's chart, not backtested. This is analysis, not financial advice.</p>}
      </>}
      </>}
    </div>
  );
}

// ---------------- Breakouts & reversals ----------------
const GROUPS: [string, string[], number][] = [
  ["Breakouts", ["52W high breakout", "Breakout"], 1], ["Potential breakouts (coiling under resistance)", ["Near breakout"], 1],
  ["Bullish reversals", ["Bullish reversal"], 1], ["Pullback buys in uptrends", ["Pullback buy"], 1],
  ["Breakdowns", ["52W low breakdown", "Breakdown"], -1], ["Potential breakdowns", ["Near breakdown"], -1],
  ["Bearish reversals", ["Bearish reversal"], -1], ["Rally sells in downtrends", ["Rally sell"], -1],
  ["Squeezes (big move likely, direction unknown)", ["Squeeze"], 0],
];

function SetupGroups({ rows, seg }: { rows: ScanRow[]; seg: Seg }) {
  const [minTo, setMinTo] = useState(10);
  const [open, setOpen] = useState<Record<number, boolean>>({ 0: true, 1: true });
  const pool = rows.filter((r) => r.segment !== "Stock" || (r.turnover_cr ?? 0) >= minTo);
  return (
    <div className="space-y-3">
      {seg === "Stock" && <Field label="Min turnover ₹ cr/day"><input className="input w-28" type="number" value={minTo} onChange={(e) => setMinTo(Number(e.target.value))} /></Field>}
      {GROUPS.map(([title, names, d], i) => {
        const sub = pool.filter((r) => r.setups.some((s) => names.includes(s))).sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
        const isOpen = open[i] && sub.length > 0;
        return (
          <div key={title} className="card overflow-hidden">
            <button className="flex w-full items-center gap-2 px-4 py-3 text-left" onClick={() => setOpen({ ...open, [i]: !open[i] })}>
              <span className={clsx("text-xs", d > 0 ? "text-up" : d < 0 ? "text-down" : "text-warn")}>{d > 0 ? "▲" : d < 0 ? "▼" : "◆"}</span>
              <span className="flex-1 text-sm font-semibold">{title}</span>
              <span className="chip bg-raised text-muted">{sub.length}</span>
              <ChevronDown size={16} className={clsx("text-faint transition", isOpen && "rotate-180")} />
            </button>
            {isOpen && (
              <div className="border-t border-line p-3">
                <IdeasTable rows={sub.slice(0, i < 2 ? 15 : 30)} seg={seg} intraday={i < 2} />
                <div className="mt-2 space-y-0.5 px-1 text-[11px] text-muted">
                  {sub.slice(0, 6).map((r) => <div key={r.symbol}><b className="text-ink">{r.symbol}</b>: {r.setup_notes}</div>)}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------- Screener ----------------
function Screener({ rows, seg }: { rows: ScanRow[]; seg: Seg }) {
  const [dir, setDir] = useState("All");
  const [setup, setSetup] = useState("");
  const [bu, setBu] = useState("");
  const [sector, setSector] = useState("");
  const [cap, setCap] = useState("");
  const [minTo, setMinTo] = useState(0);
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(50);
  const setupsAll = useMemo(() => [...new Set(rows.flatMap((r) => r.setups))].sort(), [rows]);
  const sectors = useMemo(() => [...new Set(rows.map((r) => r.sector).filter(Boolean))].sort(), [rows]);
  const f = useMemo(() => {
    let x = rows;
    if (dir === "Bullish") x = x.filter((r) => r.score >= 15);
    if (dir === "Bearish") x = x.filter((r) => r.score <= -15);
    if (dir === "Neutral") x = x.filter((r) => Math.abs(r.score) < 15);
    if (setup) x = x.filter((r) => r.setups.includes(setup));
    if (bu) x = x.filter((r) => r.buildup === bu);
    if (sector) x = x.filter((r) => r.sector === sector);
    if (cap) x = x.filter((r) => r.cap === cap);
    if (minTo) x = x.filter((r) => r.segment !== "Stock" || (r.turnover_cr ?? 0) >= minTo);
    if (q) { const t = q.toUpperCase(); x = x.filter((r) => r.symbol.includes(t) || (r.name || "").toUpperCase().includes(t)); }
    return [...x].sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
  }, [rows, dir, setup, bu, sector, cap, minTo, q]);
  const csv = () => {
    const cols: (keyof ScanRow)[] = ["symbol", "name", "sector", "ltp", "chg", "score", "D", "W", "buildup", "oi_chg", "rsi", "adx", "entry", "sl", "t1", "t2", "t3"];
    const body = [cols.join(","), ...f.map((r) => cols.map((c) => JSON.stringify(r[c] ?? "")).join(","))].join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([body], { type: "text/csv" }));
    a.download = `scan-${seg.toLowerCase()}.csv`; a.click();
  };
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
        <Field label="Direction"><select className="input" value={dir} onChange={(e) => setDir(e.target.value)}>{["All", "Bullish", "Bearish", "Neutral"].map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Setup"><select className="input" value={setup} onChange={(e) => setSetup(e.target.value)}><option value="">Any</option>{setupsAll.map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="OI build-up"><select className="input" value={bu} onChange={(e) => setBu(e.target.value)}><option value="">Any</option>{BUILDUPS.map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Sector"><select className="input" value={sector} onChange={(e) => setSector(e.target.value)}><option value="">Any</option>{sectors.map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Cap"><select className="input" value={cap} onChange={(e) => setCap(e.target.value)}><option value="">Any</option>{["large", "mid", "small", "F&O"].map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Min turnover ₹ cr"><input className="input" type="number" value={minTo} onChange={(e) => setMinTo(Number(e.target.value))} /></Field>
        <Field label="Search"><input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol / name" /></Field>
        <div className="flex items-end"><button className="btn-ghost w-full border border-line" onClick={csv}><Download size={14} />CSV</button></div>
      </div>
      <div className="text-xs text-muted">{f.length} matches{f.length > limit && ` · showing ${limit}`}</div>
      <IdeasTable rows={f.slice(0, limit)} seg={seg} intraday={false} live={false} />
      {f.length > limit && <button className="btn-ghost mx-auto block border border-line" onClick={() => setLimit(limit + 50)}>Show 50 more</button>}
    </div>
  );
}

// ---------------- Futures OI ----------------
function FuturesOI({ rows }: { rows: ScanRow[] }) {
  const { setSymbol } = useUI();
  const [, go] = useRoute();
  const f = rows.filter((r) => BUILDUP_DIR[r.buildup]);
  if (!rows.some((r) => r.fno)) return <div className="card px-4 py-8 text-center text-sm text-muted">No futures in this universe.</div>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">Near-month futures today. Long build-up = price ▲ OI ▲ (new longs) · Short covering = price ▲ OI ▼ ·
        Short build-up = price ▼ OI ▲ (new shorts) · Long unwinding = price ▼ OI ▼. Biggest OI change first.</p>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {BUILDUPS.map((b) => {
          const sub = f.filter((r) => r.buildup === b).sort((x, y) => Math.abs(y.oi_chg ?? 0) - Math.abs(x.oi_chg ?? 0));
          const d = BUILDUP_DIR[b];
          return (
            <div key={b} className="card overflow-hidden">
              <div className={clsx("flex items-center justify-between px-4 py-2.5 text-sm font-semibold", d > 0 ? "bg-up/10 text-up" : "bg-down/10 text-down")}>
                <span>{d > 0 ? "▲" : "▼"} {b}</span><span className="chip bg-surface/60">{sub.length}</span>
              </div>
              <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 border-b border-line px-4 py-1.5 text-[10px] font-semibold uppercase text-muted"><span>Symbol</span><span>Price</span><span>OI</span></div>
              <div className="divide-y divide-line/60">
                {sub.slice(0, 15).map((r) => (
                  <button key={r.symbol} onClick={() => { setSymbol(r.symbol); go("markets"); }} className="grid w-full grid-cols-[1fr_auto_auto] gap-x-3 px-4 py-1.5 text-left text-[13px] hover:bg-raised">
                    <span className="truncate font-semibold">{r.symbol}</span>
                    <span className={clsx("num", tone(r.fut_chg))}>{pct(r.fut_chg)}</span>
                    <span className={clsx("num w-14 text-right", tone(r.oi_chg))}>{pct(r.oi_chg)}</span>
                  </button>
                ))}
                {!sub.length && <div className="px-4 py-4 text-xs text-muted">None today.</div>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------- bits ----------------
export function SectionHead({ title, tone: t, count }: { title: string; tone?: "up" | "down"; count?: number }) {
  return (
    <h2 className="flex items-center gap-2 text-sm font-semibold">
      {t && <span className={t === "up" ? "text-up" : "text-down"}>{t === "up" ? "▲" : "▼"}</span>}{title}
      {count != null && <span className="chip bg-raised text-muted">{count}</span>}
    </h2>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block"><span className="label">{label}</span>{children}</label>;
}

function Toggle({ on, set, label }: { on: boolean; set: (b: boolean) => void; label: string }) {
  return (
    <button onClick={() => set(!on)} className="flex h-[38px] items-center gap-2 text-sm font-medium">
      <span className={clsx("relative h-5 w-9 rounded-full transition", on ? "bg-accent" : "bg-line")}><span className={clsx("absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all", on ? "left-[18px]" : "left-0.5")} /></span>{label}
    </button>
  );
}
