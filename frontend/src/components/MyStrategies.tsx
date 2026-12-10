import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronDown, Loader2, LogOut, ShieldAlert, SlidersHorizontal, Wrench } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useUI } from "../lib/ui";
import { inr, inrSigned, px } from "../lib/format";
import type { Opt, Side } from "../lib/strategy";

type Leg = { pid: number; side: Side; opt: Opt; strike: number; expiry: string; lots: number; entry: number; ltp: number; pnl: number };
type Nums = { max_profit: number | null; max_loss: number | null; breakevens: number[]; pop: number | null };
type Action = { type: "exit"; pid: number } | { type: "open"; side: Side; opt: Opt; strike: number; expiry: string; lots: number; price?: number };
type Sugg = { title: string; why: string; level: "ok" | "watch" | "act"; actions: Action[]; after: Nums & { cash: number; legs_after: number; error?: string } };
export type MyStrat = { id: number; name: string; symbol: string; root: string; segment: string; product: string; created_at: string; adjustments: number;
  entry_net: number | null; spot: number; sigma: number; iv: number; expiry: string; days: number; booked: number; pnl: number; legs: Leg[]; now: Nums;
  health: { level: "ok" | "watch" | "act"; good?: boolean; notes: string[] }; suggestions: Sugg[]; error?: string };
type Closed = { id: number; name: string; symbol: string; created_at: string; closed_at: string; adjustments: number; entry_net: number | null; pnl: number };

const HEALTH = {
  ok: { label: "On track", cls: "bg-up/15 text-up", Icon: CheckCircle2 },
  watch: { label: "Watch", cls: "bg-warn/15 text-warn", Icon: AlertTriangle },
  act: { label: "Action needed", cls: "bg-down/15 text-down", Icon: ShieldAlert },
  profit: { label: "Take profit", cls: "bg-up/15 text-up", Icon: CheckCircle2 },
};
// only the queries an order changes (not the scanner and the rest)
const refresh = (qc: ReturnType<typeof useQueryClient>) =>
  ["my-strategies", "portfolio", "orders", "history", "strat-chain"].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
const n0 = (x: number | null | undefined) => (x == null ? "—" : x.toLocaleString("en-IN", { maximumFractionDigits: 0 }));
const shortExp = (s: string) => new Date(s + "T00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" });

export function useMyStrategies() {
  return useQuery({ queryKey: ["my-strategies"], queryFn: () => api.get<{ open: MyStrat[]; closed: Closed[] }>("/api/strategies"), refetchInterval: 15_000 });
}

/** Open strategies with live P&L, a health check and one-click adjustments. */
export function MyStrategies({ onEdit, onNew }: { onEdit: (s: MyStrat) => void; onNew: () => void }) {
  const { data, isLoading } = useMyStrategies();
  if (isLoading || !data) return <div className="card grid h-48 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted">Every basket placed from the builder or trade ideas is tracked here as one strategy. The health check runs every 15 seconds and suggests standard adjustments, each showing the whole trade's numbers
        <b> before and after</b> (booked P&L included). Applying one places paper orders only. This is analysis, not financial advice.</p>
      {data.open.length ? data.open.map((s) => <Card key={s.id} s={s} onEdit={() => onEdit(s)} />)
        : <div className="card px-4 py-10 text-center text-sm text-muted">No open strategies. <button className="font-semibold text-accent hover:underline" onClick={onNew}>Find a trade idea →</button></div>}
      {data.closed.length > 0 && (
        <div className="card overflow-hidden">
          <div className="border-b border-line px-3 py-2 text-sm font-semibold">Closed strategies</div>
          <div className="scroll-thin overflow-x-auto"><table className="w-full min-w-[560px] text-[13px]">
            <thead className="text-[10px] uppercase tracking-wide text-muted"><tr>{["Strategy", "Opened", "Closed", "Adjustments", "Entry", "P&L"].map((h, i) =>
              <th key={h} className={clsx("px-3 py-1.5 font-semibold", i < 3 ? "text-left" : "text-right")}>{h}</th>)}</tr></thead>
            <tbody className="divide-y divide-line/60">{data.closed.map((c) => (
              <tr key={c.id}><td className="px-3 py-1.5 font-semibold">{c.name} <span className="font-normal text-muted">{c.symbol}</span></td>
                <td className="px-3 text-muted">{c.created_at.slice(0, 16).replace("T", " ")}</td><td className="px-3 text-muted">{(c.closed_at || "").slice(0, 16).replace("T", " ")}</td>
                <td className="num px-3 text-right">{c.adjustments}</td>
                <td className="num px-3 text-right text-muted">{c.entry_net == null ? "—" : `${c.entry_net >= 0 ? "credit" : "debit"} ${inr(Math.abs(c.entry_net))}`}</td>
                <td className={clsx("num px-3 text-right font-semibold", c.pnl >= 0 ? "text-up" : "text-down")}>{inrSigned(c.pnl)}</td></tr>
            ))}</tbody></table></div>
        </div>
      )}
    </div>
  );
}

