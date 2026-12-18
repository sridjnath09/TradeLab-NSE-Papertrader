import { Fragment, useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Layers, Loader2, Minus, Pencil, Plus, X } from "lucide-react";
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
  const [adj, setAdj] = useState<{ id: number; mode: "add" | "exit" } | null>(null);
  const [edit, setEdit] = useState<number | null>(null);
  const open = (id: number, mode: "add" | "exit") => setAdj(adj?.id === id && adj.mode === mode ? null : { id, mode });
  const buttons = (p: Position, wide?: boolean) => (
    <span className={clsx("inline-flex gap-1", wide && "flex-1 gap-2")}>
      <button className={clsx("btn-ghost border px-2.5 py-1 text-xs", wide && "flex-1 py-1.5", adj?.id === p.id && adj.mode === "add" ? "border-buy text-buy" : "border-line")}
        onClick={() => open(p.id, "add")}>Add</button>
      <button className={clsx("btn-ghost border px-2.5 py-1 text-xs", wide && "flex-1 py-1.5", adj?.id === p.id && adj.mode === "exit" ? "border-sell text-sell" : "border-line")}
        onClick={() => open(p.id, "exit")}>Exit</button>
    </span>
  );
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
            <Fragment key={p.id}>
            <tr className="hover:bg-raised/60">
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
              <td className="px-4 text-right">{buttons(p)}</td>
            </tr>
            {adj?.id === p.id && <tr><td colSpan={9} className="bg-raised/40 px-4 py-3"><Adjust p={p} mode={adj.mode} done={() => setAdj(null)} /></td></tr>}
            </Fragment>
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
              {buttons(p, true)}
            </div>
            {adj?.id === p.id && <div className="mt-3 rounded-lg bg-raised/60 p-3"><Adjust p={p} mode={adj.mode} done={() => setAdj(null)} /></div>}
          </div>
        ))}
        <div className="flex justify-between bg-raised/60 px-4 py-3 text-sm"><span className="text-muted">Total open P&L</span><span className={clsx("num font-bold", tone(total))}>{inrSigned(total)}</span></div>
      </div>
    </div>
  );
}

/** Add lots (averages into the position) or exit part of it (the rest stays open). Lots for F&O, shares for stocks. */
function Adjust({ p, mode, done }: { p: Position; mode: "add" | "exit"; done: () => void }) {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const lotty = p.lot_size > 1;
  const unit = lotty ? "lot" : "share";
  const have = lotty ? p.lots : p.qty;
  const [n, setN] = useState(mode === "exit" ? have : 1);
  useEffect(() => setN(mode === "exit" ? have : 1), [mode, have]);
  const max = mode === "exit" ? have : 999;
  const qty = n * (lotty ? p.lot_size : 1);
  const value = qty * p.ltp * p.mult;
  const partPnl = p.direction * (p.ltp - p.avg) * qty * p.mult;
  const go = useMutation({
    mutationFn: () => mode === "add"
      ? api.post<{ price: number }>(`/api/positions/${p.id}/add`, { lots: n })
      : api.post<{ price: number }>(`/api/positions/${p.id}/reduce`, { qty }),
    onSuccess: () => {                         // the server's live event already announces the fill
      qc.invalidateQueries({ queryKey: ["portfolio"] }); qc.invalidateQueries({ queryKey: ["history"] }); done();
    },
    onError: (e: Error) => toast(e.message, "error"),
  });
  const set = (v: number) => setN(Math.max(1, Math.min(max, Math.round(v) || 1)));
  const chips: [string, number][] = mode === "exit"
    ? ([[`1 ${unit}`, 1], ["Half", Math.max(1, Math.floor(have / 2))], ["All", have]] as [string, number][]).filter(([, v], i, a) => a.findIndex(([, w]) => w === v) === i)
    : [];
  const verb = mode === "add" ? (p.direction > 0 ? "Buy" : "Sell") : (p.direction > 0 ? "Sell" : "Buy back");
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <span className="font-semibold">{mode === "add" ? `Add to ${p.symbol}` : `Exit ${p.symbol}`}</span>
      <div className="flex items-center gap-1">
        <button className="btn-ghost border border-line p-1.5" aria-label="less" onClick={() => set(n - 1)} disabled={n <= 1}><Minus size={14} /></button>
        <input className="input num w-20 py-1.5 text-center" type="number" min={1} max={max} value={n} onChange={(e) => set(Number(e.target.value))} />
        <button className="btn-ghost border border-line p-1.5" aria-label="more" onClick={() => set(n + 1)} disabled={n >= max}><Plus size={14} /></button>
        <span className="text-xs text-muted">{unit}{n > 1 ? "s" : ""}{lotty && ` · ${qty} qty`}</span>
      </div>
      {chips.length > 0 && <div className="flex gap-1">{chips.map(([lab, v]) => (
        <button key={lab} className={clsx("rounded-md border px-2 py-1 text-xs font-semibold", n === v ? "border-accent text-accent" : "border-line text-muted hover:text-ink")} onClick={() => set(v)}>{lab}</button>))}</div>}
      <span className="num text-xs text-muted">{mode === "exit"
        ? <>P&L on this part ≈ <b className={tone(partPnl)}>{inrSigned(partPnl)}</b> · {n >= have ? "closes the position" : `${have - n} ${unit}${have - n > 1 ? "s stay" : " stays"} open`}</>
        : <>{p.kind === "FUT" || p.direction < 0 ? `value ${inrShort(value)} · margin checked by Upstox at order` : `cost ≈ ${inrShort(value)}`} · new size {have + n} {unit}{have + n > 1 ? "s" : ""} (averaged)</>}</span>
      <div className="ml-auto flex gap-2">
        <button className="btn-ghost px-2.5 py-1 text-xs" onClick={done}>Cancel</button>
        <button className={clsx("px-3 py-1 text-xs", (mode === "add") === (p.direction > 0) ? "btn-buy" : "btn-sell")} disabled={go.isPending} onClick={() => go.mutate()}>
          {go.isPending ? <Loader2 size={13} className="animate-spin" /> : `${verb} ${n} ${unit}${n > 1 ? "s" : ""} at market`}</button>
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
