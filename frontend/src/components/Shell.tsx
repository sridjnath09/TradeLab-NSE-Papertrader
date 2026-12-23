import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, Briefcase, Layers, History as HistoryIcon, ListOrdered, LogOut, Moon, Radar, Settings as Cog, Sun } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { onEvent, useLive, useQuotes } from "../lib/live";
import { type Route, useRoute, useTheme, useUI } from "../lib/ui";
import { usePortfolio } from "../lib/portfolio";
import { useBrand } from "../lib/brand";
import type { Instrument } from "../lib/types";
import { inrShort, inrSigned, pct, px, tone } from "../lib/format";
import { Markets } from "../pages/Markets";
import { Portfolio } from "../pages/Portfolio";
import { Orders } from "../pages/Orders";
import { History } from "../pages/History";
import { Scanner } from "../pages/Scanner";
import { Strategy } from "../pages/Strategy";
import { OrderPad } from "./OrderPad";
import { Settings } from "./Settings";
import { NotificationBell } from "./Notifications";
import { Toasts } from "./Toasts";

const INDICES: [string, string][] = [["NIFTY", "NSE_INDEX|Nifty 50"], ["SENSEX", "BSE_INDEX|SENSEX"], ["BANKNIFTY", "NSE_INDEX|Nifty Bank"], ["VIX", "NSE_INDEX|India VIX"]];
const NAV: [Route, string, typeof BarChart3][] = [["markets", "Markets", BarChart3], ["scanner", "Scanner", Radar], ["strategy", "Strategies", Layers], ["portfolio", "Portfolio", Briefcase], ["orders", "Orders", ListOrdered], ["history", "P&L", HistoryIcon]];

type Status = { feed: { connected: boolean }; nse_open: boolean; mcx_open: boolean };

export function Shell({ onLogout }: { onLogout: () => void }) {
  const [route, go] = useRoute();
  const [dark, toggle] = useTheme();
  const brand = useBrand();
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
      <header className="hdr-maroon z-20 box-content flex h-14 shrink-0 items-center pt-[env(safe-area-inset-top)] gap-3 border-b border-line bg-surface text-ink px-3 lg:px-4">
        <div className="flex shrink-0 items-center gap-2 pr-1">
          <img src={brand.logo || "/tradelab-logo.svg"} className="h-10 w-10 rounded-xl object-contain" alt="TradeLab" />
          <span className="hidden text-[15px] font-bold tracking-tight sm:block">TradeLab</span>
          <span className="chip bg-warn/15 text-warn">PAPER</span>
        </div>
        <nav className="hidden shrink-0 items-center gap-0.5 lg:flex">
          {NAV.map(([r, lab]) => (
            <button key={r} onClick={() => go(r)} className={clsx("rounded-lg px-2.5 py-1.5 text-sm font-semibold transition xl:px-3", route === r ? "bg-[#F8F0DE] text-[#A23B43]" : "text-muted hover:bg-raised hover:text-ink")}>{lab}</button>
          ))}
        </nav>
        {(brand.center || brand.left || brand.right) && (
          <div className="mx-auto flex min-w-0 shrink items-center gap-2 lg:hidden xl:flex">
            {brand.left && <span className="hdr-word hidden sm:inline">{brand.left}</span>}
            {brand.center && <img src={brand.center} alt="" className="h-11 w-auto min-w-0 object-contain" />}
            {brand.right && <span className="hdr-word hidden sm:inline">{brand.right}</span>}
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {pf && (
            <button onClick={() => go("portfolio")} className="mr-1 hidden shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-right hover:bg-raised md:block">
              <div className="num text-[13px] font-bold">{inrShort(pf.account.equity)}</div>
              <div className={clsx("num text-[10px]", tone(pf.account.open_pnl))}>{inrSigned(pf.account.open_pnl)} open</div>
            </button>
          )}
          <MarketDots st={st} live={connected} />
          <NotificationBell />
          <button className="btn-ghost p-2" title="Theme" onClick={toggle}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
          <button className="btn-ghost p-2" title="Settings" onClick={() => setSettings(true)}><Cog size={17} /></button>
          <button className="btn-ghost p-2" title="Sign out" onClick={onLogout}><LogOut size={17} /></button>
        </div>
      </header>
      <Tickers />

      <main className="min-h-0 flex-1 overflow-y-auto">
        {route === "markets" && <Markets />}
        {route === "scanner" && <Scanner />}
        {route === "strategy" && <Strategy />}
        {route === "portfolio" && <Portfolio />}
        {route === "orders" && <Orders />}
        {route === "history" && <History />}
      </main>

      {/* phone tab bar */}
      <nav className="pb-safe grid shrink-0 grid-cols-6 border-t border-line bg-surface lg:hidden">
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

const SYMBOL_OF: Record<string, string> = { NIFTY: "NIFTY 50", SENSEX: "SENSEX", BANKNIFTY: "BANK NIFTY", CRUDE: "CRUDEOIL", NATGAS: "NATURALGAS" };
const COMMODITIES: [string, string][] = [["CRUDE", "CRUDEOIL"], ["NATGAS", "NATURALGAS"]];

function Tickers() {
  const quotes = useQuotes((s) => s.quotes);
  const { setSymbol } = useUI();
  const [, go] = useRoute();
  // MCX: the front-month contract the app charts (it rolls on expiry day, like TradingView's "1!")
  const { data: all = [] } = useQuery({ queryKey: ["instruments"], queryFn: () => api.get<Instrument[]>("/api/instruments"), staleTime: 3600_000 });
  const mcx: [string, string][] = COMMODITIES.flatMap(([n, sym]) => {
    const k = all.find((x) => x.symbol === sym)?.key;
    return k ? [[n, k] as [string, string]] : [];
  });
  useLive(mcx.map(([, k]) => k));
  return (
    <div className="tick-parchment scroll-thin flex h-8 shrink-0 items-center gap-5 overflow-x-auto border-b border-line bg-surface text-ink px-3 lg:px-4">
      {[...INDICES, ...mcx].map(([n, k], i) => {
        const q = quotes[k];
        const sym = SYMBOL_OF[n];
        return (
          <button key={k} disabled={!sym} onClick={() => { if (sym) { setSymbol(sym); go("markets"); } }}
            title={sym ? `Open ${sym} chart` : undefined}
            className={clsx("flex shrink-0 items-baseline gap-1.5 whitespace-nowrap rounded px-1 text-[12px]", sym && "hover:bg-raised", i === INDICES.length && "border-l border-line pl-5")}>
            <span className="text-[10.5px] font-semibold text-muted">{n}</span>
            <span className="num font-semibold">{px(q?.ltp)}</span>
            <span className={clsx("num text-[11px]", tone(q?.chg_pct))}>{pct(q?.chg_pct)}</span>
          </button>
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
