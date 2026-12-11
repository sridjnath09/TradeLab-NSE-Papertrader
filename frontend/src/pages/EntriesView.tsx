import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BarChart3, Check, ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { useScanUI } from "../lib/scan";
import { useRoute, useUI } from "../lib/ui";
import { pct, px } from "../lib/format";
import { Field } from "./Scanner";
import { JobLoading, JobStamp, type JobResp } from "./TriggersView";

type Checks = { close: number; ema20: number; ema50: number; st: number; macdh: number; rsi: number; adx: number; pdi: number; ndi: number };
type Entry = { symbol: string; name: string; sector: string; key: string; tf: string; side: "BUY" | "SELL"; state: "fresh" | "forming";
  age: number | null; at: string; signal_price: number; ltp: number; atr: number; trigger: string[]; reentry: boolean; vol_x: number | null;
  vol_ok: boolean; htf: number; htf_ok: boolean; rsi: number; adx: number; stretched: boolean; checks: Checks; sl_hit: boolean;
  entry: number; sl: number; risk_pct: number; t1: number; t2: number; rr2: number };
type Resp = { group: string; timeframes: string[]; status: "ready" | "loading"; busy: boolean; progress: [number, number]; error: string | null;
  universe: number; asof: number | null; rows: Entry[]; vol_x: number; max_age: number; rules: { key: string; buy: string; sell: string }[] };

const TF_LABEL: Record<string, string> = { "15m": "15 min", "30m": "30 min", "1h": "1 hour", "1D": "Daily", "1W": "Weekly" };
const HTF_NAME: Record<string, string> = { "15m": "daily", "30m": "daily", "1h": "daily", "1D": "weekly", "1W": "" };
const kept = { group: "intraday" as "intraday" | "swing", tf: { intraday: "15m", swing: "1D" } as Record<string, string>, side: "all",
  fresh: 3, vol: true, htf: false, hideHit: true };

