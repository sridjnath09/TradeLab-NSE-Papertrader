import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Lightbulb, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { fmtOI, useScanUI } from "../lib/scan";
import { useUI } from "../lib/ui";
import { pct, px, tone } from "../lib/format";
import { StrikeBars } from "../components/StrikeBars";
import { OILadder } from "../components/OILadder";
import { Buildup } from "../components/IdeasTable";
import { Field, SectionHead } from "./Scanner";

type Leg = { ltp: number | null; oi: number | null; chg_oi: number | null; iv: number | null; delta: number | null; theta: number | null;
  gamma: number | null; vega: number | null; buildup: string; key: string | null };
type Opt = { symbol: string; expiries: string[]; expiry: string; error?: string; spot: number; atm: number; pcr: number; pcr_vol: number;
  pcr_chg: number | null; pcr_note: string;
  max_pain: number; call_walls: { strike: number; oi: number }[]; put_walls: { strike: number; oi: number }[]; band_pct: number;
  call_far: { strike: number; oi: number } | null; put_far: { strike: number; oi: number } | null; call_add_wall: number | null;
  put_add_wall: number | null; oi_bias: string; atm_iv: number; straddle: number; move_pct: number;
  rows: { strike: number; CE: Leg; PE: Leg }[]; direction: number | null;
  futures: { window: string; label: string; price_chg: number | null; oi_chg: number | null }[];
  idea: null | { side: string; strike: number; premium: number; delta: number; theta: number; iv: number; lot: number; cost: number;
    theta_lot: number; breakeven: number; expiry: string } };

export const fmtExp = (s: string) => new Date(s + "T00:00").toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short" });

/** Shared header: underlying + expiry pickers for the option views. */
export function useUnderlying() {
  const { seg, optSymbol } = useScanUI();
  const { data: syms = [] } = useQuery({ queryKey: ["optsyms", seg], queryFn: () => api.get<string[]>(`/api/options/symbols?seg=${seg}`), staleTime: 3600_000 });
  const [sym, setSym] = useState<string | null>(optSymbol);
  useEffect(() => { if (optSymbol) setSym(optSymbol); }, [optSymbol]);
  const symbol = sym && syms.includes(sym) ? sym : syms[0];
  return { syms, symbol, setSym };
}

