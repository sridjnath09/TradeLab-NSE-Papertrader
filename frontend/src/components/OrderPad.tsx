import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuote } from "../lib/live";
import { type PadReq, useIsMobile, useUI } from "../lib/ui";
import type { Chain, Order, PadData, Plan } from "../lib/types";
import { Price } from "./Price";
import { inr, pct, px, tone } from "../lib/format";
import { usePortfolio } from "../lib/portfolio";

type Kind = "EQ" | "FUT" | "OPT";
const KIND_NAME: Record<Kind, string> = { EQ: "Stock", FUT: "Futures", OPT: "Options" };
const PRODUCT: Record<string, string> = { MIS: "Intraday", CNC: "Delivery", NRML: "Carry" };

/** Broker-style order window: slides in from the right (bottom sheet on phones). Paper trades only. */
export function OrderPad() {
  const { pad, closePad } = useUI();
  const mobile = useIsMobile();
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === "Escape" && closePad();
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [closePad]);
  if (!pad) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[2px]" onClick={closePad}>
      <div onClick={(e) => e.stopPropagation()}
        className={clsx("flex flex-col bg-surface shadow-pop",
          mobile ? "absolute inset-x-0 bottom-0 max-h-[92vh] rounded-t-2xl animate-rise pb-safe" : "h-full w-[440px] border-l border-line animate-slideIn")}>
        <PadBody key={`${pad.symbol}-${pad.side}-${pad.contract ?? ""}`} symbol={pad.symbol} initialSide={pad.side} initialKind={pad.kind} contract={pad.contract} plan={pad.plan} product={pad.product} option={pad.option} onClose={closePad} />
      </div>
    </div>
  );
}

