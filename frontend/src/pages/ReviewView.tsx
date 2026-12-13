import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Info, Loader2, LogIn, RefreshCw, ShieldCheck, Trash2, XCircle } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useLive, useQuotes } from "../lib/live";
import { useUI } from "../lib/ui";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";

type Action = { level: "high" | "medium" | "info"; text: string };
type Chart = { trend: string; above200: boolean | null; from_high: number; rs: number | null; rsi: number; swing_ok: boolean; swing_pass: number; swing_of: number };
type Holding = { symbol: string; name: string; key: string | null; qty: number; avg: number | null; ltp: number; close: number | null; value: number; invested: number;
  pnl: number; pnl_pct: number | null; day_pnl: number | null; weight: number; sector: string; chart: Chart | null };
type Upx = { empty?: boolean; connected: boolean; at: string; holdings: Holding[]; positions: { symbol: string; product: string; qty: number; avg: number | null; ltp: number | null; pnl: number | null }[];
  funds: { available: number | null; used: number | null } | null; mf: { name: string; units: number; nav: number | null; value: number | null; invested: number | null }[];
  summary: { count: number; value: number; invested: number; pnl: number; pnl_pct: number | null; day_pnl: number; top: string | null; top_weight: number | null; top5: number;
    down_weight: number; below200: number; mf_value: number }; by_sector: { name: string; weight: number }[]; actions: Action[]; note: string | null; tools?: string[] };
type Group = { name: string; n: number; wins: number; net: number; win_rate: number };
type Paper = { asof: string; account: { equity: number };
  snapshot: { positions: number; capital: number; capital_pct: number; cash_pct: number; open_risk: number; open_risk_pct: number; undefined: number;
    largest: { symbol: string; pct: number } | null; by_sector: { name: string; capital: number }[]; by_kind: { name: string; capital: number }[]; no_stop: { symbol: string; why: string }[] };
  performance: { trades: number; net?: number; win_rate?: number; avg_win?: number | null; avg_loss?: number | null; payoff?: number | null; profit_factor?: number | null;
    expectancy?: number; max_dd?: number; max_dd_pct?: number | null; max_dd_at?: string | null; losing_streak?: number; charges?: number; charges_share?: number | null;
    first?: string; last?: string; enough?: boolean; by_source?: Group[]; by_kind?: Group[]; by_product?: Group[]; by_hold?: Group[]; by_month?: Group[] };
  behaviour: { key: string; title: string; status: "ok" | "warn" | "bad" | "na"; value: string; detail: string }[]; actions: Action[] };

const kept = { tab: "upstox" as "upstox" | "paper" };

/** Portfolio review: the real Upstox portfolio (read-only, via Upstox login) and the paper account. */
export function ReviewView() {
  const [tab, setTab] = useState(kept.tab);
  kept.tab = tab;
  useEffect(() => {                                    // back from the Upstox login: open the Upstox tab
    if (new URLSearchParams(location.search).get("upstox")) setTab("upstox");
  }, []);
  return (
    <div className="space-y-4">
      <div className="seg w-80">
        <button data-on={tab === "upstox"} onClick={() => setTab("upstox")}>My Upstox portfolio</button>
        <button data-on={tab === "paper"} onClick={() => setTab("paper")}>Paper account</button>
      </div>
      {tab === "upstox" ? <UpstoxReview /> : <PaperReview />}
      <p className="text-[10px] leading-relaxed text-faint">Reviews describe your portfolio and habits from the numbers; they don't predict prices. Trend checks use daily candles
        (50/200-day EMAs, 3-month strength vs Nifty, distance from the 1-year high) and are the same rules used elsewhere in the app. This is analysis, not financial advice.</p>
    </div>
  );
}

