export type Quote = { ltp?: number; bid?: number | null; ask?: number | null; prev_close?: number | null;
  chg?: number | null; chg_pct?: number | null; oi?: number | null };

export type Instrument = { symbol: string; name: string; segment: "Index" | "Stock" | "Commodity"; key: string;
  fno: boolean; fut_key?: string | null; lot?: number | null; sector?: string };

export type Signal = "Strong Buy" | "Buy" | "Neutral" | "Sell" | "Strong Sell" | "—";

export type Level = { price: number; kind: string; touches: number };
export type Plan = { dir: number; how: string; entry: number; sl: number; risk_pct: number; targets: number[]; rr: number[] };

export type Analysis = {
  score: number; signal: Signal; why: string[]; price: number; chg: number; rsi: number; adx: number; atr_pct: number;
  st_dir: number; setups: { name: string; dir: number; note: string }[];
  levels: { supports: Level[]; resistances: Level[]; atr: number }; plan: Plan;
};

export type ChartData = {
  candles: { time: number | string; open: number; high: number; low: number; close: number }[];
  volume: { time: number | string; value: number; up: boolean }[];
  lines: Record<string, { time: number | string; value: number; dir?: number }[]>;
  daily: boolean;
};

export type AnalyzeResp = { tf: string; instrument: Instrument; scores: Record<string, { score: number | null; signal: Signal }>;
  analysis: Analysis | null; chart: ChartData | null; throttled: string | null };

export type Position = { id: number; key: string; symbol: string; underlying: string | null; kind: "EQ" | "FUT" | "OPT";
  opt_type: string | null; product: string; side: "LONG" | "SHORT"; direction: number; qty: number; lot_size: number;
  lots: number; avg: number; ltp: number; mult: number; sl: number | null; target: number | null; trail_pct: number | null;
  trail_armed: boolean; margin: number; charges: number; pnl: number; pnl_pct: number | null; day_chg_pct: number | null;
  entry_at: string; expiry: string | null; buys: number };

export type Order = { id: number; created_at: string; instrument_key: string; symbol: string; side: "BUY" | "SELL";
  qty: number; order_type: string; limit_price: number | null; status: string; fill_price: number | null; note: string | null;
  product: string; direction: number; sl: number | null; target: number | null; source: string; margin: number | null };

export type Account = { initial: number; cash: number; available: number; margin_used: number; blocked: number;
  unrealised: number; realised: number; booked_today: number; equity: number; open_pnl: number; total_return_pct: number | null };

export type Portfolio = { account: Account; positions: Position[]; pending: Order[] };

export type PadData = Instrument & { root: string; quote: Quote; kinds: ("EQ" | "FUT" | "OPT")[]; option_key: string;
  expiries: string[]; plan: Plan | null; can_trade: boolean; closed_msg: string;
  futures: { key: string; symbol: string; expiry: string; lot: number; mult: number; label: string }[] };

export type ChainLeg = { key?: string; ltp?: number; bid?: number; ask?: number; iv?: number; delta?: number; theta?: number; oi?: number };
export type Chain = { spot: number; lot: number; mult: number; atm: number | null; rows: { strike: number; CE: ChainLeg; PE: ChainLeg }[] };

export type EventMsg = { seq: number; id: number | null; at: string; text: string; kind: "info" | "profit" | "loss"; link: string | null };
