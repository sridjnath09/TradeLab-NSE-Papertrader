import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Info, Loader2, Minus, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI } from "../lib/scan";
import { px } from "../lib/format";
import { Field } from "./Scanner";
import { fmtExp, useUnderlying } from "./OptionsView";

type Row = { time: string; end: string; ltp: number | null; price_break: { kind: "high" | "low"; level: number; at: string } | null; call_chg: number; put_chg: number; diff: number;
  strength: number; dchg: number | null; dchg_pct: number | null; pcr: number | null; oi_break: "high" | "low" | null; sentiment: string; day_sentiment: string;
  flow: Flow; breakout: Breakout | null; live: boolean };
type Breakout = { dir: "up" | "down"; range_lo: number; range_hi: number; range_pts: number; ahead: boolean; both: boolean; flow: number; call: number; put: number };
type Flow = { call: number; put: number; diff: number; strength: number; label: string; counts: boolean };
type Summary = { bias: string; sentiment: string; flow: Flow; breakout: (Breakout & { time: string }) | null; breakouts: { time: string; dir: "up" | "down"; ltp: number | null }[]; turn: { at: string; dir: string; peak_at: string; peak: number } | null; strength: number; diff: number; trend: number; building: boolean; fading: boolean; text: string; flips: number;
  pcr: number | null; price_agrees: boolean | null; bullish_rows: number; bearish_rows: number };
type TO = { symbol: string; segment: string; root: string; expiry: string; expiries: string[]; day: string; sessions: string[]; base_day: string | null; interval: number;
  width: number; strikes: number[]; spot: number; open: number; rows: Row[]; summary: Summary; as_of: string; flow_minutes: number; notice: string | null;
  per_strike: { strike: number; side: "CE" | "PE"; chg: number; now: number }[] };