// ---------------- real Upstox portfolio ----------------
function UpstoxReview() {
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const [busy, setBusy] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ["review-upstox"], queryFn: () => api.get<Upx>("/api/review/upstox"), staleTime: 60_000 });
  const quotes = useQuotes((s) => s.quotes);
  useLive((data?.holdings || []).slice(0, 80).map((h) => h.key));
  const login = () => { window.location.href = "/api/upstox/login"; };
  const refresh = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ ok: boolean; need_login?: boolean; message?: string }>("/api/upstox/refresh");
      if (r.need_login) { login(); return; }
      if (!r.ok) toast(r.message || "Couldn't refresh from Upstox", "error");
      else { toast("Fetched your latest Upstox portfolio", "profit"); qc.invalidateQueries({ queryKey: ["review-upstox"] }); }
    } finally { setBusy(false); }
  };
  const forget = async () => {
    if (!window.confirm("Forget the saved Upstox portfolio and log out of Upstox in this app?")) return;
    await api.post("/api/upstox/forget"); qc.invalidateQueries({ queryKey: ["review-upstox"] });
  };
  if (isLoading || !data) return <div className="card grid h-40 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  if (data.empty) return (
    <div className="card mx-auto max-w-xl px-6 py-8 text-center">
      <ShieldCheck className="mx-auto text-accent" size={32} />
      <h2 className="mt-3 text-lg font-bold">Review your real Upstox portfolio</h2>
      <p className="mt-2 text-sm text-muted">You log in on Upstox's own page and approve read-only access. The app then reads your holdings, positions, funds and
        mutual funds through Upstox's official MCP server. It can't place orders or move money.</p>
      <button className="btn mx-auto mt-5 bg-accent px-5 text-white hover:brightness-110" onClick={login}><LogIn size={16} />Fetch my portfolio</button>
      <p className="mt-4 text-[11px] text-faint">Your Upstox login token stays in the server's memory only (never saved, never sent to this page) and expires daily.
        The fetched holdings are saved in this app so the review is there next time; "Forget" removes them.</p>
    </div>
  );
  const s = data.summary;
  const live = (h: Holding) => quotes[h.key || ""]?.ltp ?? h.ltp;
  const liveValue = data.holdings.reduce((a, h) => a + h.qty * live(h), 0);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span>Fetched {new Date(data.at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
        <span className={clsx("chip", data.connected ? "bg-up/15 text-up" : "bg-raised text-muted")}>{data.connected ? "Upstox connected" : "Logged out of Upstox"}</span>
        <span className="ml-auto flex gap-1">
          <button className="btn-ghost flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold" onClick={data.connected ? refresh : login} disabled={busy}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : data.connected ? <RefreshCw size={14} /> : <LogIn size={14} />}{data.connected ? "Refresh" : "Log in & refresh"}</button>
          <button className="btn-ghost flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-muted" onClick={forget}><Trash2 size={14} />Forget</button>
        </span>
      </div>
      {data.note && <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-xs">{data.note}</div>}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Tile label="Value (live)" v={inrShort(liveValue)} sub={`${s.count} holdings`} />
        <Tile label="Invested" v={inrShort(s.invested)} />
        <Tile label="Unrealised P&L" v={inrSigned(liveValue - s.invested)} sub={s.invested ? pct(100 * (liveValue / s.invested - 1)) : undefined} t={liveValue - s.invested} />
        <Tile label="Today" v={inrSigned(data.holdings.reduce((a, h) => a + (h.close ? h.qty * (live(h) - h.close) : 0), 0))} sub="vs previous close" t={data.holdings.reduce((a, h) => a + (h.close ? h.qty * (live(h) - h.close) : 0), 0)} />
        <Tile label="Largest" v={s.top ? `${s.top}` : "—"} sub={s.top_weight != null ? `${s.top_weight.toFixed(0)}% · top 5 = ${s.top5.toFixed(0)}%` : undefined} />
        <Tile label="In downtrends" v={`${s.down_weight.toFixed(0)}%`} sub={`${s.below200} below the 200 EMA`} t={s.down_weight > 25 ? -1 : 0} />
      </div>
      <Actions items={data.actions} />
      <AIReview />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card p-4 lg:col-span-1">
          <div className="mb-2 text-sm font-semibold">By sector</div>
          <Bars rows={data.by_sector.map((g) => ({ name: g.name, v: g.weight }))} />
          {(data.funds || data.mf.length > 0) && <div className="mt-4 space-y-1 border-t border-line pt-3 text-[12.5px]">
            {data.funds?.available != null && <div className="flex justify-between"><span className="text-muted">Funds available</span><span className="num">{inrShort(data.funds.available)}</span></div>}
            {data.funds?.used != null && <div className="flex justify-between"><span className="text-muted">Margin used</span><span className="num">{inrShort(data.funds.used)}</span></div>}
            {data.mf.length > 0 && <div className="flex justify-between"><span className="text-muted">Mutual funds ({data.mf.length})</span><span className="num">{inrShort(s.mf_value)}</span></div>}
          </div>}
        </div>
        <div className="card overflow-hidden lg:col-span-2">
          <div className="scroll-thin max-h-[520px] overflow-auto">
            <table className="w-full min-w-[860px] text-[13px]">
              <thead className="sticky top-0 bg-raised text-[10px] uppercase tracking-wide text-muted"><tr>
                {["Holding", "Qty", "Avg", "LTP", "Weight", "P&L", "Trend", "From 1y high", "vs Nifty 3m", "Swing rules"].map((h, i) =>
                  <th key={h} className={clsx("px-2.5 py-2 font-semibold", i === 0 ? "pl-4 text-left" : i === 6 ? "text-center" : "text-right")}>{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-line/60">{data.holdings.map((h) => {
                const l = live(h), p = h.avg ? 100 * (l / h.avg - 1) : null, c = h.chart;
                return (
                  <tr key={h.symbol + h.key} className="hover:bg-raised/60">
                    <td className="py-2 pl-4 pr-2.5"><div className="font-semibold">{h.symbol}</div><div className="max-w-[180px] truncate text-[10.5px] text-faint">{h.sector}</div></td>
                    <td className="num px-2.5 text-right">{h.qty.toLocaleString("en-IN")}</td>
                    <td className="num px-2.5 text-right text-muted">{px(h.avg)}</td>
                    <td className="num px-2.5 text-right">{px(l)}</td>
                    <td className="num px-2.5 text-right">{h.weight.toFixed(1)}%</td>
                    <td className={clsx("num px-2.5 text-right", tone(p))}>{pct(p)}<div className="text-[10.5px] text-faint">{inrSigned(h.qty * (l - (h.avg ?? l)))}</div></td>
                    <td className="px-2.5 text-center">{c ? <span className={clsx("chip whitespace-nowrap", c.trend === "Uptrend" ? "bg-up/15 text-up" : c.trend === "Downtrend" ? "bg-down/15 text-down" : "bg-raised text-muted")}>
                      {c.trend}</span> : <span className="text-faint">—</span>}{c && c.above200 === false && <div className="text-[10px] text-down">below 200 EMA</div>}</td>
                    <td className="num px-2.5 text-right">{c ? `${c.from_high.toFixed(0)}%` : "—"}</td>
                    <td className={clsx("num px-2.5 text-right", tone(c?.rs))}>{c?.rs == null ? "—" : `${c.rs > 0 ? "+" : ""}${c.rs.toFixed(0)} pts`}</td>
                    <td className="num px-2.5 text-right">{c ? <span className={c.swing_ok ? "font-semibold text-up" : "text-muted"}>{c.swing_pass}/{c.swing_of}</span> : "—"}</td>
                  </tr>);
              })}</tbody>
            </table>
          </div>
        </div>
      </div>
      {data.positions.length > 0 && <div className="card p-4"><div className="mb-2 text-sm font-semibold">Open positions (intraday / F&O)</div>
        <div className="space-y-1 text-[13px]">{data.positions.map((p, i) => <div key={i} className="flex justify-between gap-3"><span>{p.symbol} <span className="text-faint">· {p.product} · {p.qty}</span></span>
          <span className={clsx("num", tone(p.pnl))}>{inrSigned(p.pnl)}</span></div>)}</div></div>}
      {data.mf.length > 0 && <div className="card p-4"><div className="mb-2 text-sm font-semibold">Mutual funds</div>
        <div className="space-y-1 text-[13px]">{data.mf.map((m, i) => <div key={i} className="flex justify-between gap-3"><span className="truncate">{m.name}</span>
          <span className="num whitespace-nowrap">{inrShort(m.value)}{m.invested ? <span className={clsx("ml-2 text-[11px]", tone((m.value ?? 0) - m.invested))}>{pct(100 * ((m.value ?? 0) / m.invested - 1))}</span> : null}</span></div>)}</div></div>}
      <p className="text-[10.5px] text-faint">Read-only through Upstox's official MCP server: it cannot place orders or move funds. "Swing rules" counts how many of the 9 swing-pick rules
        the stock meets today (all 9 = it would be a swing pick); it is a chart check, not a sell signal.</p>
    </div>
  );
}

