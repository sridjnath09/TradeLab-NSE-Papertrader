const IN = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const IN0 = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

export const px = (x?: number | null) => (x == null || !isFinite(x) ? "—" : IN.format(x));

/** Rupees: whole rupees above ₹100, paise below. */
export const inr = (x?: number | null) =>
  x == null || !isFinite(x) ? "—" : `${x < 0 ? "-" : ""}₹${Math.abs(x) >= 100 ? IN0.format(Math.abs(x)) : IN.format(Math.abs(x))}`;

/** Compact rupees for tight spaces: ₹24.98 L, ₹1.20 Cr. */
export const inrShort = (x?: number | null) => {
  if (x == null || !isFinite(x)) return "—";
  const a = Math.abs(x), s = x < 0 ? "-" : "";
  return a >= 1e7 ? `${s}₹${(a / 1e7).toFixed(2)} Cr` : a >= 1e5 ? `${s}₹${(a / 1e5).toFixed(2)} L` : `${s}₹${IN0.format(a)}`;
};

export const signed = (x?: number | null, f: (n: number) => string = (n) => IN.format(n)) =>
  x == null || !isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${f(Math.abs(x))}`;

export const pct = (x?: number | null) => (x == null || !isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(2)}%`);

export const tone = (x?: number | null) => (x == null || x === 0 ? "text-muted" : x > 0 ? "text-up" : "text-down");

export const signalTone: Record<string, string> = {
  "Strong Buy": "bg-up text-white", Buy: "bg-up/15 text-up", Neutral: "bg-faint/15 text-muted",
  Sell: "bg-down/15 text-down", "Strong Sell": "bg-down text-white", "—": "bg-faint/10 text-faint",
};

export const scoreSignal = (s?: number | null) =>
  s == null ? "—" : s >= 45 ? "Strong Buy" : s >= 15 ? "Buy" : s <= -45 ? "Strong Sell" : s <= -15 ? "Sell" : "Neutral";

/** Profit/loss in rupees with an explicit sign: +₹1,250 / −₹380. */
export const inrSigned = (x?: number | null) => (x == null || !isFinite(x) ? "—" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${inr(Math.abs(x))}`);
