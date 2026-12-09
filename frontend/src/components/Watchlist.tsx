import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Plus, Search, Trash2, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { useUI } from "../lib/ui";
import type { Instrument } from "../lib/types";
import { Price } from "./Price";
import { SignalArrow } from "./SignalBadge";
import { pct, tone } from "../lib/format";

type Signals = Record<string, { D: number | null; H1: number | null; M15: number | null }>;
const SEG_TAG: Record<string, string> = { Index: "IDX", Stock: "EQ", Commodity: "MCX" };

export function Watchlist({ onOpen }: { onOpen?: () => void }) {
  const qc = useQueryClient();
  const { data: list = [] } = useQuery({ queryKey: ["watchlist"], queryFn: () => api.get<Instrument[]>("/api/watchlist") });
  const { data: sig = {} } = useQuery({ queryKey: ["wl-signals", list.map((x) => x.symbol).join()], enabled: list.length > 0,
    queryFn: () => api.get<Signals>("/api/watchlist/signals"), refetchInterval: 120_000, staleTime: 60_000 });
  const save = useMutation({
    mutationFn: (symbols: string[]) => api.put<Instrument[]>("/api/watchlist", symbols),
    onSuccess: (d) => { qc.setQueryData(["watchlist"], d); qc.invalidateQueries({ queryKey: ["wl-signals"] }); },
  });
  useLive(list.map((x) => x.key));
  const quotes = useQuotes((s) => s.quotes);
  const { symbol, setSymbol, openPad } = useUI();
  const [q, setQ] = useState("");
  const [seg, setSeg] = useState<"All" | "Index" | "Stock" | "Commodity">("All");
  const shown = list.filter((x) => seg === "All" || x.segment === seg);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <SearchBox value={q} onChange={setQ} have={new Set(list.map((x) => x.symbol))}
        onAdd={(s) => { save.mutate([...list.map((x) => x.symbol), s]); setQ(""); }}
        onPick={(s) => { setSymbol(s); setQ(""); onOpen?.(); }} />
      <div className="seg mx-3 mb-2">
        {(["All", "Index", "Stock", "Commodity"] as const).map((s) => (
          <button key={s} data-on={seg === s} onClick={() => setSeg(s)}>{s === "Commodity" ? "MCX" : s}</button>
        ))}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {shown.map((x) => {
          const qt = quotes[x.key];
          const s = sig[x.symbol];
          const on = x.symbol === symbol;
          return (
            <div key={x.symbol} className={clsx("group relative border-b border-line/60 transition", on ? "bg-accent/[.07]" : "hover:bg-raised")}>
              {on && <span className="absolute inset-y-0 left-0 w-0.5 bg-accent" />}
              <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left" onClick={() => { setSymbol(x.symbol); onOpen?.(); }}>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-semibold">{x.symbol}</span>
                    <span className="text-[9px] font-bold text-faint">{SEG_TAG[x.segment]}</span>
                  </div>
                  <div className="truncate text-[11px] text-muted">{x.name}</div>
                </div>
                <div className="flex shrink-0 items-center">
                  <SignalArrow score={s?.D} label="D" />
                  <SignalArrow score={s?.H1} label="1H" />
                  <SignalArrow score={s?.M15} label="15m" />
                </div>
                <div className="w-[84px] shrink-0 text-right">
                  <Price value={qt?.ltp} className={clsx("text-[13px] font-semibold", tone(qt?.chg_pct))} />
                  <div className={clsx("num text-[11px]", tone(qt?.chg_pct))}>{pct(qt?.chg_pct)}</div>
                </div>
              </button>
              {/* hover actions, Kite style */}
              <div className="pointer-events-none absolute inset-y-0 right-24 hidden items-center gap-1 pr-1 group-hover:pointer-events-auto group-hover:flex lg:group-hover:flex">
                <button className="rounded-md bg-buy px-2.5 py-1 text-xs font-bold text-white shadow" onClick={() => openPad({ symbol: x.symbol, side: "BUY" })}>B</button>
                <button className="rounded-md bg-sell px-2.5 py-1 text-xs font-bold text-white shadow" onClick={() => openPad({ symbol: x.symbol, side: "SELL" })}>S</button>
                <button title="Chart" className="rounded-md border border-line bg-surface p-1 text-muted shadow hover:text-ink" onClick={() => { setSymbol(x.symbol); onOpen?.(); }}><BarChart3 size={15} /></button>
                <button title="Remove" className="rounded-md border border-line bg-surface p-1 text-muted shadow hover:text-down"
                  onClick={() => save.mutate(list.filter((y) => y.symbol !== x.symbol).map((y) => y.symbol))}><Trash2 size={15} /></button>
              </div>
            </div>
          );
        })}
        {!shown.length && <div className="p-6 text-center text-sm text-muted">Nothing here yet. Search above to add.</div>}
      </div>
      <div className="border-t border-line px-3 py-2 text-[10px] text-faint">
        ▲ Buy · ▼ Sell · ▲▲/▼▼ strong — Daily, Hourly, 15 min signals
      </div>
    </div>
  );
}

function SearchBox({ value, onChange, have, onAdd, onPick }: {
  value: string; onChange: (s: string) => void; have: Set<string>; onAdd: (s: string) => void; onPick: (s: string) => void;
}) {
  const { data: all = [] } = useQuery({ queryKey: ["instruments"], queryFn: () => api.get<Instrument[]>("/api/instruments"), staleTime: 3600_000 });
  const ref = useRef<HTMLInputElement>(null);
  const hits = useMemo(() => {
    const t = value.trim().toUpperCase();
    if (!t) return [];
    const starts = all.filter((x) => x.symbol.startsWith(t));
    const rest = all.filter((x) => !x.symbol.startsWith(t) && (x.symbol.includes(t) || (x.name || "").toUpperCase().includes(t)));
    return [...starts, ...rest].slice(0, 12);
  }, [value, all]);
  return (
    <div className="relative p-3">
      <Search size={15} className="pointer-events-none absolute left-6 top-1/2 -translate-y-1/2 text-faint" />
      <input ref={ref} className="input pl-9" placeholder="Search stocks, indices, MCX…" value={value} onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") onChange(""); if (e.key === "Enter" && hits[0]) onPick(hits[0].symbol); }} />
      {value && <button className="absolute right-6 top-1/2 -translate-y-1/2 text-faint hover:text-ink" onClick={() => onChange("")}><X size={15} /></button>}
      {hits.length > 0 && (
        <div className="absolute inset-x-3 top-full z-30 -mt-1 overflow-hidden rounded-xl border border-line bg-surface shadow-pop animate-rise">
          {hits.map((x) => (
            <div key={x.symbol} className="flex items-center gap-2 px-3 py-2 hover:bg-raised">
              <button className="min-w-0 flex-1 text-left" onClick={() => onPick(x.symbol)}>
                <span className="text-[13px] font-semibold">{x.symbol}</span>
                <span className="ml-2 text-[11px] text-muted">{x.name}</span>
                <span className="ml-2 text-[9px] font-bold text-faint">{SEG_TAG[x.segment]}</span>
              </button>
              {have.has(x.symbol)
                ? <span className="text-[11px] text-faint">Added</span>
                : <button className="btn-ghost px-2 py-1 text-xs" onClick={() => onAdd(x.symbol)}><Plus size={14} />Add</button>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