// ---------------- paper account ----------------
function PaperReview() {
  const { data, isLoading } = useQuery({ queryKey: ["review-paper"], queryFn: () => api.get<Paper>("/api/review/paper"), staleTime: 30_000 });
  if (isLoading || !data) return <div className="card grid h-40 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  const s = data.snapshot, p = data.performance;
  return (
    <div className="space-y-4">
      <Actions items={data.actions} />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Tile label="Open positions" v={String(s.positions)} sub={`${s.capital_pct.toFixed(0)}% of equity deployed`} />
        <Tile label="Open risk" v={inrShort(s.open_risk)} sub={`${s.open_risk_pct.toFixed(1)}% of equity if every stop hits`} t={s.open_risk_pct > 6 ? -1 : 0} />
        <Tile label="Without a stop" v={String(s.no_stop.length)} sub="positions" t={s.no_stop.length ? -1 : 0} />
        <Tile label="Closed trades" v={String(p.trades)} sub={p.first ? `${p.first} → ${p.last}` : undefined} />
        <Tile label="Net P&L" v={inrSigned(p.net)} sub="after charges" t={p.net} />
        <Tile label="Max drawdown" v={p.max_dd != null ? inrShort(p.max_dd) : "—"} sub={p.max_dd_pct != null ? `${p.max_dd_pct.toFixed(p.max_dd_pct < 1 ? 2 : 1)}% of capital` : undefined} t={p.max_dd ? -1 : 0} />
      </div>
      {p.trades > 0 && <>
        {!p.enough && <p className="text-xs text-warn">Only {p.trades} closed trades: patterns below are early signs, not conclusions.</p>}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Tile label="Win rate" v={p.win_rate != null ? `${Math.round(100 * p.win_rate)}%` : "—"} />
          <Tile label="Avg win / loss" v={`${inrShort(p.avg_win)} / ${inrShort(p.avg_loss)}`} sub={p.payoff != null ? `payoff ${p.payoff.toFixed(2)}×` : undefined} />
          <Tile label="Profit factor" v={p.profit_factor != null ? p.profit_factor.toFixed(2) : "—"} sub="gross win ÷ gross loss" t={p.profit_factor != null ? p.profit_factor - 1 : 0} />
          <Tile label="Per trade" v={inrSigned(p.expectancy)} sub="expectancy" t={p.expectancy} />
          <Tile label="Losing streak" v={String(p.losing_streak ?? 0)} sub="longest" />
          <Tile label="Charges" v={inrShort(p.charges)} sub={p.charges_share != null ? `${p.charges_share.toFixed(0)}% of gross profit` : undefined} />
        </div>
      </>}
      {data.behaviour.length > 0 && <div className="card p-4">
        <div className="mb-2 text-sm font-semibold">Habits</div>
        <div className="divide-y divide-line/60">{data.behaviour.map((b) => (
          <div key={b.key} className="flex items-start gap-2.5 py-2 text-[13px]">
            {b.status === "ok" ? <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-up" /> : b.status === "bad" ? <XCircle size={16} className="mt-0.5 shrink-0 text-down" /> : <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" />}
            <div><b className="font-semibold">{b.title}</b> <span className="num text-muted">· {b.value}</span><div className="text-[12px] text-muted">{b.detail}</div></div>
          </div>))}</div>
      </div>}
      {p.trades > 0 && <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {([["Where the P&L came from", p.by_source], ["By instrument", p.by_kind], ["By product", p.by_product], ["By holding time", p.by_hold], ["By month", p.by_month]] as const)
          .filter(([, g]) => g && g.length).map(([t, g]) => <Breakdown key={t} title={t} rows={g!} />)}
      </div>}
      {s.positions > 0 && <div className="card p-4"><div className="mb-2 text-sm font-semibold">Capital by sector</div>
        <Bars rows={s.by_sector.map((g) => ({ name: g.name, v: s.capital ? (100 * g.capital) / s.capital : 0 }))} /></div>}
    </div>
  );
}