const signed = (x: number | null | undefined) => (x == null ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(Math.round(x)).toLocaleString("en-IN")}`);
const tone = (x: number | null | undefined) => (x == null || x === 0 ? "text-muted" : x > 0 ? "text-up" : "text-down");
const SENT: Record<string, string> = { "Strong bullish": "bg-up text-white", Bullish: "bg-up/15 text-up", Neutral: "bg-faint/15 text-muted", Bearish: "bg-down/15 text-down", "Strong bearish": "bg-down text-white",
  "Turning bearish": "bg-warn/15 text-down ring-1 ring-down/50", "Turning bullish": "bg-warn/15 text-up ring-1 ring-up/50" };
const dayLabel = (s: string) => new Date(s + "T00:00").toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short" });

const kept: { mode: "live" | "hist"; day?: string; interval: number; width: number } = { mode: "live", interval: 10, width: 7 };

/** Trending OI (OI Pulse style): call vs put OI change on the strikes near the money, interval by interval. */
export function TrendingOIView() {
  const { syms, symbol, setSym } = useUnderlying();
  const [exp, setExp] = useState<string | undefined>();
  const [mode, setMode] = useState<"live" | "hist">(kept.mode);
  const [day, setDay] = useState<string | undefined>(kept.day);
  const [interval, setIntv] = useState(kept.interval);
  const [width, setWidth] = useState(kept.width);
  Object.assign(kept, { mode, day, interval, width });               // remembered when you come back to the tab
  const { data, isLoading, isFetching, error } = useQuery({
    queryKey: ["trending-oi", symbol, exp, mode === "hist" ? day : null, interval, width], enabled: !!symbol, placeholderData: keepPreviousData, retry: false,
    refetchInterval: mode === "live" ? (interval <= 5 ? 15_000 : 30_000) : false, staleTime: 10_000, gcTime: 30 * 60_000,   // server refreshes as each minute closes
    queryFn: () => api.get<TO>(`/api/trending-oi?symbol=${encodeURIComponent(symbol!)}&interval=${interval}&width=${width}${exp ? `&expiry=${exp}` : ""}${mode === "hist" && day ? `&day=${day}` : ""}`),
  });
  const same = data?.symbol === symbol;
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const url = (extra = "") => `/api/trending-oi?symbol=${encodeURIComponent(symbol!)}&interval=${interval}&width=${width}${exp ? `&expiry=${exp}` : ""}${mode === "hist" && day ? `&day=${day}` : ""}${extra}`;
  const refresh = async () => {                                       // fetch the newest candles now, past every cache
    if (!symbol || busy) return;
    setBusy(true);
    try { qc.setQueryData(["trending-oi", symbol, exp, mode === "hist" ? day : null, interval, width], await api.get<TO>(url("&refresh=true"))); }
    finally { setBusy(false); }
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Mode</span><div className="seg w-44">
          <button data-on={mode === "live"} onClick={() => setMode("live")}>Live</button>
          <button data-on={mode === "hist"} onClick={() => { setMode("hist"); if (!day && data) setDay(data.sessions[1] || data.sessions[0]); }}>Historical</button>
        </div></div>
        <Field label="Underlying"><select className="input w-44" value={symbol || ""} onChange={(e) => { setSym(e.target.value); setExp(undefined); }}>{syms.map((s) => <option key={s}>{s}</option>)}</select></Field>
        {mode === "hist" && <Field label="Date"><select className="input w-40" value={day || ""} onChange={(e) => setDay(e.target.value)}>{(data?.sessions || []).map((s) => <option key={s} value={s}>{dayLabel(s)}</option>)}</select></Field>}
        <Field label="Expiry"><select className="input w-40" value={data?.expiry || ""} onChange={(e) => setExp(e.target.value)}>{(data?.expiries || []).map((e) => <option key={e} value={e}>{fmtExp(e)}</option>)}</select></Field>
        <Field label="Interval"><select className="input w-28" value={interval} onChange={(e) => setIntv(Number(e.target.value))}>{[3, 5, 10, 15, 30, 60].map((x) => <option key={x} value={x}>{x} min</option>)}</select></Field>
        <Field label="Strikes"><select className="input w-28" value={width} onChange={(e) => setWidth(Number(e.target.value))}>{[3, 5, 7, 10, 15].map((x) => <option key={x} value={x}>ATM ± {x}</option>)}</select></Field>
        <button className="btn-ghost mb-0.5 border border-line" title="Fetch the latest data now" onClick={refresh} disabled={busy || !symbol}>
          <RefreshCw size={14} className={busy ? "animate-spin" : ""} />Refresh</button>
        {isFetching && !busy && <Loader2 size={16} className="mb-3 animate-spin text-faint" />}
      </div>

      {error ? <div className="card px-4 py-8 text-center text-sm text-muted">{(error as Error).message}</div>
        : isLoading || !data || !same ? <div className="card grid h-56 place-items-center text-sm text-muted"><span className="flex items-center gap-2"><Loader2 size={16} className="animate-spin" />Building the OI timeline from 1-minute candles (first load takes a few seconds)…</span></div> : <>
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-muted">
          <span><b className="text-ink">Strikes:</b> <span className="num">{data.strikes.map((k) => k.toLocaleString("en-IN")).join(", ")}</span></span>
          <span className="num">{data.root} {px(data.spot)} · {dayLabel(data.day)}{data.base_day ? ` · change vs ${dayLabel(data.base_day)} close` : ""} · as of {data.as_of}</span>
        </div>
        {data.notice && <div className="card flex items-start gap-2 border-warn/40 bg-warn/10 px-3 py-2 text-[12.5px] text-warn"><Info size={15} className="mt-0.5 shrink-0" />{data.notice}</div>}
        <SummaryCards d={data} />
        <div className="card p-3"><div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted"><span className="text-sm font-semibold text-ink">OI change through the day</span>
          <span><i className="mr-1 inline-block h-0.5 w-4 bg-up align-middle" />Put OI change</span><span><i className="mr-1 inline-block h-0.5 w-4 bg-down align-middle" />Call OI change</span>
          <span><i className="mr-1 inline-block h-2.5 w-3 rounded-sm bg-accent/40 align-middle" />Difference (put − call)</span>
          <span><i className="mr-1 inline-block h-2.5 w-3 rounded-sm bg-warn/25 align-middle" />Shaded: turning against the day's lean</span>
          <span className="font-semibold">⚡ breakout</span></div>
          <TrendChart rows={[...data.rows].reverse()} /></div>
        <Table rows={data.rows} />
        <StrikeSplit d={data} />
        <div className="card flex gap-2 p-3 text-[11.5px] leading-relaxed text-muted"><Info size={15} className="mt-0.5 shrink-0 text-faint" /><div>
          <b className="text-ink">How to read it.</b> For the selected strikes, change in OI = OI at that time − OI at the previous session's close. <b>Difference</b> = put change − call change:
          positive means put writers are adding faster (support building, <span className="text-up">bullish</span>); negative means call writers are (resistance building, <span className="text-down">bearish</span>).
          <b> Strength</b> = difference ÷ the larger change: how one-sided the writing is (±100% = only one side adding). <b>Direction of change</b> compares with the previous interval: a lean whose difference keeps shrinking is fading.
          <b> Flow (30 min)</b> is the same difference over only the last 30 minutes, so a turn shows even while the day's lead since yesterday is still on the other side (faded when too small to count).
          <b> Sentiment</b> is the day's lean, or <b>Turning bearish/bullish</b> once the recent flow points the other way <i>and</i> price has moved at least 0.1% that way; it holds through quiet patches until the flow points back.
          <b> ⚡ Breakout</b>: price held a tight range for 90 minutes (under about a third of a normal day's move), then the 30-minute flow turned strongly one-sided (±60% or more) and the OI lead made a new day high/low.
          The app pops up an alert when one fires on NIFTY, SENSEX, BANK NIFTY (and Crude/Natgas in MCX hours).
          Breakouts can fail and fall back into the range: in replays of 3–10 Dec, 4 of 5 NIFTY breakouts followed through and one failed, so plan a stop (e.g. back inside the range).
          <b> Day H/L break</b> marks the price (or the OI difference) going past its high/low so far that day, with the minute it happened.
          Rows are labelled by when the interval <b>starts</b> (09:30 = 09:30 to 09:35 on 5 min); OI and LTP are as of its end. Writers are usually the better-funded side, which is why their lean is watched, but positioning can change quickly: this is analysis, not financial advice.
        </div></div>
      </>}
    </div>
  );
}

function SummaryCards({ d }: { d: TO }) {
  const s = d.summary;
  const pct = Math.max(-100, Math.min(100, s.strength));
  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <div className="card p-4">
        <div className="flex flex-wrap items-center gap-2"><span className="text-[11px] font-semibold uppercase tracking-wide text-muted">Reading now</span>
          <span className={clsx("chip text-[12.5px]", s.breakout ? (s.breakout.dir === "up" ? "bg-up text-white" : "bg-down text-white") : SENT[s.sentiment])}>{s.breakout ? "⚡ " : ""}{s.bias}</span></div>
        <p className="mt-2 text-[13.5px] leading-snug">{s.text}</p>
        {s.breakouts.length > 0 && <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">Breakouts today:
          {s.breakouts.map((b) => <span key={b.time} className={clsx("chip", b.dir === "up" ? "bg-up/15 text-up" : "bg-down/15 text-down")}>⚡ {b.dir === "up" ? "↑" : "↓"} {b.time} @ {px(b.ltp)}</span>)}</p>}
        <div className="mt-3">
          <div className="flex justify-between text-[10.5px] text-muted"><span>Bearish −100%</span><span className="num font-semibold text-ink">Strength {pct > 0 ? "+" : ""}{pct.toFixed(0)}%</span><span>+100% Bullish</span></div>
          <div className="relative mt-1 h-2.5 rounded-full bg-gradient-to-r from-down/50 via-raised to-up/50">
            <div className="absolute top-1/2 h-4 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-ink shadow" style={{ left: `${(pct + 100) / 2}%` }} />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-px self-start overflow-hidden rounded-xl border border-line bg-line text-[13px]">
        <Cell k="OI difference (put − call)" v={signed(s.diff)} c={tone(s.diff)} sub={fmtOI(Math.abs(s.diff)) + (s.diff >= 0 ? " more put OI" : " more call OI")} />
        <Cell k={`Last ${d.flow_minutes} min flow`} v={s.flow.counts ? `${s.flow.label} ${s.flow.strength > 0 ? "+" : ""}${s.flow.strength.toFixed(0)}%` : "Quiet"} c={s.flow.counts ? tone(s.flow.strength) : "text-muted"}
          sub={`calls ${signed(s.flow.call)} · puts ${signed(s.flow.put)}`} />
        <Cell k="Net PCR (these strikes)" v={s.pcr == null ? "—" : s.pcr.toFixed(2)} sub={`day lean ${s.building ? "strengthening" : s.fading ? "fading" : "steady"} (last 3 intervals ${signed(s.trend)})`} />
        <Cell k="Price agrees?" v={s.price_agrees == null ? "—" : s.price_agrees ? "Yes" : "No"} c={s.price_agrees == null ? "" : s.price_agrees ? "text-up" : "text-warn"}
          sub={s.price_agrees === false ? "price moving against the OI lean" : `${s.bullish_rows} bullish · ${s.bearish_rows} bearish intervals`} />
      </div>
    </div>
  );
}

function Cell({ k, v, sub, c }: { k: string; v: string; sub?: string; c?: string }) {
  return <div className="bg-surface px-3 py-2"><div className="text-[10px] font-medium uppercase tracking-wide text-muted">{k}</div>
    <div className={clsx("num font-semibold", c)}>{v}</div>{sub && <div className="text-[11px] text-faint">{sub}</div>}</div>;
}

function TrendChart({ rows }: { rows: Row[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(700);
  const [hi, setHi] = useState<number | null>(null);
  useEffect(() => { const el = box.current; if (!el) return; const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width))); ro.observe(el); return () => ro.disconnect(); }, []);
  const H = 240, P = { l: 62, r: 10, t: 10, b: 24 };
  const g = useMemo(() => {
    if (!rows.length) return null;
    const vals = rows.flatMap((r) => [r.call_chg, r.put_chg, r.diff, 0]);
    let lo = Math.min(...vals), hiV = Math.max(...vals); const pad = (hiV - lo || 1) * 0.08; lo -= pad; hiV += pad;
    const iw = W - P.l - P.r, ih = H - P.t - P.b, step = iw / rows.length;
    const X = (i: number) => P.l + step * (i + 0.5), Y = (v: number) => P.t + (hiV - v) / (hiV - lo) * ih;
    const line = (f: (r: Row) => number) => rows.map((r, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(f(r)).toFixed(1)}`).join("");
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((q) => lo + (hiV - lo) * q);
    const every = Math.max(1, Math.ceil(rows.length / Math.floor(iw / 56)));
    return { X, Y, step, line, ticks, every, ih };
  }, [rows, W]);
  if (!g) return null;
  const r = hi == null ? null : rows[hi];
  return (
    <div ref={box} className="relative">
      <svg width={W} height={H} className="block touch-none" onPointerLeave={() => setHi(null)}
        onPointerMove={(e) => { const x = e.clientX - e.currentTarget.getBoundingClientRect().left; const i = Math.floor((x - P.l) / g.step); setHi(i >= 0 && i < rows.length ? i : null); }}>
        {g.ticks.map((v) => <g key={v}><line x1={P.l} x2={W - P.r} y1={g.Y(v)} y2={g.Y(v)} stroke="rgb(var(--line))" strokeDasharray="2 4" />
          <text x={P.l - 6} y={g.Y(v) + 3.5} textAnchor="end" className="num fill-muted text-[10px]">{fmtOI(v)}</text></g>)}
        {rows.map((x, i) => x.sentiment.startsWith("Turning") && <rect key={`t${i}`} x={g.X(i) - g.step / 2} width={g.step} y={P.t} height={g.ih}
          fill={x.sentiment.endsWith("bearish") ? "rgb(var(--down))" : "rgb(var(--up))"} opacity={0.07} />)}
        <line x1={P.l} x2={W - P.r} y1={g.Y(0)} y2={g.Y(0)} stroke="rgb(var(--muted))" />
        {rows.map((x, i) => <rect key={i} x={g.X(i) - Math.max(1, g.step * 0.32)} width={Math.max(2, g.step * 0.64)} y={Math.min(g.Y(0), g.Y(x.diff))} height={Math.abs(g.Y(x.diff) - g.Y(0))}
          rx={2} fill={x.diff >= 0 ? "rgb(var(--up))" : "rgb(var(--down))"} opacity={hi === i ? 0.55 : 0.28} />)}
        <path d={g.line((x) => x.put_chg)} fill="none" stroke="rgb(var(--up))" strokeWidth={2} strokeLinejoin="round" />
        <path d={g.line((x) => x.call_chg)} fill="none" stroke="rgb(var(--down))" strokeWidth={2} strokeLinejoin="round" />
        {rows.map((x, i) => x.breakout && <g key={`b${i}`}>
          <line x1={g.X(i)} x2={g.X(i)} y1={P.t} y2={P.t + g.ih} stroke={x.breakout.dir === "up" ? "rgb(var(--up))" : "rgb(var(--down))"} strokeDasharray="3 3" />
          <text x={g.X(i)} y={P.t + 12} textAnchor="middle" className={clsx("text-[11px] font-bold", x.breakout.dir === "up" ? "fill-up" : "fill-down")}>⚡{x.breakout.dir === "up" ? "↑" : "↓"}</text></g>)}
        {rows.map((x, i) => i % g.every === 0 && <text key={i} x={g.X(i)} y={H - 7} textAnchor="middle" className="num fill-muted text-[10px]">{x.time}</text>)}
        {hi != null && <line x1={g.X(hi)} x2={g.X(hi)} y1={P.t} y2={P.t + g.ih} stroke="rgb(var(--muted))" />}
      </svg>
      {r && <div className="pointer-events-none absolute top-2 z-10 w-52 rounded-lg border border-line bg-surface/95 px-3 py-2 text-xs shadow-pop"
        style={{ left: Math.min(Math.max(P.l, g.X(hi!) + 12), W - 215) }}>
        <div className="num font-semibold">{r.time}–{r.end} · {px(r.ltp)}</div>
        <div className="flex justify-between"><span className="text-muted">Put OI chg</span><span className="num text-up">{signed(r.put_chg)}</span></div>
        <div className="flex justify-between"><span className="text-muted">Call OI chg</span><span className="num text-down">{signed(r.call_chg)}</span></div>
        <div className="flex justify-between"><span className="text-muted">Difference</span><span className={clsx("num font-semibold", tone(r.diff))}>{signed(r.diff)}</span></div>
        <div className="flex justify-between"><span className="text-muted">Strength</span><span className="num">{r.strength.toFixed(0)}%</span></div>
        <div className="flex justify-between"><span className="text-muted">30-min flow</span><span className={clsx("num", r.flow.counts ? tone(r.flow.strength) : "text-faint")}>{r.flow.counts ? `${r.flow.strength.toFixed(0)}%` : "quiet"}</span></div>
        <div className="mt-0.5 text-[11px] font-semibold">{r.sentiment}</div>
        {r.breakout && <div className={clsx("text-[11px] font-bold", r.breakout.dir === "up" ? "text-up" : "text-down")}>⚡ Breakout {r.breakout.dir}</div>}
      </div>}
    </div>
  );
}

