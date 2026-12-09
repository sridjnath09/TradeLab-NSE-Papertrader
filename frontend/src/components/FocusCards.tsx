import { useQuery } from "@tanstack/react-query";
import { BarChart3, GitCompareArrows, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuote } from "../lib/live";
import { useRoute, useUI } from "../lib/ui";
import { fmtOI, levelName, type ScanRow, useScanUI } from "../lib/scan";
import { pct, px, scoreSignal, tone } from "../lib/format";
import { Price } from "./Price";
import { SignalBadge } from "./SignalBadge";
import { Buildup } from "./IdeasTable";

type Card = ScanRow & { options: null | { expiry: string; pcr: number; bias: string; bias_text: string; max_pain: number; move_pct: number;
  call_walls: { strike: number; oi: number }[]; put_walls: { strike: number; oi: number }[] } };

/** Nifty 50, Sensex and Bank Nifty: live price, signal on every timeframe, futures OI, option writers, levels, plan. */
export function FocusCards() {
  const { data } = useQuery({ queryKey: ["focus"], queryFn: () => api.get<{ status: string; cards: Card[] }>("/api/focus"),
    refetchInterval: (q) => (q.state.data?.status === "loading" ? 3000 : 60_000) });
  if (!data || data.status === "loading") return <div className="card grid h-40 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      {data.cards.map((c) => <FocusCard key={c.symbol} c={c} />)}
    </div>
  );
}

const TFS: [keyof Card, string][] = [["M5", "5m"], ["M15", "15m"], ["M30", "30m"], ["H1", "1H"], ["D", "D"], ["W", "W"], ["M", "M"]];

function FocusCard({ c }: { c: Card }) {
  useLive([c.key]);
  const q = useQuote(c.key);
  const { setSymbol, openPad } = useUI();
  const openOptions = useScanUI((s) => s.openOptions);
  const [, go] = useRoute();
  const o = c.options;
  const sig = scoreSignal(c.score);
  return (
    <div className="card flex flex-col p-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-muted">{c.symbol}</div>
          <div className="flex items-baseline gap-2"><Price value={q?.ltp ?? c.ltp} className="text-2xl font-bold" />
            <span className={clsx("num text-sm font-semibold", tone(q?.chg_pct ?? c.chg))}>{pct(q?.chg_pct ?? c.chg)}</span></div>
        </div>
        <div className="text-right"><SignalBadge signal={sig} /><div className="num mt-1 text-[11px] text-muted">score {c.score > 0 ? "+" : ""}{Math.round(c.score)}</div></div>
      </div>

      <div className="mt-3 grid grid-cols-7 gap-1">
        {TFS.map(([k, lab]) => {
          const s = c[k] as number | null | undefined;
          const d = s == null ? 0 : s >= 15 ? 1 : s <= -15 ? -1 : 0;
          const strong = s != null && Math.abs(s) >= 45;
          return (
            <div key={lab} title={`${lab}: ${scoreSignal(s)}`} className={clsx("rounded-md py-1 text-center",
              d > 0 ? (strong ? "bg-up text-white" : "bg-up/15 text-up") : d < 0 ? (strong ? "bg-down text-white" : "bg-down/15 text-down") : "bg-raised text-muted")}>
              <div className="text-[10px] font-bold leading-none">{d > 0 ? "▲" : d < 0 ? "▼" : "•"}</div>
              <div className="mt-0.5 text-[9px] font-semibold leading-none opacity-80">{lab}</div>
            </div>
          );
        })}
      </div>

      <dl className="mt-3 space-y-1.5 text-[13px]">
        <Row k="Futures OI today"><Buildup label={c.buildup} oi={c.oi_chg} /></Row>
        {o && <>
          <Row k={`Options · ${new Date(o.expiry + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}`}>
            PCR <b className="num">{px(o.pcr)}</b> · writers <b className={o.bias === "Bullish" ? "text-up" : o.bias === "Bearish" ? "text-down" : "text-muted"}>{o.bias}</b>
          </Row>
          <Row k="OI resistance (calls)"><Walls items={o.call_walls} cls="text-down" /></Row>
          <Row k="OI support (puts)"><Walls items={o.put_walls} cls="text-up" /></Row>
          <Row k="Max pain · move"><span className="num">{o.max_pain?.toLocaleString("en-IN")} · ±{o.move_pct?.toFixed(1)}%</span></Row>
        </>}
        <Row k="Chart resistance"><Levels items={c.res_levels} cls="text-down" /></Row>
        <Row k="Chart support"><Levels items={c.sup_levels} cls="text-up" /></Row>
        <Row k={`Swing plan · ${c.direction > 0 ? "long" : "short"}`}><span className="num">{px(c.entry)} · SL <b className="text-down">{px(c.sl)}</b></span></Row>
        <Row k="Targets"><span className="num font-semibold text-up">{px(c.t1)} · {px(c.t2)}</span></Row>
      </dl>

      <div className="mt-auto grid grid-cols-2 gap-2 pt-4">
        <button className="btn-ghost border border-line py-1.5 text-xs" onClick={() => { setSymbol(c.symbol); go("markets"); }}><BarChart3 size={14} />Chart</button>
        <button className="btn-ghost border border-line py-1.5 text-xs" onClick={() => openOptions(c.symbol, "Index", "oichange")}><GitCompareArrows size={14} />OI change</button>
        <button className="btn-buy py-1.5" onClick={() => openPad({ symbol: c.symbol, side: "BUY" })}>Buy</button>
        <button className="btn-sell py-1.5" onClick={() => openPad({ symbol: c.symbol, side: "SELL" })}>Sell</button>
      </div>
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return <div className="flex items-baseline justify-between gap-3"><dt className="shrink-0 text-muted">{k}</dt><dd className="text-right">{children}</dd></div>;
}

function Walls({ items, cls }: { items: { strike: number; oi: number }[]; cls: string }) {
  if (!items?.length) return <span className="text-faint">—</span>;
  return <span className="num">{items.map((w, i) => <span key={w.strike}>{i > 0 && " · "}<b className={cls}>{w.strike.toLocaleString("en-IN")}</b> <span className="text-[11px] text-faint">{fmtOI(w.oi)}</span></span>)}</span>;
}

function Levels({ items, cls }: { items: { price: number; kind: string; touches: number }[]; cls: string }) {
  if (!items?.length) return <span className="text-faint">—</span>;
  return <span className="num">{items.map((l, i) => <span key={l.price}>{i > 0 && " · "}<b className={cls}>{Math.round(l.price).toLocaleString("en-IN")}</b> <span className="text-[11px] text-faint">{levelName(l.kind, l.touches)}</span></span>)}</span>;
}
