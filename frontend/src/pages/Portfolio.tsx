import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Layers, Loader2, Pencil, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { usePortfolio } from "../lib/portfolio";
import { useUI } from "../lib/ui";
import type { Account, Order, Position } from "../lib/types";
import { Price } from "../components/Price";
import { useMyStrategies } from "../components/MyStrategies";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";
import { ReviewView } from "./ReviewView";

let keptView: "positions" | "review" = "positions";

export function Portfolio() {
  const { data, isLoading } = usePortfolio();
  const toast = useUI((s) => s.toast);
  const [view, setViewRaw] = useState<"positions" | "review">(() => (new URLSearchParams(location.search).get("upstox") ? "review" : keptView));
  const setView = (v: "positions" | "review") => { keptView = v; setViewRaw(v); };
  useEffect(() => {                                    // back from the Upstox login (?upstox=ok or an error message)
    const u = new URLSearchParams(location.search).get("upstox");
    if (!u) return;
    keptView = "review";
    toast(u === "ok" ? "Fetched your Upstox portfolio (read-only)" : u, u === "ok" ? "profit" : "error");
    history.replaceState(null, "", "/" + location.hash);
  }, [toast]);
  const tabs = (
    <div className="seg w-64">
      <button data-on={view === "positions"} onClick={() => setView("positions")}>Positions</button>
      <button data-on={view === "review"} onClick={() => setView("review")}>Review</button>
    </div>
  );
  if (view === "review") return <div className="mx-auto max-w-7xl space-y-4 p-4 lg:p-6">{tabs}<ReviewView /></div>;
  if (isLoading || !data) return <div className="grid h-64 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  return (
    <div className="mx-auto max-w-7xl space-y-5 p-4 lg:p-6">
      {tabs}
      <AccountCards a={data.account} />
      <StrategiesBanner />
      <section>
        <SectionTitle title="Open positions" count={data.positions.length} />
        {data.positions.length === 0
          ? <Empty text="No open positions. Pick something from your watchlist and tap Buy or Sell." />
          : <Positions rows={data.positions} />}
      </section>
      {data.pending.length > 0 && (
        <section>
          <SectionTitle title="Pending limit orders" count={data.pending.length} />
          <Pending rows={data.pending} />
        </section>
      )}
    </div>
  );
}

function AccountCards({ a }: { a: Account }) {
  const cards: [string, string, string?, string?][] = [
    ["Equity", inrShort(a.equity), a.total_return_pct != null ? `${pct(a.total_return_pct)} since start` : undefined, tone(a.total_return_pct)],
    ["Available cash", inrShort(a.available), a.blocked ? `${inrShort(a.blocked)} blocked by limits` : undefined],
    ["Margin used", inrShort(a.margin_used)],
    ["Open P&L", inrSigned(a.open_pnl), "after charges", tone(a.open_pnl)],
    ["Booked today", inrSigned(a.booked_today), `${inrSigned(a.realised)} all time`, tone(a.booked_today)],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
      {cards.map(([k, v, sub, cls], i) => (
        <div key={k} className={clsx("card p-4", i === 0 && "col-span-2 md:col-span-1 bg-gradient-to-br from-accent/15 to-transparent")}>
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{k}</div>
          <div className={clsx("num mt-1 text-xl font-bold", i > 2 && cls)}>{v}</div>
          {sub && <div className={clsx("num mt-0.5 text-[11px]", i === 0 ? cls : "text-faint")}>{sub}</div>}
        </div>
      ))}
    </div>
  );
}