export function OptionsView() {
  const { syms, symbol, setSym } = useUnderlying();
  const [exp, setExp] = useState<string | undefined>();
  const [width, setWidth] = useState(10);
  const [view, setView] = useState<"ladder" | "bars">(() => { try { return (localStorage.getItem("oiView") as "ladder" | "bars") || "ladder"; } catch { return "ladder"; } });
  const pickView = (v: "ladder" | "bars") => { setView(v); try { localStorage.setItem("oiView", v); } catch { /* private mode */ } };
  const openPad = useUI((s) => s.openPad);
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ["options", symbol, exp, width], enabled: !!symbol, placeholderData: keepPreviousData, refetchInterval: 30_000,
    queryFn: () => api.get<Opt>(`/api/options?symbol=${encodeURIComponent(symbol!)}&width=${width}${exp ? `&expiry=${exp}` : ""}`),
  });
  const bias = data?.oi_bias?.split(":")[0];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Underlying"><select className="input w-48" value={symbol || ""} onChange={(e) => { setSym(e.target.value); setExp(undefined); }}>{syms.map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Expiry"><select className="input w-40" value={data?.expiry || ""} onChange={(e) => setExp(e.target.value)}>{(data?.expiries || []).map((e) => <option key={e} value={e}>{fmtExp(e)}</option>)}</select></Field>
        <Field label="Strikes ± ATM"><select className="input w-24" value={width} onChange={(e) => setWidth(Number(e.target.value))}>{[6, 8, 10, 15, 20].map((x) => <option key={x}>{x}</option>)}</select></Field>
        {isFetching && <Loader2 size={16} className="mb-3 animate-spin text-faint" />}
      </div>
      {isLoading || !data ? <div className="card grid h-48 place-items-center"><Loader2 className="animate-spin text-faint" /></div>
        : data.error ? <div className="card px-4 py-8 text-center text-sm text-muted">{data.error}</div> : <>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Kpi k="PCR (OI)" v={px(data.pcr)} sub={`change-in-OI ${px(data.pcr_chg)} · volume ${px(data.pcr_vol)}`} />
          <Kpi k="Max pain" v={data.max_pain?.toLocaleString("en-IN")} sub={`spot ${px(data.spot)}`} />
          <Kpi k="Resistance (call OI)" v={data.call_walls[0]?.strike.toLocaleString("en-IN") ?? "—"} cls="text-down" sub={data.call_walls.slice(1).map((w) => w.strike.toLocaleString("en-IN")).join(" · ")} />
          <Kpi k="Support (put OI)" v={data.put_walls[0]?.strike.toLocaleString("en-IN") ?? "—"} cls="text-up" sub={data.put_walls.slice(1).map((w) => w.strike.toLocaleString("en-IN")).join(" · ")} />
          <Kpi k="ATM IV" v={data.atm_iv != null ? `${data.atm_iv.toFixed(1)}%` : "—"} />
          <Kpi k="Expected move" v={`±${data.move_pct?.toFixed(1)}%`} sub={`straddle ${px(data.straddle)}`} />
        </div>
        <div className={clsx("rounded-lg px-3 py-2 text-sm font-medium", bias === "Bullish" ? "bg-up/10 text-up" : bias === "Bearish" ? "bg-down/10 text-down" : "bg-raised text-muted")}>
          OI view · {data.oi_bias}{data.pcr_note && <span className="font-normal text-muted"> · PCR {px(data.pcr)}: {data.pcr_note}</span>}
        </div>
        <p className="text-[11px] text-muted">
          Walls come from strikes within ±{data.band_pct?.toFixed(1)}% (twice the expected move); strikes further out collect OI because they're cheap, not because they're defended.
          Most OI added today: calls {data.call_add_wall?.toLocaleString("en-IN") ?? "—"} · puts {data.put_add_wall?.toLocaleString("en-IN") ?? "—"}.
          {(data.call_far || data.put_far) && ` Biggest far-away OI: ${[data.call_far && `calls ${data.call_far.strike.toLocaleString("en-IN")} (${fmtOI(data.call_far.oi)})`, data.put_far && `puts ${data.put_far.strike.toLocaleString("en-IN")} (${fmtOI(data.put_far.oi)})`].filter(Boolean).join(" · ")}.`}
        </p>

        <div className="grid gap-3 xl:grid-cols-2">
          <div className="card p-4">
            <div className="flex items-center justify-between"><SectionHead title="Open interest by strike" />
              <div className="seg">{(["ladder", "bars"] as const).map((v) => <button key={v} data-on={view === v} onClick={() => pickView(v)}>{v === "ladder" ? "Ladder" : "Bars"}</button>)}</div></div>
            <div className="mt-2">{view === "ladder"
              ? <OILadder rows={data.rows.map((r) => ({ strike: r.strike, ce: r.CE.oi, ceChg: r.CE.chg_oi, pe: r.PE.oi, peChg: r.PE.chg_oi }))} spot={data.spot}
                  resistance={data.call_walls[0]?.strike} support={data.put_walls[0]?.strike} />
              : <StrikeBars rows={data.rows.map((r) => ({ strike: r.strike, call: r.CE.oi, put: r.PE.oi }))} spot={data.spot} atm={data.atm} callLabel="Call OI" putLabel="Put OI" />}</div></div>
          <div className="card p-4"><SectionHead title="Change in OI today" />
            <div className="mt-2"><StrikeBars rows={data.rows.map((r) => ({ strike: r.strike, call: r.CE.chg_oi, put: r.PE.chg_oi }))} spot={data.spot} atm={data.atm} callLabel="Call OI change" putLabel="Put OI change" /></div></div>
        </div>

        <div className="grid gap-3 2xl:grid-cols-[1fr_340px]">
          <ChainTable d={data} />
          <div className="grid content-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            {data.futures.length > 0 && (
              <div className="card p-4">
                <SectionHead title="Futures OI build-up" />
                <div className="mt-2 divide-y divide-line/60 text-[13px]">
                  {data.futures.map((f) => (
                    <div key={f.window} className="flex items-center justify-between py-2">
                      <span className="w-16 text-muted">{f.window}</span><Buildup label={f.label} />
                      <span className="num text-right text-[11px] text-muted">price <span className={tone(f.price_chg)}>{pct(f.price_chg)}</span> · OI <span className={tone(f.oi_chg)}>{pct(f.oi_chg)}</span></span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {data.idea && (
              <div className="card p-4">
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted"><Lightbulb size={13} />Option idea for the {data.direction! > 0 ? "bullish" : "bearish"} daily plan</div>
                <div className="mb-2 text-base font-bold">Buy {data.idea.strike.toLocaleString("en-IN")} {data.idea.side} <span className="text-sm font-normal text-muted">· {fmtExp(data.idea.expiry)}</span></div>
                {[["Premium", px(data.idea.premium)], ["Delta · IV", `${px(data.idea.delta)} · ${data.idea.iv?.toFixed(1)}%`],
                  ["Theta (decay per day)", `${px(data.idea.theta)} · ₹${Math.abs(data.idea.theta_lot).toLocaleString("en-IN")} per lot`],
                  [`Cost per lot (${data.idea.lot})`, `₹${Math.round(data.idea.cost).toLocaleString("en-IN")}`], ["Breakeven at expiry", px(data.idea.breakeven)]].map(([k, v]) => (
                  <div key={k} className="flex justify-between py-0.5 text-[13px]"><span className="text-muted">{k}</span><span className="num font-semibold">{v}</span></div>
                ))}
                <button className={clsx("mt-3 w-full", data.direction! > 0 ? "btn-buy" : "btn-sell")} onClick={() => openPad({ symbol: data.symbol, side: data.direction! > 0 ? "BUY" : "SELL" })}>
                  Open order window
                </button>
                <p className="mt-2 text-[10.5px] text-faint">Slightly in-the-money (|Δ| ≈ 0.55): cheaper than futures, less decay than out-of-the-money. This is analysis, not financial advice.</p>
              </div>
            )}
          </div>
        </div>
      </>}
    </div>
  );
}

function Kpi({ k, v, sub, cls }: { k: string; v: string; sub?: string; cls?: string }) {
  return <div className="card p-3.5"><div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{k}</div>
    <div className={clsx("num mt-1 text-lg font-bold", cls)}>{v}</div>{sub && <div className="num truncate text-[11px] text-faint">{sub}</div>}</div>;
}

function ChainTable({ d }: { d: Opt }) {
  const n = (x: number | null, f = 2) => (x == null ? "—" : x.toFixed(f));
  const side = (l: Leg, mirror: boolean, itm: boolean) => {
    const bg = itm ? "bg-warn/[.05]" : "";
    const cells = [
      <td key="b" className={clsx("px-2 text-[11px]", bg)}><Buildup label={l.buildup} /></td>,
      <td key="oi" className={clsx("num px-2 text-right", bg)}>{fmtOI(l.oi)}</td>,
      <td key="c" className={clsx("num px-2 text-right", tone(l.chg_oi), bg)}>{fmtOI(l.chg_oi)}</td>,
      <td key="iv" className={clsx("num px-2 text-right text-muted", bg)}>{n(l.iv, 1)}</td>,
      <td key="d" className={clsx("num px-2 text-right text-muted", bg)}>{n(l.delta)}</td>,
      <td key="t" className={clsx("num px-2 text-right text-muted", bg)}>{n(l.theta)}</td>,
      <td key="l" className={clsx("num px-2 text-right font-semibold", bg)}>{px(l.ltp)}</td>,
    ];
    return mirror ? cells.reverse() : cells;
  };
  const head = ["Build-up", "OI", "ΔOI", "IV", "Δ", "Θ", "LTP"];
  return (
    <div className="card overflow-hidden">
      <div className="scroll-thin overflow-x-auto">
        <table className="w-full min-w-[980px] text-[12.5px]">
          <thead className="text-[10px] uppercase tracking-wide text-muted">
            <tr className="bg-raised"><th colSpan={7} className="py-1.5 text-center text-down">Calls</th><th className="bg-surface" /><th colSpan={7} className="py-1.5 text-center text-up">Puts</th></tr>
            <tr className="border-b border-line">{head.map((h) => <th key={"c" + h} className="px-2 py-1.5 text-right font-semibold first:text-left">{h}</th>)}
              <th className="px-3 py-1.5 text-center font-semibold">Strike</th>
              {[...head].reverse().map((h) => <th key={"p" + h} className="px-2 py-1.5 text-right font-semibold last:text-left">{h}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-line/50">
            {d.rows.map((r) => {
              const itmC = r.strike < d.spot, itmP = r.strike > d.spot, atm = r.strike === d.atm;
              return (
                <tr key={r.strike} className={clsx(atm && "bg-accent/10")}>
                  {side(r.CE, false, itmC)}
                  <td className={clsx("num px-3 py-1.5 text-center font-bold", atm && "text-accent")}>{r.strike.toLocaleString("en-IN")}</td>
                  {side(r.PE, true, itmP)}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="border-t border-line px-4 py-2 text-[10.5px] text-faint">Shaded = in the money · Θ = premium lost per day · Δ = premium change per ₹1 move · build-up compares today's premium and OI with yesterday's.</div>
    </div>
  );
}
