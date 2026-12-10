import { useEffect, useState } from "react";
import { BookOpen, ChevronDown, GraduationCap, Play, X } from "lucide-react";
import clsx from "clsx";
import { BASICS, LESSONS, type Lesson } from "../lib/guide";
import { TEMPLATES, type Stats, type View } from "../lib/strategy";
import { inr } from "../lib/format";

const LEVEL: Record<Lesson["level"], string> = { Beginner: "bg-up/15 text-up", Intermediate: "bg-accent/15 text-accent", Advanced: "bg-warn/15 text-warn" };
const VIEW_TONE: Record<View, string> = { Bullish: "text-up", Bearish: "text-down", Neutral: "text-accent", Volatile: "text-warn" };
const n0 = (x: number) => x.toLocaleString("en-IN", { maximumFractionDigits: 0 });

function Facts({ l }: { l: Lesson }) {
  const rows: [string, string][] = [["How to build it", l.build], ["When to use it", l.when], ["Volatility (IV)", l.iv], ["Max profit", l.profit],
    ["Max loss", l.loss], ["Breakeven", l.breakeven], ["Watch out", l.watch]];
  return (
    <dl className="grid gap-x-6 gap-y-2.5 text-[13px] sm:grid-cols-2">
      {rows.map(([k, v]) => <div key={k}><dt className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">{k}</dt><dd className="mt-0.5 leading-snug">{v}</dd></div>)}
    </dl>
  );
}

export type Live = { stats: Stats; spot: number; root: string; expiry: string; theta: number | null; margin: number | null; profitAt: (x: number) => number };

/** Plain-language reading of the strategy on screen, using today's prices. */
function liveLines({ stats: s, spot, root, expiry, theta, margin, profitAt }: Live): string[] {
  const out: string[] = [];
  out.push(s.net >= 0 ? `You receive ${inr(s.net)} in premium when you enter.` : `You pay ${inr(-s.net)} in premium when you enter.`);
  if (margin) out.push(`The exchange blocks about ${inr(margin)} as margin for this position.`);
  const be = s.breakevens, on = `on ${expiry}`;
  if (be.length === 1) out.push(`You make money if ${root} closes ${profitAt(be[0] * 1.01) > 0 ? "above" : "below"} ${n0(be[0])} ${on} (${spot ? `${(100 * (be[0] / spot - 1)).toFixed(1)}% from now` : ""}).`);
  else if (be.length === 2) {
    const mid = profitAt((be[0] + be[1]) / 2) > 0;
    out.push(mid ? `You make money if ${root} closes between ${n0(be[0])} and ${n0(be[1])} ${on}, a range of ±${(50 * (be[1] - be[0]) / spot).toFixed(1)}%.`
      : `You make money if ${root} closes below ${n0(be[0])} or above ${n0(be[1])} ${on}.`);
  } else if (be.length > 2) out.push(`There are ${be.length} breakevens (${be.map(n0).join(", ")}); see the chart for the profit zones.`);
  else out.push(profitAt(spot) > 0 ? "It shows a profit at every closing price on the chart." : "It shows a loss at every closing price on the chart.");
  out.push(s.unlimitedProfit ? "Best case: the profit has no fixed cap." : `Best case: ${inr(s.maxProfit)} profit.`);
  out.push(s.unlimitedLoss ? "Worst case: the loss has no fixed cap. A big gap can cost far more than the premium." : `Worst case: ${inr(-s.maxLoss)} loss. It can't lose more than this on expiry.`);
  if (s.pop != null) out.push(`The model gives about a ${(s.pop * 100).toFixed(0)}% chance of ending in profit on expiry.`);
  if (theta) out.push(theta > 0 ? `Time is on your side: decay earns about ${inr(theta)} per day if the price stays put.` : `Time works against you: decay costs about ${inr(-theta)} per day if the price stays put.`);
  return out;
}

/** Lesson for the loaded strategy, with a live explanation of the numbers on screen. */
export function LessonCard({ name, live, onLearn }: { name: string; live: Live | null; onLearn: () => void }) {
  const l = LESSONS[name];
  if (!l) return null;
  const t = TEMPLATES.find((x) => x.name === name);
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <BookOpen size={16} className="text-accent" /><h2 className="text-sm font-semibold">How {name} works</h2>
        {t && <span className={clsx("chip bg-raised", VIEW_TONE[t.view])}>{t.view}</span>}
        <span className={clsx("chip", LEVEL[l.level])}>{l.level}</span>
        <button className="btn-ghost ml-auto px-2 py-1 text-xs" onClick={onLearn}><GraduationCap size={14} />All lessons</button>
      </div>
      <p className="mt-2 text-[13.5px]">{l.idea}</p>
      <div className="mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
        <Facts l={l} />
        {live && <div className="rounded-lg bg-raised/70 p-3">
          <div className="text-[10.5px] font-semibold uppercase tracking-wide text-muted">With today's numbers</div>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[13px] leading-snug marker:text-faint">{liveLines(live).map((x) => <li key={x}>{x}</li>)}</ul>
          <p className="mt-2 text-[11px] text-faint">Change a strike, lot or the target-date slider and this updates. This is analysis, not financial advice.</p>
        </div>}
      </div>
    </div>
  );
}

/** Slide-over course: option basics and every strategy's lesson, with "Try it" to load it in the builder. */
export function LearnDrawer({ open, focus, onClose, onTry }: { open: boolean; focus?: string; onClose: () => void; onTry: (name: string) => void }) {
  const [tab, setTab] = useState<"basics" | "strategies">("basics");
  const [view, setView] = useState<View | "All">("All");
  const [openItem, setOpenItem] = useState<string | null>(BASICS[0].title);
  useEffect(() => { if (open && focus && LESSONS[focus]) { setTab("strategies"); setView("All"); setOpenItem(focus); } }, [open, focus]);
  useEffect(() => {
    if (!open) return;
    const f = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f);
  }, [open, onClose]);
  if (!open) return null;
  const list = TEMPLATES.filter((t) => view === "All" || t.view === view);
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <aside className="flex h-full w-full max-w-xl animate-slideIn flex-col bg-surface shadow-pop" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <GraduationCap size={18} className="text-accent" /><h2 className="font-semibold">Learn options</h2>
          <button className="btn-ghost ml-auto p-1.5" onClick={onClose} title="Close"><X size={18} /></button>
        </div>
        <div className="px-4 pt-3"><div className="seg">
          <button data-on={tab === "basics"} onClick={() => setTab("basics")}>1 · Basics</button>
          <button data-on={tab === "strategies"} onClick={() => setTab("strategies")}>2 · Strategies ({TEMPLATES.length})</button>
        </div></div>
        <div className="scroll-thin min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
          {tab === "basics" ? <>
            <p className="pb-1 text-xs text-muted">Start here if you're new. Read top to bottom, then open a strategy and press <b>Try it</b> to see its payoff live.</p>
            {BASICS.map((b, i) => (
              <Item key={b.title} title={`${i + 1}. ${b.title}`} open={openItem === b.title} toggle={() => setOpenItem(openItem === b.title ? null : b.title)}>
                <ul className="list-disc space-y-1.5 pl-4 text-[13px] leading-snug marker:text-faint">{b.body.map((x) => <li key={x}>{x}</li>)}</ul>
              </Item>
            ))}
          </> : <>
            <div className="seg mb-2">{(["All", "Bullish", "Bearish", "Neutral", "Volatile"] as const).map((v) => <button key={v} data-on={view === v} onClick={() => setView(v)}>{v}</button>)}</div>
            <p className="pb-1 text-xs text-muted">Suggested order: Buy Call / Buy Put → Bull Call / Bear Put spreads → credit spreads → Iron Condor → straddles and strangles → ratios, butterflies and calendars.</p>
            {list.map((t) => { const l = LESSONS[t.name]; return (
              <Item key={t.name} open={openItem === t.name} toggle={() => setOpenItem(openItem === t.name ? null : t.name)}
                title={<span className="flex items-center gap-2">{t.name}<span className={clsx("text-[11px] font-semibold", VIEW_TONE[t.view])}>{t.view}</span>
                  {l && <span className={clsx("chip", LEVEL[l.level])}>{l.level}</span>}</span>}>
                {l && <><p className="mb-3 text-[13.5px]">{l.idea}</p><Facts l={l} /></>}
                <button className="btn-buy mt-3 px-3 py-1.5 text-xs" onClick={() => { onTry(t.name); onClose(); }}><Play size={13} />Try it in the builder</button>
              </Item>
            ); })}
          </>}
          <p className="pt-2 text-[11px] text-faint">This is analysis, not financial advice. Practise in paper trading before risking real money.</p>
        </div>
      </aside>
    </div>
  );
}

function Item({ title, open, toggle, children }: { title: React.ReactNode; open: boolean; toggle: () => void; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-line">
      <button className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm font-semibold" onClick={toggle}>
        <span className="min-w-0 flex-1">{title}</span><ChevronDown size={16} className={clsx("shrink-0 text-muted transition", open && "rotate-180")} />
      </button>
      {open && <div className="border-t border-line px-3 py-3">{children}</div>}
    </div>
  );
}
