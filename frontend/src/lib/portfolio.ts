import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { useLive, useQuotes } from "./live";
import type { Portfolio, Position } from "./types";

/** Portfolio from the server (refreshed every few seconds), with P&L re-computed on every live tick. */
export function usePortfolio() {
  const q = useQuery({ queryKey: ["portfolio"], queryFn: () => api.get<Portfolio>("/api/portfolio"), refetchInterval: 5000 });
  useLive((q.data?.positions || []).map((p) => p.key));
  const quotes = useQuotes((s) => s.quotes);
  if (!q.data) return q;
  let unreal = 0;
  const positions: Position[] = q.data.positions.map((p) => {
    const ltp = quotes[p.key]?.ltp ?? p.ltp;
    const gross = p.direction * (ltp - p.avg) * p.qty * p.mult;
    unreal += gross;
    const pnl = gross - p.charges;
    return { ...p, ltp, pnl, pnl_pct: p.margin ? (100 * pnl) / p.margin : null };
  });
  const a = q.data.account;
  const equity = a.cash + a.margin_used + unreal;
  return { ...q, data: { ...q.data, positions,
    account: { ...a, unrealised: unreal, equity, open_pnl: positions.reduce((s, p) => s + p.pnl, 0),
      total_return_pct: a.initial ? 100 * (equity / a.initial - 1) : null } } };
}