function Table({ rows }: { rows: Row[] }) {
  const H = ["Time", "Signal", "LTP", "Day H/L break", "Chng in call OI", "Chng in put OI", "Diff in OI", "Strength", "Direction", "Chng in direction", "Direction chng %", "Net PCR", "OI diff day H/L", "Flow (30 min)", "Sentiment"];
  return (
    <div className="card overflow-hidden">
      <div className="scroll-thin max-h-[560px] overflow-auto">
        <table className="w-full min-w-[1420px] text-[12.5px]">
          <thead className="sticky top-0 z-10 bg-raised text-[10px] uppercase tracking-wide text-muted">
            <tr>{H.map((h, i) => <th key={h} className={clsx("px-2.5 py-2 font-semibold", i < 4 || i === 7 || i === 8 || i >= 12 ? "text-center" : "text-right")} title={h.startsWith("Flow") ? "Put change − call change over the last 30 minutes only: shows a turn even while the day's lead is on the other side" : undefined}>{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.map((r) => (
              <tr key={r.time} className={clsx("hover:bg-raised/60", r.live && "bg-accent/5", r.breakout && (r.breakout.dir === "up" ? "bg-up/8" : "bg-down/8"))}>
                <td className="num whitespace-nowrap px-2.5 py-1.5 text-center"><span className="font-semibold">{r.time}</span><span className="text-[10.5px] text-faint">–{r.end}</span>
                  {r.live && <span className="ml-1 text-[9px] font-bold text-accent">LIVE</span>}</td>
                <td className="px-2.5 text-center">{r.breakout ? <BreakoutChip b={r.breakout} /> : <span className="text-faint">—</span>}</td>
                <td className="num px-2.5 text-center">{px(r.ltp)}</td>
                <td className="px-2.5 text-center">{r.price_break ? <span className={clsx("chip whitespace-nowrap", r.price_break.kind === "high" ? "bg-up text-white" : "bg-down text-white")}>
                  {r.price_break.kind === "high" ? "D.H.B." : "D.L.B."} ({px(r.price_break.level)}) @ {r.price_break.at}</span> : <span className="text-faint">—</span>}</td>
                <td className="num px-2.5 text-right">{signed(r.call_chg)}</td>
                <td className="num px-2.5 text-right">{signed(r.put_chg)}</td>
                <td className={clsx("num px-2.5 text-right font-semibold", tone(r.diff))}>{signed(r.diff)}</td>
                <td className="px-2.5"><StrengthBar v={r.strength} /></td>
                <td className="px-2.5 text-center">{r.dchg == null ? <Minus size={14} className="mx-auto text-faint" /> : <span className={clsx("inline-grid h-6 w-6 place-items-center rounded-md text-white", r.dchg >= 0 ? "bg-up" : "bg-down")}>
                  {r.dchg >= 0 ? <ArrowUp size={14} /> : <ArrowDown size={14} />}</span>}</td>
                <td className={clsx("num px-2.5 text-right", tone(r.dchg))}>{signed(r.dchg)}</td>
                <td className={clsx("num px-2.5 text-right", tone(r.dchg_pct))}>{r.dchg_pct == null ? "—" : `${r.dchg_pct > 0 ? "+" : ""}${r.dchg_pct.toFixed(1)}%`}</td>
                <td className="num px-2.5 text-center font-semibold">{r.pcr == null ? "—" : r.pcr.toFixed(2)}</td>
                <td className="px-2.5 text-center">{r.oi_break ? <span className={clsx("chip whitespace-nowrap", r.oi_break === "high" ? "bg-up/15 text-up" : "bg-down/15 text-down")}>Day {r.oi_break === "high" ? "high" : "low"} break</span> : <span className="text-faint">—</span>}</td>
                <td className="px-2.5" title={`calls ${signed(r.flow.call)} · puts ${signed(r.flow.put)}`}><div className={clsx(!r.flow.counts && "opacity-35")}><StrengthBar v={r.flow.strength} /></div></td>
                <td className="px-2.5 text-center"><span className={clsx("chip whitespace-nowrap", SENT[r.sentiment])}>{r.sentiment}</span>
                  {r.sentiment.startsWith("Turning") && <div className="text-[9.5px] text-faint">day: {r.day_sentiment.toLowerCase()}</div>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BreakoutChip({ b }: { b: Breakout }) {
  const up = b.dir === "up";
  const tip = `Out of a ${Math.round(b.range_pts)}-pt range (${Math.round(b.range_lo).toLocaleString("en-IN")}–${Math.round(b.range_hi).toLocaleString("en-IN")}) held for 90 min. `
    + `30-min flow ${b.flow > 0 ? "+" : ""}${b.flow.toFixed(0)}%: calls ${signed(b.call)}, puts ${signed(b.put)}.`
    + (b.ahead ? " OI made its day " + (up ? "high" : "low") + " before price did." : "") + (b.both ? " Both sides agree." : "");
  return (
    <span title={tip} className={clsx("chip whitespace-nowrap", up ? "bg-up text-white" : "bg-down text-white")}>
      ⚡ Breakout {up ? "↑" : "↓"}
    </span>
  );
}

function StrengthBar({ v }: { v: number }) {
  const a = Math.min(100, Math.abs(v));
  return (
    <div className="mx-auto flex w-28 items-center gap-1.5">
      <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-raised">
        <div className={clsx("absolute inset-y-0 left-0 rounded-full", v >= 0 ? "bg-up" : "bg-down")} style={{ width: `${a}%` }} />
      </div>
      <span className={clsx("num w-10 text-right text-[11px] font-semibold", tone(v))}>{v > 0 ? "+" : ""}{v.toFixed(0)}%</span>
    </div>
  );
}

/** Where the change came from: per strike, put change (left, support) and call change (right, resistance). */
function StrikeSplit({ d }: { d: TO }) {
  const by = new Map<number, { CE?: number; PE?: number }>();
  d.per_strike.forEach((x) => { const o = by.get(x.strike) || {}; o[x.side] = x.chg; by.set(x.strike, o); });
  const items = [...by.entries()].sort((a, b) => b[0] - a[0]);
  const max = Math.max(1, ...items.flatMap(([, o]) => [Math.abs(o.CE || 0), Math.abs(o.PE || 0)]));
  const atm = d.strikes.reduce((a, b) => (Math.abs(b - d.spot) < Math.abs(a - d.spot) ? b : a), d.strikes[0]);
  return (
    <div className="card p-3">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 text-[11px] text-muted"><span className="text-sm font-semibold text-ink">Where the change came from (latest)</span>
        <span><i className="mr-1 inline-block h-2.5 w-3 rounded-sm bg-up/70 align-middle" />Put OI change (support)</span><span><i className="mr-1 inline-block h-2.5 w-3 rounded-sm bg-down/70 align-middle" />Call OI change (resistance)</span></div>
      <div className="space-y-0.5">{items.map(([k, o]) => (
        <div key={k} className={clsx("grid grid-cols-[1fr_76px_1fr] items-center gap-2 text-[11.5px]", k === atm && "rounded bg-accent/8")}>
          <div className="flex items-center justify-end gap-1.5"><span className={clsx("num", tone(o.PE))}>{o.PE == null ? "" : fmtOI(o.PE)}</span>
            <div className="h-2.5 rounded-sm bg-up/70" style={{ width: `${(Math.abs(o.PE || 0) / max) * 70}%`, opacity: (o.PE || 0) < 0 ? 0.4 : 1 }} /></div>
          <div className="num text-center font-semibold">{k.toLocaleString("en-IN")}{k === atm && <span className="ml-1 text-[9px] text-accent">ATM</span>}</div>
          <div className="flex items-center gap-1.5"><div className="h-2.5 rounded-sm bg-down/70" style={{ width: `${(Math.abs(o.CE || 0) / max) * 70}%`, opacity: (o.CE || 0) < 0 ? 0.4 : 1 }} />
            <span className={clsx("num", o.CE == null ? "" : (o.CE || 0) >= 0 ? "text-down" : "text-up")}>{o.CE == null ? "" : fmtOI(o.CE)}</span></div>
        </div>
      ))}</div>
      <p className="mt-2 text-[10.5px] text-faint">Faded bars are OI falling (writers leaving). Values in shares (lots × lot size).</p>
    </div>
  );
}