function Positions({ rows }: { rows: Position[] }) {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [edit, setEdit] = useState<number | null>(null);
  const exit = useMutation({
    mutationFn: (id: number) => api.post<{ price: number }>(`/api/positions/${id}/exit`),
    onSuccess: (r) => { toast(`Exited @ ${px(r.price)}`, "info"); qc.invalidateQueries({ queryKey: ["portfolio"] }); qc.invalidateQueries({ queryKey: ["history"] }); setConfirm(null); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  const total = rows.reduce((s, p) => s + p.pnl, 0);
  return (
    <div className="card overflow-hidden">
      {/* desktop table */}
      <table className="hidden w-full text-sm lg:table">
        <thead className="bg-raised text-[11px] uppercase tracking-wide text-muted">
          <tr>{["Instrument", "Side", "Qty", "Avg", "LTP", "Stop / Target", "Margin", "P&L", ""].map((h, i) =>
            <th key={h + i} className={clsx("px-4 py-2.5 font-semibold", i > 1 ? "text-right" : "text-left")}>{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-line/70">
          {rows.map((p) => (
            <tr key={p.id} className="hover:bg-raised/60">
              <td className="px-4 py-3">
                <div className="font-semibold">{p.symbol}</div>
                <div className="text-[11px] text-muted">{p.kind === "EQ" ? "Stock" : p.kind === "FUT" ? "Futures" : "Option"} · {p.product === "MIS" ? "Intraday" : p.product === "CNC" ? "Delivery" : "Carry"}{p.buys > 1 ? ` · averaged ×${p.buys}` : ""}</div>
              </td>
              <td className="px-4"><SideChip p={p} /></td>
              <td className="num px-4 text-right">{p.qty}{p.kind !== "EQ" && <div className="text-[11px] text-faint">{p.lots} lot</div>}</td>
              <td className="num px-4 text-right">{px(p.avg)}</td>
              <td className="px-4 text-right"><Price value={p.ltp} /></td>
              <td className="px-4 text-right">{edit === p.id ? <EditSLT p={p} done={() => setEdit(null)} /> :
                <button className="num group inline-flex items-center gap-1.5 text-xs" onClick={() => setEdit(p.id)}>
                  <span className="text-down">{px(p.sl)}</span><span className="text-faint">/</span><span className="text-up">{px(p.target)}</span>
                  {p.trail_armed && <span className="chip bg-accent/15 text-accent">trail</span>}
                  <Pencil size={12} className="text-faint opacity-0 group-hover:opacity-100" />
                </button>}
              </td>
              <td className="num px-4 text-right text-muted">{inrShort(p.margin)}</td>
              <td className={clsx("num px-4 text-right font-semibold", tone(p.pnl))}>{inrSigned(p.pnl)}<div className="text-[11px] font-normal">{pct(p.pnl_pct)}</div></td>
              <td className="px-4 text-right">
                {confirm === p.id
                  ? <span className="inline-flex gap-1"><button className="btn-sell px-2.5 py-1 text-xs" onClick={() => exit.mutate(p.id)}>{exit.isPending ? <Loader2 size={13} className="animate-spin" /> : "Confirm"}</button><button className="btn-ghost px-2 py-1 text-xs" onClick={() => setConfirm(null)}>No</button></span>
                  : <button className="btn-ghost border border-line px-3 py-1 text-xs" onClick={() => setConfirm(p.id)}>Exit</button>}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr className="bg-raised/60"><td colSpan={7} className="px-4 py-2.5 text-right text-xs font-semibold text-muted">Total open P&L</td>
          <td className={clsx("num px-4 text-right font-bold", tone(total))}>{inrSigned(total)}</td><td /></tr></tfoot>
      </table>

      {/* phone cards */}
      <div className="divide-y divide-line/70 lg:hidden">
        {rows.map((p) => (
          <div key={p.id} className="p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2"><SideChip p={p} /><span className="truncate font-semibold">{p.symbol}</span></div>
                <div className="num mt-1 text-xs text-muted">{p.qty} @ {px(p.avg)} · LTP <Price value={p.ltp} /></div>
                <div className="num mt-0.5 text-xs"><span className="text-down">SL {px(p.sl)}</span> · <span className="text-up">T {px(p.target)}</span></div>
              </div>
              <div className={clsx("num text-right font-semibold", tone(p.pnl))}>{inrSigned(p.pnl)}<div className="text-[11px] font-normal">{pct(p.pnl_pct)}</div></div>
            </div>
            {edit === p.id && <div className="mt-2"><EditSLT p={p} done={() => setEdit(null)} /></div>}
            <div className="mt-3 flex gap-2">
              <button className="btn-ghost flex-1 border border-line py-1.5 text-xs" onClick={() => setEdit(edit === p.id ? null : p.id)}>Modify</button>
              {confirm === p.id
                ? <button className="btn-sell flex-1 py-1.5 text-xs" onClick={() => exit.mutate(p.id)}>Confirm exit</button>
                : <button className="btn-ghost flex-1 border border-line py-1.5 text-xs" onClick={() => setConfirm(p.id)}>Exit</button>}
            </div>
          </div>
        ))}
        <div className="flex justify-between bg-raised/60 px-4 py-3 text-sm"><span className="text-muted">Total open P&L</span><span className={clsx("num font-bold", tone(total))}>{inrSigned(total)}</span></div>
      </div>
    </div>
  );
}

function SideChip({ p }: { p: Position }) {
  return <span className={clsx("chip", p.direction > 0 ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{p.direction > 0 ? "LONG" : "SHORT"}</span>;
}

function EditSLT({ p, done }: { p: Position; done: () => void }) {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const [sl, setSl] = useState(p.sl ?? 0);
  const [tg, setTg] = useState(p.target ?? 0);
  const save = useMutation({
    mutationFn: () => api.patch(`/api/positions/${p.id}`, { sl: sl || null, target: tg || null, trail_pct: p.trail_pct }),
    onSuccess: () => { toast(`Updated ${p.symbol}`); qc.invalidateQueries({ queryKey: ["portfolio"] }); done(); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  return (
    <span className="inline-flex items-center gap-1">
      <input className="input w-24 px-2 py-1 text-xs" type="number" value={sl} onChange={(e) => setSl(Number(e.target.value))} title="Stop-loss" />
      <input className="input w-24 px-2 py-1 text-xs" type="number" value={tg} onChange={(e) => setTg(Number(e.target.value))} title="Target" />
      <button className="btn-ghost p-1 text-up" onClick={() => save.mutate()}><Check size={15} /></button>
      <button className="btn-ghost p-1" onClick={done}><X size={15} /></button>
    </span>
  );
}

function Pending({ rows }: { rows: Order[] }) {
  const qc = useQueryClient();
  const cancel = useMutation({ mutationFn: (id: number) => api.del(`/api/orders/${id}`), onSuccess: () => qc.invalidateQueries({ queryKey: ["portfolio"] }) });
  return (
    <div className="card divide-y divide-line/70">
      {rows.map((o) => (
        <div key={o.id} className="flex items-center gap-3 px-4 py-3 text-sm">
          <span className={clsx("chip", o.side === "BUY" ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{o.side}</span>
          <span className="min-w-0 flex-1 truncate font-semibold">{o.symbol}</span>
          <span className="num text-muted">{o.qty} @ {px(o.limit_price)}</span>
          <button className="btn-ghost border border-line px-2.5 py-1 text-xs" onClick={() => cancel.mutate(o.id)}>Cancel</button>
        </div>
      ))}
    </div>
  );
}

export function SectionTitle({ title, count }: { title: string; count?: number }) {
  return <h2 className="mb-2.5 flex items-center gap-2 text-sm font-semibold">{title}{count != null && <span className="chip bg-raised text-muted">{count}</span>}</h2>;
}

export function Empty({ text }: { text: string }) {
  return <div className="card px-4 py-10 text-center text-sm text-muted">{text}</div>;
}


/** Positions that belong to option strategies are managed (and adjusted) as a group on the Strategies page. */
function StrategiesBanner() {
  const { data } = useMyStrategies();
  const open = data?.open || [];
  if (!open.length) return null;
  const needs = open.filter((x) => x.health?.level !== "ok" && !x.health?.good).length;
  const goMine = () => { try { localStorage.setItem("stratMode", "mine"); } catch { /* private mode */ } location.hash = "/strategy"; };
  return (
    <button onClick={goMine} className={clsx("card flex w-full items-center gap-3 px-4 py-3 text-left text-sm transition hover:bg-raised", needs && "border-down/40")}>
      <Layers size={18} className="text-accent" />
      <span className="flex-1"><b>{open.length} option strateg{open.length > 1 ? "ies" : "y"} open</b>
        <span className="text-muted"> · {needs ? <span className="font-semibold text-down">{needs} need attention</span> : "all on track"}. Manage and adjust them as a group.</span></span>
      <ChevronRight size={16} className="text-muted" />
    </button>
  );
}
