import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { useRoute, useUI } from "../lib/ui";
import { BUILDUP_DIR, type ScanRow, type Seg, useIntraday } from "../lib/scan";
import type { Instrument } from "../lib/types";
import { pct, px, scoreSignal, tone } from "../lib/format";
import { Price } from "./Price";
import { SignalArrow } from "./SignalBadge";

/** Ranked ideas: live price, signal on every timeframe, setups, futures OI, and the plan. Click a row for its chart. */
export function IdeasTable({ rows, seg, live = true, intraday = true, empty }: {
  rows: ScanRow[]; seg: Seg; live?: boolean; intraday?: boolean; empty?: string;
}) {
  const { setSymbol, openPad } = useUI();
  const [, go] = useRoute();
  useLive(live ? rows.slice(0, 60).map((r) => r.key) : []);
  const quotes = useQuotes((s) => s.quotes);
  const { data: intra = {} } = useIntraday(seg, intraday ? rows.map((r) => r.symbol) : []);
  const wl = useWatch();
  const open = (r: ScanRow) => { setSymbol(r.symbol); go("markets"); };
  const showOI = seg !== "Stock";                                     // stock futures data isn't fetched in scans
  if (!rows.length) return <div className="card px-4 py-8 text-center text-sm text-muted">{empty || "Nothing matches right now."}</div>;
  return (
    <div className="card overflow-hidden">
      <div className="scroll-thin overflow-x-auto">
        <table className="hidden w-full min-w-[1040px] text-[13px] lg:table">
          <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
            <tr>
              {["Symbol", "LTP", "Chg", "Score", "D", "1H", "30m", "15m", "5m", "Setups", "Futures OI", "Entry", "Stop", "T1", "T2", ""].filter((h) => showOI || h !== "Futures OI").map((h, i) => (
                <th key={h + i} className={clsx("px-2.5 py-2 font-semibold", ["Symbol", "Setups", "Futures OI"].includes(h) ? "text-left" : ["D", "1H", "30m", "15m", "5m"].includes(h) ? "text-center" : "text-right", i === 0 && "pl-4")}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.map((r) => {
              const q = quotes[r.key], x = intra[r.symbol] || {};
              const ltp = q?.ltp ?? r.ltp, chg = q?.chg_pct ?? r.chg;
              return (
                <tr key={r.symbol} className="group cursor-pointer hover:bg-raised/70" onClick={() => open(r)}>
                  <td className="py-2 pl-4 pr-2.5"><div className="whitespace-nowrap font-semibold">{r.symbol}</div><div className="max-w-[140px] truncate text-[11px] text-muted">{r.name}</div></td>
                  <td className="px-2.5 text-right"><Price value={ltp} /></td>
                  <td className={clsx("num px-2.5 text-right", tone(chg))}>{pct(chg)}</td>
                  <td className="px-2.5"><ScoreBar score={r.score} /></td>
                  {[r.D, x.H1 ?? r.H1, x.M30 ?? r.M30, x.M15 ?? r.M15, x.M5 ?? r.M5].map((s, i) => (
                    <td key={i} className="px-1 text-center"><SignalArrow score={s} label="" /></td>
                  ))}
                  <td className="px-2.5"><Setups list={r.setups} /></td>
                  {showOI && <td className="px-2.5"><Buildup label={r.buildup} oi={r.oi_chg} /></td>}
                  <td className="num px-2.5 text-right">{px(r.entry)}</td>
                  <td className="num px-2.5 text-right text-down">{px(r.sl)}</td>
                  <td className="num px-2.5 text-right text-up">{px(r.t1)}</td>
                  <td className="num px-2.5 text-right text-up">{px(r.t2)}</td>
                  <td className="px-2.5 pr-4" onClick={(e) => e.stopPropagation()}>
                    <div className="flex justify-end gap-1 opacity-60 transition group-hover:opacity-100">
                      <button className="rounded-md bg-buy px-2 py-0.5 text-[11px] font-bold text-white" onClick={() => openPad({ symbol: r.symbol, side: "BUY", plan: planOf(r) })}>B</button>
                      <button className="rounded-md bg-sell px-2 py-0.5 text-[11px] font-bold text-white" onClick={() => openPad({ symbol: r.symbol, side: "SELL", plan: planOf(r) })}>S</button>
                      <button title={wl.has(r.symbol) ? "In watchlist" : "Add to watchlist"} disabled={wl.has(r.symbol)} className="rounded-md border border-line p-0.5 text-muted hover:text-ink disabled:opacity-30" onClick={() => wl.add(r.symbol)}><Plus size={14} /></button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {/* phone */}
      <div className="divide-y divide-line/60 lg:hidden">
        {rows.map((r) => {
          const q = quotes[r.key], x = intra[r.symbol] || {};
          const chg = q?.chg_pct ?? r.chg;
          return (
            <button key={r.symbol} className="block w-full px-4 py-3 text-left active:bg-raised" onClick={() => open(r)}>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0"><span className="font-semibold">{r.symbol}</span> <span className="text-[11px] text-muted">{r.setups.slice(0, 2).join(" · ")}</span></div>
                <div className="text-right"><Price value={q?.ltp ?? r.ltp} className="text-sm font-semibold" /> <span className={clsx("num text-[11px]", tone(chg))}>{pct(chg)}</span></div>
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <div className="flex items-center">
                  <SignalArrow score={r.D} label="D" /><SignalArrow score={x.H1 ?? r.H1} label="1H" /><SignalArrow score={x.M15 ?? r.M15} label="15m" />
                  <span className="ml-2"><ScoreBar score={r.score} small /></span>
                </div>
                <div className="num text-[11px] text-muted">E {px(r.entry)} · <span className="text-down">SL {px(r.sl)}</span> · <span className="text-up">T {px(r.t1)}</span></div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** The row's own plan (positional or intraday ranking), so the order pad pre-fills its stop and targets. */
const planOf = (r: ScanRow) => r.entry && r.sl ? { dir: r.direction, how: r.how, entry: r.entry, sl: r.sl, risk_pct: r.risk_pct,
  targets: [r.t1, r.t2, r.t3].filter((x) => x != null), rr: [] as number[] } : null;

export function ScoreBar({ score, small }: { score: number; small?: boolean }) {
  const w = Math.min(100, Math.abs(score));
  return (
    <div className={clsx("flex items-center gap-1.5", small ? "w-20" : "w-24")} title={`${scoreSignal(score)} (${score > 0 ? "+" : ""}${Math.round(score)})`}>
      <div className="relative h-1.5 flex-1 rounded-full bg-raised">
        <span className="absolute inset-y-0 left-1/2 w-px bg-faint/50" />
        <span className={clsx("absolute inset-y-0 rounded-full", score >= 0 ? "left-1/2 bg-up" : "right-1/2 bg-down")} style={{ width: `${w / 2}%` }} />
      </div>
      <span className={clsx("num w-7 text-right text-[11px] font-semibold", tone(score))}>{score > 0 ? "+" : ""}{Math.round(score)}</span>
    </div>
  );
}

export function Buildup({ label, oi }: { label: string; oi?: number | null }) {
  const d = BUILDUP_DIR[label];
  if (!d) return <span className="text-faint">—</span>;
  return (
    <span className={clsx("inline-flex items-center gap-1 whitespace-nowrap text-[12px] font-semibold", d > 0 ? "text-up" : "text-down")}>
      {d > 0 ? "▲" : "▼"} {label}{oi != null && <span className="num font-normal text-muted">{oi > 0 ? "+" : ""}{oi.toFixed(1)}%</span>}
    </span>
  );
}

const BULL = ["Breakout", "52W high breakout", "Near breakout", "Bullish reversal", "Pullback buy", "Bullish divergence"];
const BEAR = ["Breakdown", "52W low breakdown", "Near breakdown", "Bearish reversal", "Rally sell", "Bearish divergence"];

export function Setups({ list }: { list: string[] }) {
  if (!list.length) return <span className="text-faint">—</span>;
  return (
    <div className="flex max-w-[200px] flex-wrap gap-1" title={list.join(" · ")}>
      {list.slice(0, 2).map((s) => (
        <span key={s} className={clsx("chip whitespace-nowrap px-1 py-0 text-[10px]", BULL.includes(s) ? "bg-up/12 text-up" : BEAR.includes(s) ? "bg-down/12 text-down" : "bg-raised text-muted")}>{s}</span>
      ))}
      {list.length > 2 && <span className="chip px-1 py-0 text-[10px] text-faint">+{list.length - 2}</span>}
    </div>
  );
}

export function useWatch() {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ["watchlist"], queryFn: () => api.get<Instrument[]>("/api/watchlist") });
  const set = useMemo(() => new Set(data.map((x) => x.symbol)), [data]);
  const toast = useUI((s) => s.toast);
  const m = useMutation({
    mutationFn: (sym: string) => api.put<Instrument[]>("/api/watchlist", [...data.map((x) => x.symbol), sym]),
    onSuccess: (d, sym) => { qc.setQueryData(["watchlist"], d); qc.invalidateQueries({ queryKey: ["wl-signals"] }); toast(`${sym} added to watchlist`); },
  });
  return { has: (s: string) => set.has(s), add: (s: string) => m.mutate(s) };
}
