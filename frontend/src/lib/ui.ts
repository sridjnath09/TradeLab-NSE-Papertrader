import { create } from "zustand";
import { useEffect, useState } from "react";
import type { Plan } from "./types";

export type PadReq = { symbol: string; side: "BUY" | "SELL"; plan?: Plan | null; kind?: "EQ" | "FUT" | "OPT"; contract?: string; product?: "MIS" | "NRML" | "CNC";
  option?: { expiry: string; strike: number; sl: number; tg: number; tg2?: number };   // an option idea's contract and exits (premiums)
  planOn?: "underlying" | "contract" };            // plan levels on the stock / index chart (default) or on the futures contract itself
export type Toast = { id: number; text: string; kind: "info" | "profit" | "loss" | "error" };

type UI = {
  symbol: string; setSymbol: (s: string) => void;
  pad: PadReq | null; openPad: (p: PadReq) => void; closePad: () => void;
  settings: boolean; setSettings: (b: boolean) => void;
  toasts: Toast[]; toast: (text: string, kind?: Toast["kind"]) => void; dismiss: (id: number) => void;
};

const saved = (() => { try { return localStorage.getItem("symbol") || "NIFTY 50"; } catch { return "NIFTY 50"; } })();
let tid = 0;

export const useUI = create<UI>((set) => ({
  symbol: saved,
  setSymbol: (symbol) => { try { localStorage.setItem("symbol", symbol); } catch { /* private mode */ } set({ symbol }); },
  pad: null, openPad: (pad) => set({ pad }), closePad: () => set({ pad: null }),
  settings: false, setSettings: (settings) => set({ settings }),
  toasts: [],
  toast: (text, kind = "info") => {
    const id = ++tid;
    set((s) => ({ toasts: [...s.toasts, { id, text, kind }].slice(-4) }));
    // breakout alerts (⚡) stay long enough to read and act on
    window.setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), text.startsWith("⚡") ? 15000 : kind === "error" ? 7000 : 4500);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

export type Route = "markets" | "scanner" | "strategy" | "portfolio" | "orders" | "history";
const ROUTES: Route[] = ["markets", "scanner", "strategy", "portfolio", "orders", "history"];
const read = (): Route => { const r = location.hash.replace(/^#\/?/, "") as Route; return ROUTES.includes(r) ? r : "markets"; };

export function useRoute(): [Route, (r: Route) => void] {
  const [r, setR] = useState<Route>(read);
  useEffect(() => { const f = () => setR(read()); window.addEventListener("hashchange", f); return () => window.removeEventListener("hashchange", f); }, []);
  return [r, (n) => { location.hash = `/${n}`; }];
}

export function useTheme(): [boolean, () => void] {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  return [dark, () => {
    const d = !dark;
    document.documentElement.classList.toggle("dark", d);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", d ? "#0b0e14" : "#f4f6f9");
    try { localStorage.setItem("theme", d ? "dark" : "light"); } catch { /* private mode */ }
    setDark(d);
  }];
}

export const useIsMobile = () => {
  const q = "(max-width: 1023px)";
  const [m, setM] = useState(() => window.matchMedia(q).matches);
  useEffect(() => { const mq = window.matchMedia(q); const f = () => setM(mq.matches); mq.addEventListener("change", f); return () => mq.removeEventListener("change", f); }, []);
  return m;
};
