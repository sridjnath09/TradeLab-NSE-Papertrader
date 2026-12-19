import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createChart, type Time } from "lightweight-charts";
import { Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useTheme } from "../lib/ui";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";
import { Empty, SectionTitle } from "./Portfolio";

type Hist = {
  trades: { id: number; symbol: string; kind: string; category: string; side: string; product: string; qty: number; entry: number; exit: number;
    entry_at: string; exit_at: string; reason: string; charges: number; pnl: number; pnl_pct: number | null }[];
  daily: { day: string; pnl: number; trades: number; wins: number; cum: number }[];
  stats: Perf;
  by_category?: (Perf & { category: string })[];
};
type Perf = { trades: number; net: number; win_rate: number | null; avg_win: number | null; avg_loss: number | null; best: number | null;
  worst: number | null; charges?: number; profit_factor?: number | null };

const REASON: Record<string, string> = { SL: "Stop-loss", TARGET: "Target", MANUAL: "Manual", "SQUARE-OFF": "Square-off", BREAKEVEN: "Breakeven", EXPIRED: "Expired" };

export function History() {
  const { data, isLoading } = useQuery({ queryKey: ["history"], queryFn: () => api.get<Hist>("/api/history") });
  const [cat, setCat] = useState<string | null>(null);
  if (isLoading || !data) return <div className="grid h-64 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  const s = data.stats;
  const trades = cat ? data.trades.filter((t) => t.category === cat) : data.trades;
  const cards: [string, string, string?][] = [
    ["Net P&L", inrSigned(s.net), tone(s.net)], ["Trades", String(s.trades)], ["Win rate", s.win_rate == null ? "—" : `${s.win_rate.toFixed(0)}%`],
    ["Avg win", inrSigned(s.avg_win), "text-up"], ["Avg loss", inrSigned(s.avg_loss), "text-down"], ["Best / worst", `${inrShort(s.best)} / ${inrShort(s.worst)}`],
  ];
  return (
    <div className="mx-auto max-w-7xl space-y-5 p-4 lg:p-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {cards.map(([k, v, c]) => (
          <div key={k} className="card p-4"><div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{k}</div><div className={clsx("num mt-1 text-lg font-bold", c)}>{v}</div></div>
        ))}
      </div>
      {data.daily.length > 0 && (
        <div className="grid gap-3 lg:grid-cols-2">
          <ChartCard title="Cumulative P&L"><PnlChart rows={data.daily} cumulative /></ChartCard>
          <ChartCard title="Daily P&L"><PnlChart rows={data.daily} /></ChartCard>
        </div>
      )}
      {(data.by_category?.length ?? 0) > 0 && <Categories rows={data.by_category!} sel={cat} onPick={(c) => setCat(c === cat ? null : c)} />}
      <section>
        <SectionTitle title={cat ? `Closed trades · ${cat}` : "Closed trades"} count={trades.length} />
        {cat && <button className="mb-2 text-xs font-semibold text-accent hover:underline" onClick={() => setCat(null)}>Show all categories</button>}
        {!trades.length ? <Empty text="No closed trades yet." /> : (
          <div className="card divide-y divide-line/70 overflow-hidden">
            {trades.map((t) => (
              <div key={t.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                <span className={clsx("chip", t.side === "LONG" ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{t.side}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2"><span className="truncate font-semibold">{t.symbol}</span>
                    {t.category && <span className="chip shrink-0 bg-raised text-muted">{t.category}</span>}</div>
                  <div className="num text-[11px] text-muted">{t.qty} · {px(t.entry)} → {px(t.exit)} · {REASON[t.reason] || t.reason} · {new Date(t.exit_at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</div>
                </div>
                <div className={clsx("num text-right font-semibold", tone(t.pnl))}>{inrSigned(t.pnl)}<div className="text-[11px] font-normal">{pct(t.pnl_pct)}</div></div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

/** Performance per trade category (stocks, stock/index/commodity futures and options). A row click filters the trade list. */
function Categories({ rows, sel, onPick }: { rows: (Perf & { category: string })[]; sel: string | null; onPick: (c: string) => void }) {
  const max = Math.max(...rows.map((r) => Math.abs(r.net)), 1);
  return (
    <section>
      <SectionTitle title="Performance by category" count={rows.length} />
      <div className="card scroll-thin overflow-x-auto">
        <table className="w-full min-w-[720px] text-[13px]">
          <thead className="text-[10px] uppercase tracking-wide text-muted">
            <tr className="border-b border-line">
              <th className="py-2 pl-4 text-left font-semibold">Category</th><th className="px-3 text-right font-semibold">Trades</th>
              <th className="px-3 text-right font-semibold">Win rate</th><th className="px-3 text-left font-semibold">Net P&L</th>
              <th className="px-3 text-right font-semibold">Avg win</th><th className="px-3 text-right font-semibold">Avg loss</th>
              <th className="px-3 text-right font-semibold">Profit factor</th><th className="px-3 text-right font-semibold">Best / worst</th>
              <th className="py-2 pl-3 pr-4 text-right font-semibold">Charges</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.map((r) => (
              <tr key={r.category} onClick={() => onPick(r.category)} tabIndex={0} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onPick(r.category)}
                className={clsx("cursor-pointer hover:bg-raised/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", sel === r.category && "bg-accent/5")}
                aria-pressed={sel === r.category}>
                <td className="py-2.5 pl-4 font-semibold">{r.category}</td>
                <td className="num px-3 text-right">{r.trades}</td>
                <td className="num px-3 text-right">{r.win_rate == null ? "—" : `${r.win_rate.toFixed(0)}%`}</td>
                <td className="px-3"><div className="flex items-center gap-2">
                  <span className={clsx("num w-24 shrink-0 font-semibold", tone(r.net))}>{inrSigned(r.net)}</span>
                  <div className="h-1.5 w-24 rounded-full bg-raised"><div className={clsx("h-full rounded-full", r.net >= 0 ? "bg-up" : "bg-down")}
                    style={{ width: `${(100 * Math.abs(r.net)) / max}%` }} /></div></div></td>
                <td className="num px-3 text-right text-up">{inrSigned(r.avg_win)}</td>
                <td className="num px-3 text-right text-down">{inrSigned(r.avg_loss)}</td>
                <td className="num px-3 text-right">{r.profit_factor == null ? "—" : r.profit_factor.toFixed(2)}</td>
                <td className="num px-3 text-right">{inrShort(r.best)} / {inrShort(r.worst)}</td>
                <td className="num py-2.5 pl-3 pr-4 text-right text-muted">{r.charges == null ? "—" : inrShort(r.charges)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-1.5 text-[11px] text-muted">Net P&L is after charges. Profit factor is total wins divided by total losses (above 1 means profitable). Click a row to see only its trades.</p>
    </section>
  );
}

function ChartCard({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="card p-4"><div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted">{title}</div><div className="h-56">{children}</div></div>;
}

const col = (n: string, a = 1) => `rgba(${getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim().split(" ").join(",")},${a})`;

/** One measure per chart (no dual axis): daily P&L as bars, cumulative P&L as an area. */
function PnlChart({ rows, cumulative }: { rows: Hist["daily"]; cumulative?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [dark] = useTheme();
  useEffect(() => {
    if (!box.current) return;
    const c = createChart(box.current, {
      autoSize: true, layout: { background: { color: "transparent" }, textColor: col("muted"), fontFamily: "Inter", fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: col("line", 0.6) } },
      rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false },
      localization: { priceFormatter: (p: number) => `₹${Math.round(p).toLocaleString("en-IN")}` },
      handleScroll: false, handleScale: false,
    });
    if (cumulative) {
      const last = rows[rows.length - 1]?.cum ?? 0;
      const s = c.addAreaSeries({ lineColor: last >= 0 ? col("up") : col("down"), lineWidth: 2,
        topColor: last >= 0 ? col("up", 0.25) : col("down", 0.25), bottomColor: "transparent", priceLineVisible: false });
      s.setData(rows.map((r) => ({ time: r.day as Time, value: r.cum })));
    } else {
      const s = c.addHistogramSeries({ priceLineVisible: false });
      s.setData(rows.map((r) => ({ time: r.day as Time, value: r.pnl, color: r.pnl >= 0 ? col("up", 0.85) : col("down", 0.85) })));
    }
    c.timeScale().fitContent();
    return () => c.remove();
  }, [rows, cumulative, dark]);
  return <div ref={box} className="h-full w-full" />;
}
