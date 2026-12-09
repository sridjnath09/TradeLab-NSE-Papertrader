import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Briefcase, History as HistoryIcon, ListOrdered, LogOut, Moon, Radar, Settings as Cog, Sun } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { onEvent, useLive, useQuotes } from "../lib/live";
import { type Route, useRoute, useTheme, useUI } from "../lib/ui";
import { usePortfolio } from "../lib/portfolio";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";
import { Markets } from "../pages/Markets";
import { Portfolio } from "../pages/Portfolio";
import { Orders } from "../pages/Orders";
import { History } from "../pages/History";
import { Scanner } from "../pages/Scanner";
import { OrderPad } from "./OrderPad";
import { Settings } from "./Settings";
import { Toasts } from "./Toasts";

const INDICES: [string, string][] = [["NIFTY", "NSE_INDEX|Nifty 50"], ["SENSEX", "BSE_INDEX|SENSEX"], ["BANKNIFTY", "NSE_INDEX|Nifty Bank"], ["VIX", "NSE_INDEX|India VIX"]];
const NAV: [Route, string, typeof BarChart3][] = [["markets", "Markets", BarChart3], ["scanner", "Scanner", Radar], ["portfolio", "Portfolio", Briefcase], ["orders", "Orders", ListOrdered], ["history", "P&L", HistoryIcon]];

type Status = { feed: { connected: boolean }; nse_open: boolean; mcx_open: boolean };

export function Shell({ onLogout }: { onLogout: () => void }) {
  const [route, go] = useRoute();
  const [dark, toggle] = useTheme();
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const setSettings = useUI((s) => s.setSettings);
  const { data: pf } = usePortfolio();
  const { data: st } = useQuery({ queryKey: ["status"], queryFn: () => api.get<Status>("/api/status"), refetchInterval: 30_000 });
  const connected = useQuotes((s) => s.connected);
  useLive(INDICES.map(([, k]) => k));

  // fills, stop-losses and targets arrive as live events
  useEffect(() => onEvent((e) => {
    toast(e.text, e.kind);
    qc.invalidateQueries({ queryKey: ["portfolio"] });
    qc.invalidateQueries({ queryKey: ["orders"] });
    qc.invalidateQueries({ queryKey: ["history"] });
  }), [qc, toast]);

  return (
    <div className="flex h-full flex-col">
      <header className="z-20 flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-3 lg:px-4">
        <div className="flex items-center gap-2 pr-2">
          <img src="/icon.svg" className="h-7 w-7" alt="" />
          <span className="hidden text-[15px] font-bold tracking-tight sm:block">Trader</span>
          <span className="chip bg-warn/15 text-warn">PAPER</span>
        </div>
        <nav className="hidden items-center gap-1 lg:flex">
          {NAV.map(([r, lab]) => (
            <button key={r} onClick={() => go(r)} className={clsx("rounded-lg px-3 py-1.5 text-sm font-semibold transition", route === r ? "bg-raised text-ink" : "text-muted hover:text-ink")}>{lab}</button>
          ))}
        </nav>
        <Tickers />
        <div className="ml-auto flex items-center gap-1">
          {pf && (
            <button onClick={() => go("portfolio")} className="mr-1 hidden rounded-lg px-2.5 py-1 text-right hover:bg-raised md:block">
              <div className="num text-[13px] font-bold">{inrShort(pf.account.equity)}</div>
              <div className={clsx("num text-[10px]", tone(pf.account.open_pnl))}>{inrSigned(pf.account.open_pnl)} open</div>
            </button>
          )}
          <MarketDots st={st} live={connected} />
          <button className="btn-ghost p-2" title="Theme" onClick={toggle}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
          <button className="btn-ghost p-2" title="Settings" onClick={() => setSettings(true)}><Cog size={17} /></button>
          <button className="btn-ghost p-2" title="Sign out" onClick={onLogout}><LogOut size={17} /></button>
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto">
        {route === "markets" && <Markets />}
        {route === "scanner" && <Scanner />}
        {route === "portfolio" && <Portfolio />}
        {route === "orders" && <Orders />}
        {route === "history" && <History />}
      </main>

      {/* phone tab bar */}
      <nav className="pb-safe grid shrink-0 grid-cols-5 border-t border-line bg-surface lg:hidden">
        {NAV.map(([r, lab, Icon]) => (
          <button key={r} onClick={() => go(r)} className={clsx("flex flex-col items-center gap-0.5 py-2 text-[10px] font-semibold", route === r ? "text-accent" : "text-muted")}>
            <Icon size={20} />{lab}
          </button>
        ))}
      </nav>
      <OrderPad />
      <Settings />
      <Toasts />
    </div>
  );
}

function Tickers() {
  const quotes = useQuotes((s) => s.quotes);
  return (
    <div className="scroll-thin hidden min-w-0 items-center gap-4 overflow-x-auto px-2 md:flex">
      {INDICES.map(([n, k]) => {
        const q = quotes[k];
        return (
          <div key={k} className="shrink-0 leading-tight">
            <div className="text-[10px] font-semibold text-muted">{n}</div>
            <div className="num text-[12px] font-semibold">{px(q?.ltp)} <span className={tone(q?.chg_pct)}>{pct(q?.chg_pct)}</span></div>
          </div>
        );
      })}
    </div>
  );
}

function MarketDots({ st, live }: { st?: Status; live: boolean }) {
  const dot = (on?: boolean) => <span className={clsx("inline-block h-1.5 w-1.5 rounded-full", on ? "bg-up shadow-[0_0_6px] shadow-up" : "bg-faint")} />;
  return (
    <div className="mr-1 hidden items-center gap-2.5 rounded-lg px-2 text-[10px] font-semibold text-muted sm:flex"
      title={`Live prices ${live && st?.feed.connected ? "streaming" : "reconnecting"}`}>
      <span className="flex items-center gap-1">{dot(st?.nse_open)}NSE</span>
      <span className="flex items-center gap-1">{dot(st?.mcx_open)}MCX</span>
      <span className="flex items-center gap-1">{dot(live && st?.feed.connected)}LIVE</span>
    </div>
  );
}
