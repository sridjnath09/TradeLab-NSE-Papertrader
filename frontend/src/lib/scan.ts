import { useQuery } from "@tanstack/react-query";
import { create } from "zustand";
import { api } from "./api";

export type Seg = "Index" | "Stock" | "Commodity";
export type LevelRow = { price: number; kind: string; touches: number };
export type ScanRow = {
  symbol: string; name: string; segment: Seg; sector: string; cap: string; fno: boolean; key: string; ltp: number; chg: number;
  turnover_cr: number | null; score: number; direction: number; D: number | null; W: number | null; M?: number | null;
  H1: number | null; M30: number | null; M15: number | null; M5: number | null; buildup: string; fut_chg: number | null;
  oi_chg: number | null; rs: number | null; rsi: number; adx: number; atr_pct: number; how: string; entry: number; sl: number;
  risk_pct: number; t1: number; t2: number; t3: number; rr2: number; dist_52wh: number | null; setup_notes: string;
  setups: string[]; sup_levels: LevelRow[]; res_levels: LevelRow[];
};
export type ScanResp = { status: "ok" | "loading"; rows: ScanRow[]; busy: boolean; error: string | null; asof: number | null;
  api_min: number; api_30m: number; throttled_until: number | null };

export const BUILDUPS = ["Long build-up", "Short covering", "Short build-up", "Long unwinding"] as const;
export const BUILDUP_DIR: Record<string, number> = { "Long build-up": 1, "Short covering": 1, "Short build-up": -1, "Long unwinding": -1 };
export const BUILDUP_SHORT: Record<string, string> = { "Long build-up": "Long build-up", "Short covering": "Short covering",
  "Short build-up": "Short build-up", "Long unwinding": "Long unwinding" };

type ScanUI = { seg: Seg; setSeg: (s: Seg) => void; tab: string; setTab: (t: string) => void; optSymbol: string | null;
  openOptions: (sym: string, seg: Seg, tab?: string) => void };
const saved = (k: string, d: string) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const keep = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export const useScanUI = create<ScanUI>((set) => ({
  seg: saved("scanSeg", "Index") as Seg, setSeg: (seg) => { keep("scanSeg", seg); set({ seg, optSymbol: null }); },
  tab: saved("scanTab", "top"), setTab: (tab) => { keep("scanTab", tab); set({ tab }); },
  optSymbol: null,
  openOptions: (sym, seg, tab = "options") => { keep("scanSeg", seg); keep("scanTab", tab); set({ seg, tab, optSymbol: sym }); },
}));

/** The latest background scan for a universe. While the first scan is running it polls every few seconds. */
export function useScan(seg: Seg, enabled = true) {
  return useQuery({
    queryKey: ["scan", seg], queryFn: () => api.get<ScanResp>(`/api/scan?seg=${seg}`), enabled,   // off = no background scan kept alive
    refetchInterval: (q) => (q.state.data?.status === "loading" ? 3000 : 30_000), staleTime: 10_000,
  });
}

/** 5m / 15m / 30m / 1h signals for the rows on screen (the scan itself only has daily and weekly for most names). */
export function useIntraday(seg: Seg, symbols: string[]) {
  const syms = symbols.slice(0, 40);
  return useQuery({
    queryKey: ["intraday", seg, syms.join(",")], enabled: syms.length > 0, staleTime: 300_000, refetchInterval: 300_000,
    queryFn: () => api.post<Record<string, { M5: number | null; M15: number | null; M30: number | null; H1: number | null }>>(
      "/api/scan/intraday", { seg, symbols: syms }),
  });
}

export const fmtOI = (x?: number | null) => {
  if (x == null || !isFinite(x)) return "—";
  const a = Math.abs(x), s = x < 0 ? "-" : "";
  return a >= 1e7 ? `${s}${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${s}${(a / 1e5).toFixed(2)} L` : a >= 1e3 ? `${s}${(a / 1e3).toFixed(1)} K` : `${s}${a.toFixed(0)}`;
};

export const levelName = (k: string, t: number) =>
  k === "swing" ? `swing ×${t}` : k.replace("10-bar", "10-day").replace("20-bar", "20-day").replace("range", "52-wk");
