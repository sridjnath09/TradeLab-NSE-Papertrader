import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { createChart, type Time } from "lightweight-charts";
import { Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useTheme } from "../lib/ui";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";
import { Empty, SectionTitle } from "./Portfolio";

type Hist = {
  trades: { id: number; symbol: string; kind: string; side: string; product: string; qty: number; entry: number; exit: number;
    entry_at: string; exit_at: string; reason: string; charges: number; pnl: number; pnl_pct: number | null }[];
  daily: { day: string; pnl: number; trades: number; wins: number; cum: number }[];
  stats: { trades: number; net: number; win_rate: number | null; avg_win: number | null; avg_loss: number | null; best: number | null; worst: number | null };
};

const REASON: Record<string, string> = { SL: "Stop-loss", TARGET: "Target", MANUAL: "Manual", "SQUARE-OFF": "Square-off", BREAKEVEN: "Breakeven", EXPIRED: "Expired" };

export function History() {
  const { data, isLoading } = useQuery({ queryKey: ["history"], queryFn: () => api.get<Hist>("/api/history") });
  if (isLoading || !data) return <div className="grid h-64 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  const s = data.stats;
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
      <section>
        <SectionTitle title="Closed trades" count={data.trades.length} />
        {!data.trades.length ? <Empty text="No closed trades yet." /> : (
          <div className="card divide-y divide-line/70 overflow-hidden">
            {data.trades.map((t) => (
              <div key={t.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                <span className={clsx("chip", t.side === "LONG" ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{t.side}</span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold">{t.symbol}</div>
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