function PadBody({ symbol, initialSide, initialKind, contract, plan, product, option, onClose }: { symbol: string; initialSide: "BUY" | "SELL"; initialKind?: Kind;
  contract?: string; plan?: Plan | null; product?: string; option?: PadReq["option"]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const { data: padData, error } = useQuery({ queryKey: ["pad", symbol], queryFn: () => api.get<PadData>(`/api/orderpad?symbol=${encodeURIComponent(symbol)}`) });
  const pad = padData && plan ? { ...padData, plan } : padData;           // a pick's own plan beats the scanner's daily one
  const [side, setSide] = useState(initialSide);
  const [kind, setKind] = useState<Kind | null>(initialKind ?? null);
  useLive([pad?.key]);
  const q = useQuote(pad?.key) ?? pad?.quote;
  const buy = side === "BUY";
  const kinds = pad?.kinds || [];
  const k: Kind | null = kind && kinds.includes(kind) ? kind
    : kinds.includes("EQ") && buy ? "EQ" : kinds.includes("FUT") ? "FUT" : kinds[0] ?? null;
  const planOk = !!pad?.plan && pad.plan.dir === (buy ? 1 : -1);

  const place = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post<Order>("/api/orders", body),
    onSuccess: (o) => {
      qc.invalidateQueries({ queryKey: ["portfolio"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
      if (o.status === "FILLED") { toast(`${o.side === "BUY" ? "Bought" : "Sold"} ${o.symbol} × ${o.qty} @ ${px(o.fill_price)}`, "profit"); onClose(); }
      else if (o.status === "PENDING") { toast(`Limit order placed: ${o.symbol} @ ${px(o.limit_price)}`); onClose(); }
      else toast(`Rejected: ${o.note}`, "error");
    },
    onError: (e: Error) => toast(e.message, "error"),
  });

  return (
    <>
      {/* coloured header like a broker's order window */}
      <div className={clsx("px-5 pb-4 pt-4 text-white transition-colors", buy ? "bg-buy" : "bg-sell", "rounded-t-2xl lg:rounded-none")}>
        <div className="flex items-start justify-between">
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-wider opacity-80">{buy ? "Buy" : "Sell"} · paper</div>
            <div className="truncate text-lg font-bold">{symbol}</div>
            <div className="text-sm opacity-90"><Price value={q?.ltp} className="font-semibold" /> <span className="num">{pct(q?.chg_pct)}</span></div>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={() => setSide(buy ? "SELL" : "BUY")} title="Switch side"
              className="relative h-6 w-11 rounded-full bg-white/25 transition">
              <span className={clsx("absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all", buy ? "left-0.5" : "left-[22px]")} />
            </button>
            <button onClick={onClose} className="rounded-md p-1 hover:bg-white/15"><X size={18} /></button>
          </div>
        </div>
        {kinds.length > 1 && (
          <div className="mt-3 flex gap-1 rounded-lg bg-black/15 p-0.5 text-xs font-semibold">
            {kinds.map((x) => (
              <button key={x} onClick={() => setKind(x)}
                className={clsx("flex-1 rounded-md py-1.5 transition", k === x ? "bg-white text-slate-900 shadow-sm" : "text-white/85 hover:bg-white/10")}>{KIND_NAME[x]}</button>
            ))}
          </div>
        )}
      </div>

      <div className="scroll-thin flex-1 overflow-y-auto p-5">
        {error ? <div className="text-sm text-down">{(error as Error).message}</div>
          : !pad || !k ? <div className="grid h-40 place-items-center"><Loader2 className="animate-spin text-faint" /></div>
          : <>
              {!pad.can_trade && <Notice>{pad.closed_msg}</Notice>}
              {pad.plan && (
                <div className={clsx("mb-4 rounded-lg px-3 py-2 text-xs", planOk ? "bg-accent/10 text-accent" : "bg-raised text-muted")}>
                  {option && k === "OPT" ? "Expiry, strike, stop-loss and target pre-filled from this option idea."
                    : planOk ? `Stop-loss and target pre-filled from ${plan ? "this pick's" : "the scanner's daily"} plan.`
                    : "The scanner's daily plan points the other way, so stop/target use defaults."}
                </div>
              )}
              {k === "EQ" && <EquityForm pad={pad} side={side} planOk={planOk} submit={place.mutate} busy={place.isPending} ltp={q?.ltp} />}
              {k === "FUT" && <FuturesForm pad={pad} side={side} planOk={planOk} submit={place.mutate} busy={place.isPending} contract={contract} product={product} />}
              {k === "OPT" && <OptionsForm pad={pad} side={side} submit={place.mutate} busy={place.isPending} preset={option} product={product} />}
            </>}
      </div>
    </>
  );
}

type FormProps = { pad: PadData; side: "BUY" | "SELL"; submit: (b: Record<string, unknown>) => void; busy: boolean };

function EquityForm({ pad, side, planOk, submit, busy, ltp }: FormProps & { planOk: boolean; ltp?: number }) {
  const ref = pad.quote.ask || ltp || pad.quote.ltp || 0;
  const [qty, setQty] = useState(1);
  const [product, setProduct] = useState("CNC");
  const [otype, setOtype] = useState("MARKET");
  const [limit, setLimit] = useState(round2(ltp || ref));
  const [sl, setSl] = useState(planOk ? round2(pad.plan!.sl) : round2(ref * 0.95));
  const [tg, setTg] = useState(planOk ? round2(pad.plan!.targets[0]) : round2(ref * 1.1));
  if (side === "SELL") return (
    <Notice tone="info">Short selling shares isn't available in paper trading. Use <b>Futures → Sell</b> to go short, or exit a holding from Portfolio.</Notice>
  );
  const entry = otype === "MARKET" ? (ltp || ref) : limit;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Quantity (shares)"><NumInput value={qty} onChange={(v) => setQty(Math.max(1, Math.round(v)))} step={1} /></Field>
        <Field label="Product"><Seg value={product} options={["CNC", "MIS"]} onChange={setProduct} names={PRODUCT} /></Field>
      </div>
      <OrderTypeRow otype={otype} setOtype={setOtype} limit={limit} setLimit={setLimit} />
      <div className="grid grid-cols-2 gap-3">
        <Field label="Stop-loss price"><NumInput value={sl} onChange={setSl} step={0.05} /></Field>
        <Field label="Target price"><NumInput value={tg} onChange={setTg} step={0.05} /></Field>
      </div>
      <Summary rows={[
        ["Order value", inr(qty * entry)],
        ["Risk at stop-loss", sl ? inr(-(entry - sl) * qty) : "—", "text-down"],
        ["Reward at target", tg ? inr((tg - entry) * qty) : "—", "text-up"],
      ]} />
      <Submit side="BUY" busy={busy} disabled={!pad.can_trade} onClick={() => submit({ kind: "EQ", symbol: pad.symbol, side: "BUY", qty, product,
        order_type: otype, limit_price: otype === "LIMIT" ? limit : null, sl: sl || null, target: tg || null })}>
        Buy {qty} × {pad.symbol} · {PRODUCT[product]}
      </Submit>
    </div>
  );
}

function FuturesForm({ pad, side, planOk, submit, busy, contract, product: product0 }: FormProps & { planOk: boolean; contract?: string; product?: string }) {
  const [ci, setCi] = useState(() => Math.max(0, pad.futures.findIndex((c) => c.key === contract)));
  const con = pad.futures[ci];
  useLive([con?.key]);
  const fq = useQuote(con?.key);
  const ltp = fq?.ltp || 0;
  const d = side === "BUY" ? 1 : -1;
  const [lots, setLots] = useState(1);
  const [product, setProduct] = useState(product0 ?? "MIS");
  const [otype, setOtype] = useState("MARKET");
  const [limit, setLimit] = useState(0);
  const [slPts, setSlPts] = useState<number | null>(null);
  const [tgPts, setTgPts] = useState<number | null>(null);
  // the plan's levels are on the underlying's chart: keep the same DISTANCES for the future (prices differ by the basis)
  const slDef = planOk ? Math.abs(pad.plan!.entry - pad.plan!.sl) : ltp * 0.005;
  const tgDef = planOk ? Math.abs(pad.plan!.targets[0] - pad.plan!.entry) : ltp * 0.01;
  const sl = slPts ?? round1(slDef), tg = tgPts ?? round1(tgDef);
  useEffect(() => { if (ltp && !limit) setLimit(round2(ltp)); }, [ltp, limit]);
  const { data: m, isFetching } = useQuery({ queryKey: ["margin", con?.key, product, side],
    queryFn: () => api.get<{ margin_per_lot: number | null }>(`/api/margin?key=${encodeURIComponent(con.key)}&lot=${con.lot}&product=${product}&side=${side}`),
    enabled: !!con, staleTime: 60_000 });
  const { data: pf } = usePortfolio();
  if (!con) return <Notice>No live futures contract.</Notice>;
  const perPoint = con.lot * con.mult;
  const margin = m?.margin_per_lot ? m.margin_per_lot * lots : null;
  const avail = pf?.account.available;
  return (
    <div className="space-y-4">
      <Field label="Contract">
        <div className="grid grid-cols-3 gap-1.5">
          {pad.futures.map((c, i) => (
            <button key={c.key} onClick={() => { setCi(i); setLimit(0); }}
              className={clsx("rounded-lg border px-2 py-1.5 text-left text-xs transition", i === ci ? "border-accent bg-accent/10" : "border-line hover:border-faint")}>
              <div className="font-semibold">{c.label}</div><div className="text-[10px] text-muted">{fmtDate(c.expiry)}</div>
            </button>
          ))}
        </div>
      </Field>
      <div className="flex items-baseline justify-between rounded-lg bg-raised px-3 py-2 text-sm">
        <span className="truncate text-muted">{con.symbol}</span>
        <span><Price value={ltp} className="font-semibold" /> <span className={clsx("num text-xs", tone(fq?.chg_pct))}>{pct(fq?.chg_pct)}</span></span>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label={`Lots (1 lot = ${con.lot})`}><NumInput value={lots} onChange={(v) => setLots(Math.max(1, Math.round(v)))} step={1} /></Field>
        <Field label="Product"><Seg value={product} options={["MIS", "NRML"]} onChange={setProduct} names={PRODUCT} /></Field>
      </div>
      <OrderTypeRow otype={otype} setOtype={setOtype} limit={limit} setLimit={setLimit} />
      <div className="grid grid-cols-2 gap-3">
        <Field label="Stop-loss (points)"><NumInput value={sl} onChange={setSlPts} step={0.5} /></Field>
        <Field label="Target (points)"><NumInput value={tg} onChange={setTgPts} step={0.5} /></Field>
      </div>
      <Summary rows={[
        ["Margin required", isFetching && !margin ? "…" : margin ? inr(margin) : "Unavailable"],
        ["Available cash", inr(avail), avail != null && margin != null && avail < margin ? "text-down" : ""],
        ["Value per point", `₹${(perPoint * lots).toLocaleString("en-IN")}`],
        ["Risk at stop-loss", sl ? inr(-sl * perPoint * lots) : "Unlimited", "text-down"],
        ["Reward at target", tg ? inr(tg * perPoint * lots) : "—", "text-up"],
      ]} />
      <Submit side={side} busy={busy} disabled={!pad.can_trade || !ltp || !margin}
        onClick={() => submit({ kind: "FUT", symbol: pad.symbol, side, contract_key: con.key, lots, product, order_type: otype,
          limit_price: otype === "LIMIT" ? limit : null, sl_pts: sl || null, tg_pts: tg || null })}>
        {side === "BUY" ? "Buy" : "Sell"} {lots} lot · {d > 0 ? "long" : "short"} {con.symbol}
      </Submit>
    </div>
  );
}

function OptionsForm({ pad, side, submit, busy, preset, product: product0 }: FormProps & { preset?: PadReq["option"]; product?: string }) {
  const [exp, setExp] = useState(preset && pad.expiries.includes(preset.expiry) ? preset.expiry : pad.expiries[0]);
  const [opt, setOpt] = useState<"CE" | "PE">(side === "BUY" ? "CE" : "PE");
  useEffect(() => setOpt(side === "BUY" ? "CE" : "PE"), [side]);
  const { data: ch, isLoading } = useQuery({ queryKey: ["chain", pad.option_key, exp], enabled: !!exp, refetchInterval: 5000,
    queryFn: () => api.get<Chain>(`/api/chain?key=${encodeURIComponent(pad.option_key)}&expiry=${exp}`) });
  const [strike, setStrike] = useState<number | null>(preset?.strike ?? null);
  const [lots, setLots] = useState(1);
  const [product, setProduct] = useState(product0 ?? "MIS");
  const [slPct, setSlPct] = useState(preset?.slPct ?? 30);
  const [tgPct, setTgPct] = useState(preset?.tgPct ?? 60);
  const near = useMemo(() => (ch && ch.atm != null ? ch.rows.slice(Math.max(0, ch.atm - 6), ch.atm + 7) : []), [ch]);
  const atmStrike = ch && ch.atm != null ? ch.rows[ch.atm].strike : null;
  const k = strike ?? atmStrike;
  const leg = ch?.rows.find((r) => r.strike === k)?.[opt];
  useLive([leg?.key]);
  const lq = useQuote(leg?.key);
  const prem = lq?.ask || leg?.ask || lq?.ltp || leg?.ltp || 0;
  const cost = ch ? prem * lots * ch.lot * ch.mult : 0;
  if (!pad.expiries.length) return <Notice>No option expiries found.</Notice>;
  return (
    <div className="space-y-4">
      <div className="text-xs text-muted">Options are bought: a call (CE) for a bullish view, a put (PE) for a bearish one.</div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Expiry">
          <select className="input" value={exp} onChange={(e) => { setExp(e.target.value); setStrike(null); }}>
            {pad.expiries.map((e) => <option key={e} value={e}>{fmtDate(e)}</option>)}
          </select>
        </Field>
        <Field label="Option"><Seg value={opt} options={["CE", "PE"]} onChange={(v) => setOpt(v as "CE" | "PE")} names={{ CE: "Call CE", PE: "Put PE" }} /></Field>
      </div>
      <Field label={`Strike · spot ${px(ch?.spot)}`}>
        {isLoading ? <div className="h-32 animate-pulse rounded-lg bg-raised" /> : (
          <div className="scroll-thin max-h-56 overflow-y-auto rounded-lg border border-line">
            <div className="sticky top-0 grid grid-cols-[1fr_1fr_1fr] bg-raised px-3 py-1.5 text-[10px] font-semibold uppercase text-muted">
              <span>Strike</span><span className="text-right">LTP</span><span className="text-right">Δ · IV</span>
            </div>
            {near.map((r) => {
              const l = r[opt];
              const on = r.strike === k;
              return (
                <button key={r.strike} onClick={() => setStrike(r.strike)}
                  className={clsx("grid w-full grid-cols-[1fr_1fr_1fr] px-3 py-1.5 text-sm transition", on ? "bg-accent/15" : "hover:bg-raised")}>
                  <span className="num text-left font-semibold">{r.strike.toLocaleString("en-IN")}{r.strike === atmStrike && <span className="ml-1 text-[10px] text-accent">ATM</span>}</span>
                  <span className="num text-right">{px(l.ltp)}</span>
                  <span className="num text-right text-xs text-muted">{l.delta != null ? l.delta.toFixed(2) : "—"} · {l.iv != null ? l.iv.toFixed(0) : "—"}</span>
                </button>
              );
            })}
          </div>
        )}
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={`Lots (1 lot = ${ch?.lot ?? "…"})`}><NumInput value={lots} onChange={(v) => setLots(Math.max(1, Math.round(v)))} step={1} /></Field>
        <Field label="Product"><Seg value={product} options={["MIS", "NRML"]} onChange={setProduct} names={PRODUCT} /></Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Stop-loss %"><NumInput value={slPct} onChange={setSlPct} step={5} /></Field>
        <Field label="Target %"><NumInput value={tgPct} onChange={setTgPct} step={5} /></Field>
      </div>
      <Summary rows={[
        [`Premium (${lots} × ${ch?.lot ?? "…"})`, inr(cost)],
        ["Risk at stop-loss", slPct ? inr(-cost * slPct / 100) : "Full premium", "text-down"],
        ["Reward at target", tgPct ? inr(cost * tgPct / 100) : "—", "text-up"],
      ]} />
      <Submit side="BUY" busy={busy} disabled={!pad.can_trade || !leg?.key || !prem}
        onClick={() => submit({ kind: "OPT", symbol: pad.symbol, side: "BUY", expiry: exp, strike: k, opt, lots, product, sl_pct: slPct, tg_pct: tgPct })}>
        Buy {lots} lot {pad.root} {k?.toLocaleString("en-IN")} {opt}
      </Submit>
    </div>
  );
}

// ---------- small pieces ----------
const round2 = (x: number) => Math.round(x * 100) / 100;
const round1 = (x: number) => Math.round(x * 10) / 10;
const fmtDate = (s: string) => new Date(s + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" });

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block"><span className="label">{label}</span>{children}</label>;
}

function NumInput({ value, onChange, step }: { value: number; onChange: (v: number) => void; step: number }) {
  const [txt, setTxt] = useState(String(value));
  useEffect(() => { if (Number(txt) !== value) setTxt(String(value)); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return <input className="input" inputMode="decimal" type="number" step={step} value={txt}
    onChange={(e) => { setTxt(e.target.value); const n = Number(e.target.value); if (e.target.value !== "" && isFinite(n)) onChange(n); }} />;
}

function Seg({ value, options, onChange, names }: { value: string; options: string[]; onChange: (v: string) => void; names?: Record<string, string> }) {
  return (
    <div className="seg h-[38px] items-stretch">
      {options.map((o) => <button key={o} type="button" data-on={o === value} onClick={() => onChange(o)}>{names?.[o] ?? o}</button>)}
    </div>
  );
}

function OrderTypeRow({ otype, setOtype, limit, setLimit }: { otype: string; setOtype: (s: string) => void; limit: number; setLimit: (n: number) => void }) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Order type"><Seg value={otype} options={["MARKET", "LIMIT"]} onChange={setOtype} names={{ MARKET: "Market", LIMIT: "Limit" }} /></Field>
      <Field label="Limit price">
        <div className={otype === "MARKET" ? "pointer-events-none opacity-40" : ""}><NumInput value={limit} onChange={setLimit} step={0.05} /></div>
      </Field>
    </div>
  );
}

function Summary({ rows }: { rows: [string, string, string?][] }) {
  return (
    <div className="divide-y divide-line/70 rounded-lg border border-line text-sm">
      {rows.map(([k, v, c]) => (
        <div key={k} className="flex items-center justify-between px-3 py-2"><span className="text-muted">{k}</span><span className={clsx("num font-semibold", c)}>{v}</span></div>
      ))}
    </div>
  );
}

function Submit({ side, busy, disabled, onClick, children }: { side: "BUY" | "SELL"; busy: boolean; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button disabled={busy || disabled} onClick={onClick} className={clsx("w-full py-3 text-[15px]", side === "BUY" ? "btn-buy" : "btn-sell")}>
      {busy && <Loader2 size={16} className="animate-spin" />}{children}
    </button>
  );
}

function Notice({ children, tone: t = "warn" }: { children: React.ReactNode; tone?: "warn" | "info" }) {
  return (
    <div className={clsx("mb-4 flex gap-2 rounded-lg px-3 py-2.5 text-sm", t === "warn" ? "bg-warn/10 text-warn" : "bg-raised text-muted")}>
      <AlertTriangle size={16} className="mt-0.5 shrink-0" /><div>{children}</div>
    </div>
  );
}