/** Stocks that have just started meeting the whole indicator checklist on a timeframe (intraday or swing). */
export function EntriesView() {
  const seg = useScanUI((s) => s.seg), setSeg = useScanUI((s) => s.setSeg);
  const [group, setGroup] = useState(kept.group);
  const [tfs, setTfs] = useState(kept.tf);
  const [side, setSide] = useState(kept.side);
  const [fresh, setFresh] = useState(kept.fresh);
  const [vol, setVol] = useState(kept.vol);
  const [htf, setHtf] = useState(kept.htf);
  const [hideHit, setHideHit] = useState(kept.hideHit);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  Object.assign(kept, { group, tf: tfs, side, fresh, vol, htf, hideHit });
  const tf = tfs[group];
  const { data, refetch } = useQuery({ queryKey: ["entries", group], queryFn: () => api.get<Resp>(`/api/entries?group=${group}`),
    refetchInterval: (x) => (x.state.data?.status === "ready" && !x.state.data.busy ? 60_000 : 4000), staleTime: 20_000, gcTime: 30 * 60_000 });
  const quotes = useQuotes((s) => s.quotes);

  const all = useMemo(() => (data?.rows || []).map((r) => {
    const ltp = quotes[r.key]?.ltp ?? r.ltp, d = r.side === "BUY" ? 1 : -1;
    return { ...r, ltp, move_pct: 100 * (ltp / r.signal_price - 1), move_atr: (d * (ltp - r.signal_price)) / (r.atr || 1), sl_hit: d * (ltp - r.sl) <= 0 };
  }), [data, quotes]);
  const pass = (r: (typeof all)[number]) => (side === "all" || r.side === side.toUpperCase()) && (!vol || r.vol_ok) && (!htf || r.htf_ok)
    && (!hideHit || !r.sl_hit) && (!q || r.symbol.includes(q.toUpperCase()));
  const rows = all.filter((r) => r.tf === tf && r.state === "fresh" && (r.age ?? 99) < fresh && pass(r))
    .sort((a, b) => (a.age ?? 0) - (b.age ?? 0) || Number(b.htf_ok) - Number(a.htf_ok) || (b.vol_x ?? 0) - (a.vol_x ?? 0));
  const forming = all.filter((r) => r.tf === tf && r.state === "forming" && (side === "all" || r.side === side.toUpperCase()) && (!htf || r.htf_ok)
    && (!q || r.symbol.includes(q.toUpperCase())));
  const counts = Object.fromEntries((data?.timeframes || []).map((t) => [t, all.filter((r) => r.tf === t && r.state === "fresh" && (r.age ?? 99) < fresh && pass(r)).length]));
  useLive([...rows, ...forming].slice(0, 80).map((r) => r.key));
  const job: JobResp<unknown> | undefined = data && { result: null, asof: data.asof, error: data.error, busy: data.busy, progress: data.progress };

  if (seg !== "Stock") return (
    <div className="card px-4 py-8 text-center text-sm text-muted">Fresh entries scan stocks.{" "}
      <button className="font-semibold text-accent hover:underline" onClick={() => setSeg("Stock")}>Switch to Stocks</button></div>);
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">Stocks where <b>every</b> check below has just started holding on a completed bar, with volume on the entry bar.
        {group === "intraday" ? " Intraday covers F&O stocks and refreshes as each 15-minute bar closes." : " Swing covers stocks trading ≥ ₹10 cr a day and refreshes every 5 minutes in market hours."}
        {" "}This is analysis, not financial advice.</p>
      <div className="flex flex-wrap items-end gap-3">
        <div><span className="label">Style</span><div className="seg w-44">
          {(["intraday", "swing"] as const).map((g) => <button key={g} data-on={group === g} onClick={() => setGroup(g)}>{g === "intraday" ? "Intraday" : "Swing"}</button>)}
        </div></div>
        <div><span className="label">Timeframe</span><div className="flex gap-1">
          {(data?.timeframes || (group === "intraday" ? ["15m", "30m", "1h"] : ["1D", "1W"])).map((t) => (
            <button key={t} onClick={() => setTfs({ ...tfs, [group]: t })}
              className={clsx("chip border py-1 transition", t === tf ? "border-accent bg-accent/10 text-ink" : "border-line text-muted hover:text-ink")}>
              {TF_LABEL[t]} {data && <span className="text-faint">{counts[t] ?? 0}</span>}</button>))}
        </div></div>
        <div><span className="label">Side</span><div className="seg w-40">
          {["all", "buy", "sell"].map((s) => <button key={s} data-on={side === s} onClick={() => setSide(s)}>{s === "all" ? "All" : s === "buy" ? "Buy" : "Sell"}</button>)}
        </div></div>
        <Field label="Entered within"><select className="input w-32" value={fresh} onChange={(e) => setFresh(Number(e.target.value))}>
          {[[1, "Last bar"], [2, "2 bars"], [3, "3 bars"], [6, "6 bars"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="Search"><input className="input w-32" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol" /></Field>
        {job && <JobStamp job={job} onRefresh={() => api.get(`/api/entries?group=${group}&force=true`).then(() => refetch())} />}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        <Tick on={vol} set={setVol} label={`Volume ≥ ${data?.vol_x ?? 1.2}× average on the entry bar`} />
        {HTF_NAME[tf] && <Tick on={htf} set={setHtf} label={`With the ${HTF_NAME[tf]} trend`} />}
        <Tick on={hideHit} set={setHideHit} label="Hide ones that already hit the stop" />
      </div>

      {!data || data.status === "loading" ? <JobLoading job={job} what={group === "intraday" ? "Checking every F&O stock on 15m / 30m / 1h" : "Checking every liquid stock on daily and weekly bars"} /> : <>
        <Table rows={rows} tf={tf} open={open} setOpen={setOpen} rules={data.rules}
          empty={`No stock entered on the ${TF_LABEL[tf].toLowerCase()} chart in the last ${fresh === 1 ? "bar" : `${fresh} bars`} with these filters.`} />
        {forming.length > 0 && <details className="card overflow-hidden">
          <summary className="cursor-pointer px-4 py-2.5 text-sm font-semibold">Forming now <span className="font-normal text-muted">· {forming.length} meeting every check on the bar still open; it can change before the bar closes</span></summary>
          <Table rows={forming} tf={tf} open={open} setOpen={setOpen} rules={data.rules} empty="" plain />
        </details>}
        <p className="text-[10px] leading-relaxed text-faint">
          Checks ({data.universe} stocks scanned): {data.rules.map((r) => `${r.buy} / ${r.sell}`).join(" · ")}; volume on the entry bar ≥ {data.vol_x}× the previous 20 bars.
          "Re-entry" means the checklist held until recently, broke for a few bars and is back (trend resuming). The stop and targets come from nearby support and resistance
          (1.5R / 2.5R where none). The universe is today's stock list, so names that were delisted or dropped are not in it, and these rules describe the chart; they do not predict it.
          This is analysis, not financial advice. Paper trading only.
        </p>
      </>}
    </div>
  );
}

function Tick({ on, set, label }: { on: boolean; set: (b: boolean) => void; label: string }) {
  return <label className="flex cursor-pointer items-center gap-1.5"><input type="checkbox" className="accent-accent" checked={on} onChange={(e) => set(e.target.checked)} />{label}</label>;
}

type Row = Entry & { move_pct: number; move_atr: number };

function Table({ rows, tf, open, setOpen, rules, empty, plain }: { rows: Row[]; tf: string; open: string | null; setOpen: (k: string | null) => void;
  rules: Resp["rules"]; empty: string; plain?: boolean }) {
  const { setSymbol, openPad } = useUI();
  const [, go] = useRoute();
  if (!rows.length) return empty ? <div className="card px-4 py-8 text-center text-sm text-muted">{empty}</div> : null;
  const heads = ["Symbol", "Signal", "Entered", "What completed", "LTP", "Since entry", "Volume", HTF_NAME[tf] ? `${HTF_NAME[tf]} trend` : "", "Entry", "Stop", "T1", "T2", ""];
  return (
    <div className={clsx(!plain && "card", "overflow-hidden")}>
      <div className="scroll-thin overflow-x-auto">
        <table className="w-full min-w-[1080px] text-[13px]">
          <thead className="bg-raised text-[10px] uppercase tracking-wide text-muted">
            <tr>{heads.map((h, i) => <th key={i} className={clsx("px-2.5 py-2 font-semibold", i <= 3 ? "text-left" : i === 7 ? "text-center" : "text-right", i === 0 && "pl-4")}>{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {rows.map((r) => {
              const k = `${r.symbol}|${r.tf}|${r.side}|${r.state}`, up = r.side === "BUY", isOpen = open === k;
              return (
                <Fragment key={k}>
                  <tr className="cursor-pointer hover:bg-raised/60" onClick={() => setOpen(isOpen ? null : k)}>
                    <td className="py-2 pl-4 pr-2.5"><div className="flex items-center gap-1.5 font-semibold">
                      {isOpen ? <ChevronDown size={13} className="text-faint" /> : <ChevronRight size={13} className="text-faint" />}{r.symbol}</div>
                      <div className="truncate pl-5 text-[10.5px] text-faint">{r.sector}</div></td>
                    <td className="px-2.5"><span className={clsx("chip whitespace-nowrap", up ? "bg-up/15 text-up" : "bg-down/15 text-down")}>{up ? "▲ Buy" : "▼ Sell"}</span>
                      {r.reentry && <div className="mt-0.5 text-[10.5px] text-muted">re-entry</div>}</td>
                    <td className="px-2.5 whitespace-nowrap"><div>{r.at}</div><div className="text-[10.5px] text-faint">
                      {r.state === "forming" ? "bar still open" : r.age === 0 ? "last closed bar" : `${r.age} bar${r.age === 1 ? "" : "s"} ago`}</div></td>
                    <td className="max-w-[210px] px-2.5 text-[12px] text-muted">{r.trigger.join(", ")}</td>
                    <td className="num px-2.5 text-right">{px(r.ltp)}</td>
                    <td className="num px-2.5 text-right"><span className={clsx(r.move_atr > 0 ? "text-up" : r.move_atr < 0 ? "text-down" : "text-muted")}>{pct(r.move_pct)}</span>
                      <div className={clsx("text-[10.5px]", r.sl_hit ? "font-semibold text-down" : Math.abs(r.move_atr) > 1.5 || r.stretched ? "text-warn" : "text-faint")}>
                        {r.sl_hit ? "stop hit" : `${r.move_atr >= 0 ? "+" : "−"}${Math.abs(r.move_atr).toFixed(1)} ATR${r.move_atr > 1.5 ? " · extended" : r.stretched ? " · RSI stretched" : ""}`}</div></td>
                    <td className={clsx("num px-2.5 text-right", r.vol_ok ? "text-ink" : "text-faint")}>{r.vol_x == null ? "—" : `${r.vol_x.toFixed(1)}×`}</td>
                    <td className="px-2.5 text-center">{HTF_NAME[tf] ? <span className={clsx("text-[12px] font-semibold", r.htf > 0 ? "text-up" : r.htf < 0 ? "text-down" : "text-faint")}
                      title={r.htf_ok ? "Agrees with this signal" : r.htf ? "Against this signal" : "No clear trend"}>{r.htf > 0 ? "▲ up" : r.htf < 0 ? "▼ down" : "• mixed"}</span> : null}</td>
                    <td className="num px-2.5 text-right">{px(r.entry)}</td>
                    <td className="num px-2.5 text-right text-down">{px(r.sl)}<div className="text-[10.5px] text-faint">{r.risk_pct.toFixed(1)}%</div></td>
                    <td className="num px-2.5 text-right text-up">{px(r.t1)}</td>
                    <td className="num px-2.5 text-right text-up">{px(r.t2)}<div className="text-[10.5px] text-faint">{r.rr2.toFixed(1)}R</div></td>
                    <td className="px-2.5 text-right" onClick={(e) => e.stopPropagation()}><span className="inline-flex gap-1">
                      <button title="Chart" className="btn-ghost p-1.5" onClick={() => { setSymbol(r.symbol); go("markets"); }}><BarChart3 size={15} /></button>
                      <button title={`Paper ${up ? "buy" : "sell"} with this plan`} className="btn-ghost p-1.5"
                        onClick={() => openPad({ symbol: r.symbol, side: r.side, plan: { dir: up ? 1 : -1, how: up ? "Buy at market" : "Sell at market", entry: r.entry, sl: r.sl,
                          risk_pct: r.risk_pct, targets: [r.t1, r.t2], rr: [], } })}><Plus size={15} /></button></span></td>
                  </tr>
                  {isOpen && <tr className="bg-raised/40"><td colSpan={heads.length} className="px-4 py-3"><Checklist r={r} rules={rules} /></td></tr>}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Checklist({ r, rules }: { r: Row; rules: Resp["rules"] }) {
  const c = r.checks, up = r.side === "BUY";
  const val: Record<string, string> = {
    trend: `close ${px(c.close)} · 20 EMA ${px(c.ema20)} · 50 EMA ${px(c.ema50)}`, st: `Supertrend at ${px(c.st)}`,
    macd: `histogram ${c.macdh >= 0 ? "+" : ""}${c.macdh.toFixed(2)}`, rsi: `RSI ${c.rsi.toFixed(0)}`,
    adx: `ADX ${c.adx.toFixed(0)} · +DI ${c.pdi.toFixed(0)} · −DI ${c.ndi.toFixed(0)}`,
  };
  const items = [...rules.map((x) => ({ k: x.key, label: up ? x.buy : x.sell, ok: true, v: val[x.key] })),
    { k: "vol", label: "Volume on the entry bar", ok: r.vol_ok, v: r.vol_x == null ? "—" : `${r.vol_x.toFixed(1)}× the 20-bar average` }];
  return (
    <div className="grid gap-x-6 gap-y-1.5 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
      {items.map((x) => (
        <div key={x.k} className="flex items-start gap-1.5">
          {x.ok ? <Check size={14} className="mt-px shrink-0 text-up" /> : <X size={14} className="mt-px shrink-0 text-down" />}
          <span><b className="font-semibold">{x.label}</b> <span className="text-muted">{x.v}</span>
            {r.trigger.includes(x.label) && <span className="ml-1 text-[10.5px] text-accent">completed at entry</span>}</span>
        </div>
      ))}
      <div className="text-muted sm:col-span-2 lg:col-span-3">Values are as of the last {r.state === "forming" ? "(still open)" : "closed"} bar. Signal price {px(r.signal_price)}; risk to stop {r.risk_pct.toFixed(1)}%.</div>
    </div>
  );
}