function Breakdown({ title, rows }: { title: string; rows: Group[] }) {
  return <div className="card overflow-hidden"><div className="px-4 pt-3 text-sm font-semibold">{title}</div>
    <table className="w-full text-[12.5px]"><tbody className="divide-y divide-line/60">{[...rows].sort((a, b) => b.net - a.net).map((g) => (
      <tr key={g.name}><td className="py-1.5 pl-4 pr-2">{g.name}</td><td className="num px-2 text-right text-muted">{g.n} · {Math.round(100 * g.win_rate)}% won</td>
        <td className={clsx("num py-1.5 pl-2 pr-4 text-right font-semibold", tone(g.net))}>{inrSigned(g.net)}</td></tr>))}</tbody></table></div>;
}

function Actions({ items }: { items: Action[] }) {
  return <div className="card p-4"><div className="mb-2 text-sm font-semibold">What to look at</div>
    <div className="space-y-1.5">{items.map((a, i) => (
      <div key={i} className="flex items-start gap-2 text-[13px]">
        {a.level === "high" ? <XCircle size={16} className="mt-0.5 shrink-0 text-down" /> : a.level === "medium" ? <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warn" /> : <Info size={16} className="mt-0.5 shrink-0 text-accent" />}
        <span>{a.text}</span></div>))}</div></div>;
}

function Tile({ label, v, sub, t }: { label: string; v: string; sub?: string; t?: number | null }) {
  return <div className="card px-3 py-2.5"><div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{label}</div>
    <div className={clsx("num truncate text-lg font-bold", t == null || t === 0 ? "" : t > 0 ? "text-up" : "text-down")}>{v}</div>
    {sub && <div className="truncate text-[10.5px] text-faint">{sub}</div>}</div>;
}

function Bars({ rows }: { rows: { name: string; v: number }[] }) {
  const max = Math.max(1, ...rows.map((r) => r.v));
  return <div className="space-y-1.5">{rows.slice(0, 10).map((r) => (
    <div key={r.name} className="text-[12px]"><div className="flex justify-between"><span className="truncate pr-2">{r.name}</span><span className="num text-muted">{r.v.toFixed(1)}%</span></div>
      <div className="h-1.5 rounded-full bg-raised"><div className="h-full rounded-full bg-accent" style={{ width: `${(100 * r.v) / max}%` }} /></div></div>))}</div>;
}

// ---------------- AI review (Groq / Gemini, over facts the app computed) ----------------
type Src = { id: string; date: string | null; title?: string; text?: string; category?: string; source?: string; url: string | null };
type AIItem = { facts: { symbol: string; ltp: number; pnl_pct: number | null; weight_pct: number; trend: string | null; rules: { view: string; why: string };
    stop_candidates: Record<string, number>; target_candidates: Record<string, number>;
    promoter: { pct?: number; change_1q?: number | null; change_1y?: number | null; widely_held?: string; as_of: string } | null; pledged_pct: number | null;
    next_board_meeting: { date: string; purpose: string; days: number } | null; nse_ok: boolean; news: Src[]; announcements: Src[] };
  ai: { action: string; action_text: string; confidence: string; stop: number | null; stop_kind: string | null; target: number | null; target_kind: string | null;
    why: string[]; risks: string[]; news: string | null; sources: Src[]; flags: string[] } };
type AIRes = { at: string; provider: string; model: string; snapshot_at: string; summary: string; items: AIItem[]; agree: number; total: number };
type AIStatus = { busy: boolean; error: string | null; progress: [number, number]; available: boolean; providers: string[]; last: AIRes | null };

const KIND: Record<string, string> = { trail_3atr: "3-ATR trailing stop", ema50: "under the 50 EMA", support: "under support", resistance_1: "next resistance",
  resistance_2: "2nd resistance", high_1y: "1-year high" };
const ACT_TONE: Record<string, string> = { EXIT: "bg-down text-white", BOOK_PARTIAL: "bg-warn/20 text-warn", WATCH: "bg-warn/15 text-warn", TRAIL: "bg-up/15 text-up", HOLD: "bg-up/15 text-up" };
const RULE_TEXT: Record<string, string> = { EXIT: "Exit", TRAIL: "Trail", HOLD: "Hold", WATCH: "Watch" };
const RANK: Record<string, number> = { EXIT: 0, BOOK_PARTIAL: 1, WATCH: 2, TRAIL: 3, HOLD: 4 };

export function AIReview() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["ai-review"], queryFn: () => api.get<AIStatus>("/api/ai/review"),
    refetchInterval: (q) => (q.state.data?.busy ? 2000 : false) });
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    setErr(null);
    try { await api.post("/api/ai/review"); qc.invalidateQueries({ queryKey: ["ai-review"] }); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  };
  if (!data) return null;
  const r = data.last;
  const [a, b] = data.progress;
  const items = r ? [...r.items].sort((x, y) => (RANK[x.ai.action] ?? 9) - (RANK[y.ai.action] ?? 9)) : [];
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">AI review</span>
        {r && <span className="text-[11px] text-faint">{r.provider} · {r.model} · {new Date(r.at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>}
        <button className="btn ml-auto bg-accent px-3 py-1.5 text-xs text-white hover:brightness-110" disabled={!data.available || data.busy} onClick={run}>
          {data.busy ? <><Loader2 size={14} className="animate-spin" />{b && a < b ? `Gathering facts ${a}/${b}…` : "Asking the AI…"}</> : r ? "Re-run AI review" : "Run AI review"}</button>
      </div>
      {!data.available && <p className="mt-2 text-xs text-muted">Add <code>GROQ_API_KEY</code> (several keys may be comma-separated) or <code>GEMINI_API_KEY</code> in the app's environment
        (Render → Environment) to switch this on.</p>}
      {(err || data.error) && <p className="mt-2 text-xs text-down">{err || data.error}</p>}
      {r && <>
        <p className="mt-2 text-[13px]">{r.summary}</p>
        <p className="mt-1 text-[11px] text-muted">AI and the plain rules agree on {r.agree} of {r.total} holdings. Where they differ, read both reasons.
          {r.snapshot_at && ` Based on the portfolio fetched ${new Date(r.snapshot_at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}.`}</p>
        <div className="mt-3 grid gap-3 xl:grid-cols-2">{items.map((x) => <AICard key={x.facts.symbol} x={x} />)}</div>
      </>}
      <p className="mt-3 text-[10.5px] leading-relaxed text-faint">The AI is an open model on a free tier: it can be wrong and only knows the facts listed with each holding
        (chart, promoter holding and pledges and results dates from NSE, recent headlines). Stops and targets are levels this app computed; the AI may only choose among them,
        and anything else is dropped. Running it sends your holdings' symbols, quantities, prices and P&L to {data.providers.includes("groq") ? "Groq" : "Google"}. This is analysis, not financial advice.</p>
    </div>
  );
}