function Card({ s, onEdit }: { s: MyStrat; onEdit: () => void }) {
  const toast = useUI((x) => x.toast);
  const qc = useQueryClient();
  const [open, setOpen] = useState(s.health.level !== "ok");
  const [confirmExit, setConfirmExit] = useState(false);
  const exit = useMutation({
    mutationFn: () => api.post<{ pnl: number }>(`/api/strategies/${s.id}/exit`),
    onSuccess: (r) => { toast(`Closed ${s.name}: ${inrSigned(r.pnl)}`, r.pnl >= 0 ? "profit" : "loss"); refresh(qc); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  if (s.error) return <div className="card p-4 text-sm"><b>{s.name}</b> <span className="text-muted">{s.symbol}</span><div className="mt-1 text-down">{s.error}</div></div>;
  const H = HEALTH[s.health.good ? "profit" : s.health.level];
  return (
    <div className={clsx("card overflow-hidden border-l-4", s.health.good ? "border-l-up" : s.health.level === "act" ? "border-l-down" : s.health.level === "watch" ? "border-l-warn" : "border-l-up")}>
      <div className="flex flex-wrap items-start gap-3 p-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{s.name}</h3><span className="text-sm text-muted">{s.root} · {shortExp(s.expiry)} · {s.days}d left</span>
            <span className={clsx("chip", H.cls)}><H.Icon size={12} />{H.label}</span>
            {s.adjustments > 0 && <span className="chip bg-raised text-muted">adjusted {s.adjustments}×</span>}</div>
          <ul className="mt-1 space-y-0.5 text-[12.5px] text-muted">{s.health.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>
        <div className="text-right"><div className="text-[10px] uppercase tracking-wide text-muted">P&L after charges</div>
          <div className={clsx("num text-xl font-bold", s.pnl >= 0 ? "text-up" : "text-down")}>{inrSigned(s.pnl)}</div>
          {s.booked !== 0 && <div className="num text-[11px] text-faint">booked {inrSigned(s.booked)}</div>}</div>
      </div>

      <div className="grid gap-4 border-t border-line px-4 py-3 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <table className="w-full text-[13px]">
          <thead className="text-[10px] uppercase tracking-wide text-muted"><tr>{["Leg", "Lots", "Entry", "LTP", "P&L"].map((h, i) => <th key={h} className={clsx("py-1 font-semibold", i ? "text-right" : "text-left")}>{h}</th>)}</tr></thead>
          <tbody className="divide-y divide-line/50">{s.legs.map((g) => (
            <tr key={g.pid}><td className="num py-1"><span className={clsx("mr-1.5 font-bold", g.side === "BUY" ? "text-buy" : "text-sell")}>{g.side === "BUY" ? "B" : "S"}</span>{n0(g.strike)} {g.opt}</td>
              <td className="num text-right">{g.lots}</td><td className="num text-right text-muted">{px(g.entry)}</td><td className="num text-right">{px(g.ltp)}</td>
              <td className={clsx("num text-right font-semibold", g.pnl >= 0 ? "text-up" : "text-down")}>{inrSigned(g.pnl)}</td></tr>
          ))}</tbody>
        </table>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 self-start text-[12.5px] sm:grid-cols-3">
          <Kv k={s.segment === "Commodity" ? "Futures" : "Spot"} v={px(s.spot)} sub={`1σ ±${n0(s.sigma)}`} />
          <Kv k="Breakeven" v={s.now.breakevens.map(n0).join(" · ") || "—"} />
          <Kv k="Chance of profit" v={s.now.pop == null ? "—" : `${Math.round(s.now.pop * 100)}%`} />
          <Kv k="Max profit" v={s.now.max_profit == null ? "Open-ended" : inrSigned(s.now.max_profit)} c="text-up" />
          <Kv k="Max loss" v={s.now.max_loss == null ? "Unlimited" : inrSigned(s.now.max_loss)} c="text-down" />
          <Kv k="Entry" v={s.entry_net == null ? "—" : `${s.entry_net >= 0 ? "credit" : "debit"} ${inr(Math.abs(s.entry_net))}`} />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-line bg-raised/40 px-4 py-2">
        <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setOpen(!open)}><Wrench size={14} />Adjustments ({s.suggestions.length})<ChevronDown size={14} className={clsx("transition", open && "rotate-180")} /></button>
        <button className="btn-ghost px-2 py-1 text-xs" onClick={onEdit}><SlidersHorizontal size={14} />See payoff in builder</button>
        <div className="ml-auto flex items-center gap-2">
          {confirmExit ? <>
            <span className="text-xs text-muted">Close all {s.legs.length} legs at market?</span>
            <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setConfirmExit(false)}>Cancel</button>
            <button className="btn-sell px-3 py-1 text-xs" disabled={exit.isPending} onClick={() => exit.mutate()}>{exit.isPending && <Loader2 size={13} className="animate-spin" />}Confirm exit</button>
          </> : <button className="btn-ghost border border-line px-2 py-1 text-xs" onClick={() => setConfirmExit(true)}><LogOut size={14} />Exit strategy</button>}
        </div>
      </div>
      {open && <div className="space-y-2 border-t border-line p-4">
        {s.suggestions.length ? s.suggestions.map((x) => <Suggestion key={x.title} x={x} s={s} />)
          : <p className="text-sm text-muted">No adjustment needed right now. Suggestions appear here when price nears a short strike, a profit target or a stop.</p>}
      </div>}
    </div>
  );
}

function Suggestion({ x, s }: { x: Sugg; s: MyStrat }) {
  const toast = useUI((t) => t.toast);
  const qc = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const m = useMutation({
    mutationFn: () => api.post<{ message: string }>(`/api/strategies/${s.id}/adjust`, { actions: x.actions }),
    onSuccess: (r) => { toast(r.message); setConfirm(false); refresh(qc); },
    onError: (e: Error) => toast(e.message, "error"),
  });
  const legName = (pid: number) => { const g = s.legs.find((l) => l.pid === pid); return g ? `${g.side === "BUY" ? "long" : "short"} ${n0(g.strike)} ${g.opt}` : `#${pid}`; };
  const a = x.after;
  const row = (k: string, b: string, af: string) => <tr><td className="py-0.5 pr-3 text-muted">{k}</td><td className="num py-0.5 pr-3 text-right">{b}</td><td className="num py-0.5 text-right font-semibold">{af}</td></tr>;
  const mp = (v: number | null) => (v == null ? "Open-ended" : inrSigned(v)), ml = (v: number | null) => (v == null ? "Unlimited" : inrSigned(v));
  return (
    <div className={clsx("rounded-lg border p-3", x.level === "act" ? "border-down/40 bg-down/5" : "border-line")}>
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-semibold">{x.level === "act" && <ShieldAlert size={15} className="text-down" />}{x.title}</div>
          <p className="mt-0.5 text-[12.5px] text-muted">{x.why}</p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5 text-[11.5px]">{x.actions.map((ac, i) => (
            <li key={i} className="chip bg-raised font-medium text-ink">{ac.type === "exit" ? `Close ${legName(ac.pid)}` :
              `${ac.side === "BUY" ? "Buy" : "Sell"} ${ac.lots} × ${n0(ac.strike)} ${ac.opt}${ac.price ? ` @ ${px(ac.price)}` : ""}`}</li>))}</ul>
        </div>
        {a.error ? <div className="text-xs text-down">{a.error}</div> : (
          <table className="text-[12px]">
            <thead className="text-[10px] uppercase tracking-wide text-muted"><tr><th /><th className="pr-3 text-right font-semibold">Now</th><th className="text-right font-semibold">After</th></tr></thead>
            <tbody>
              {row("Max profit", mp(s.now.max_profit), mp(a.max_profit))}
              {row("Max loss", ml(s.now.max_loss), ml(a.max_loss))}
              {row("Chance of profit", s.now.pop == null ? "—" : `${Math.round(s.now.pop * 100)}%`, a.pop == null ? "—" : `${Math.round(a.pop * 100)}%`)}
              {row("Breakeven", s.now.breakevens.map(n0).join(" · ") || "—", a.breakevens.map(n0).join(" · ") || (a.legs_after ? "—" : "closed"))}
              <tr><td className="pt-1 pr-3 text-muted">Cash now</td><td /><td className={clsx("num pt-1 text-right font-semibold", a.cash >= 0 ? "text-up" : "text-down")}>{a.cash >= 0 ? "receive " : "pay "}{inr(Math.abs(a.cash))}</td></tr>
            </tbody>
          </table>
        )}
      </div>
      <div className="mt-2 flex justify-end gap-2">
        {confirm ? <>
          <button className="btn-ghost px-2 py-1 text-xs" onClick={() => setConfirm(false)}>Cancel</button>
          <button className="btn-buy px-3 py-1 text-xs" disabled={m.isPending} onClick={() => m.mutate()}>{m.isPending && <Loader2 size={13} className="animate-spin" />}Confirm: place {x.actions.length} paper order{x.actions.length > 1 ? "s" : ""}</button>
        </> : <button className="btn-ghost border border-line px-3 py-1 text-xs" disabled={!!a.error} onClick={() => setConfirm(true)}>Apply this adjustment</button>}
      </div>
    </div>
  );
}

function Kv({ k, v, sub, c }: { k: string; v: string; sub?: string; c?: string }) {
  return <div><div className="text-[10px] uppercase tracking-wide text-muted">{k}</div><div className={clsx("num truncate font-semibold", c)} title={v}>{v}</div>{sub && <div className="num text-[10.5px] text-faint">{sub}</div>}</div>;
}