function AICard({ x }: { x: AIItem }) {
  const f = x.facts, ai = x.ai;
  const [open, setOpen] = useState(false);
  const p = f.promoter;
  return (
    <div className="rounded-xl border border-line p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-bold">{f.symbol}</span>
        <span className={clsx("chip", ACT_TONE[ai.action] || "bg-raised")}>{ai.action_text}</span>
        <span className="text-[11px] text-muted">{ai.confidence} confidence</span>
        <span className="ml-auto text-[11px] text-muted">Rules: <b className="text-ink">{RULE_TEXT[f.rules.view] || f.rules.view}</b></span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 text-[12px]">
        <div className="rounded-lg bg-raised/60 px-2.5 py-1.5"><div className="text-[10px] font-semibold uppercase text-muted">Stop</div>
          <div className="num font-bold text-down">{ai.stop != null ? px(ai.stop) : "—"}</div><div className="text-[10.5px] text-faint">{ai.stop_kind ? KIND[ai.stop_kind] : "none chosen"}</div></div>
        <div className="rounded-lg bg-raised/60 px-2.5 py-1.5"><div className="text-[10px] font-semibold uppercase text-muted">Target</div>
          <div className="num font-bold text-up">{ai.target != null ? px(ai.target) : "—"}</div><div className="text-[10.5px] text-faint">{ai.target_kind ? KIND[ai.target_kind] : ai.action === "TRAIL" ? "trail instead" : "none chosen"}</div></div>
      </div>
      {ai.why.length > 0 && <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[12.5px]">{ai.why.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      {ai.risks.length > 0 && <div className="mt-1.5 text-[12px] text-warn">Risks: {ai.risks.join(" · ")}</div>}
      {ai.news && <div className="mt-1.5 text-[12px] text-muted">News: {ai.news}</div>}
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted">
        <span>LTP {px(f.ltp)} · {pct(f.pnl_pct)} · {f.weight_pct}% of portfolio · {f.trend ?? "—"}</span>
        {p && <span>Promoters: {p.widely_held ? "none (widely held)" : `${p.pct}%${p.change_1q != null ? `, ${p.change_1q >= 0 ? "+" : ""}${p.change_1q} pts last qtr` : ""}`}</span>}
        {f.pledged_pct != null && f.pledged_pct > 0 && <span className="text-down">Pledged {f.pledged_pct}%</span>}
        {f.next_board_meeting && <span className={f.next_board_meeting.days <= 14 ? "text-warn" : ""}>Board meeting {f.next_board_meeting.date} ({f.next_board_meeting.purpose}, in {f.next_board_meeting.days} d)</span>}
        {!f.nse_ok && <span className="text-warn">NSE data unavailable</span>}
      </div>
      {ai.flags.length > 0 && <div className="mt-1.5 text-[10.5px] text-warn">Checks: {ai.flags.join(" · ")}</div>}
      <button className="mt-2 text-[11px] font-semibold text-muted hover:text-ink" onClick={() => setOpen(!open)}>{open ? "Hide" : "Show"} the news and filings it saw ({f.news.length + f.announcements.length})</button>
      {open && <div className="mt-1.5 space-y-1 text-[11.5px]">
        {[...f.announcements, ...f.news].map((s) => {
          const used = ai.sources.some((u) => u.id === s.id);
          return <div key={s.id} className={clsx(used ? "text-ink" : "text-muted")}>{used && <b className="text-accent">cited · </b>}
            <span className="text-faint">{s.date} · {s.category || s.source} · </span>
            {s.url ? <a href={s.url} target="_blank" rel="noreferrer" className="hover:underline">{s.title || s.text}</a> : (s.title || s.text)}</div>;
        })}
        {!f.news.length && !f.announcements.length && <div className="text-muted">No headlines or filings found.</div>}
      </div>}
    </div>
  );
}
