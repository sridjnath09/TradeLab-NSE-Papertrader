// Option strategy maths for the builder: Black-76 pricing and Greeks (priced off the forward, rates folded in),
// ready-made strategy templates, payoff curves, max profit/loss, breakevens and probability of profit.

export type Side = "BUY" | "SELL";
export type Opt = "CE" | "PE";
export type ChainLeg = { key?: string; ltp?: number | null; bid?: number | null; ask?: number | null; iv?: number | null; oi?: number | null };
export type ChainRow = { strike: number; CE: ChainLeg; PE: ChainLeg };
export type Chain = { symbol: string; segment: string; root: string; expiries: string[]; expiry: string; spot: number; forward: number;
  lot: number; mult: number; rows: ChainRow[]; atm: number; positions: Position[] };
export type Position = { id: number; key: string; expiry: string; strike: number; opt: Opt; side: Side; lots: number; price: number; ltp: number | null };

/** A leg in the builder. price = entry price (null → follow the live LTP). */
export type Leg = { id: number; side: Side; opt: Opt; strike: number; expiry: string; lots: number; price: number | null; on: boolean; fixed?: boolean };
/** A leg ready for maths: entry price, IV (as a fraction) and years to its expiry all resolved. */
export type Priced = { side: Side; opt: Opt; strike: number; lots: number; entry: number; ltp: number; iv: number; T: number; expiry: string };

// ---------------- Black-76 ----------------
const SQ2PI = Math.sqrt(2 * Math.PI);
export const pdf = (x: number) => Math.exp(-x * x / 2) / SQ2PI;
export function cdf(x: number) {          // Abramowitz-Stegun 7.1.26, |error| < 1.5e-7
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export function price(F: number, K: number, T: number, iv: number, opt: Opt) {
  if (T <= 0 || iv <= 0) return Math.max(0, opt === "CE" ? F - K : K - F);
  const s = iv * Math.sqrt(T), d1 = (Math.log(F / K) + s * s / 2) / s, d2 = d1 - s;
  return opt === "CE" ? F * cdf(d1) - K * cdf(d2) : K * cdf(-d2) - F * cdf(-d1);
}

/** delta (per unit), gamma (per unit), theta (₹ per day), vega (₹ per 1 vol point). */
export function greeks(F: number, K: number, T: number, iv: number, opt: Opt) {
  if (T <= 0 || iv <= 0) return { delta: opt === "CE" ? (F > K ? 1 : 0) : (F < K ? -1 : 0), gamma: 0, theta: 0, vega: 0 };
  const sq = Math.sqrt(T), s = iv * sq, d1 = (Math.log(F / K) + s * s / 2) / s;
  return { delta: opt === "CE" ? cdf(d1) : cdf(d1) - 1, gamma: pdf(d1) / (F * s), theta: -F * pdf(d1) * iv / (2 * sq) / 365, vega: F * pdf(d1) * sq / 100 };
}

/** Implied vol from a price by bisection (fallback when the chain has no IV). */
export function impliedVol(p: number, F: number, K: number, T: number, opt: Opt) {
  if (!(p > 0) || T <= 0) return 0;
  let lo = 0.005, hi = 4;
  if (price(F, K, T, hi, opt) < p) return hi;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (price(F, K, T, m, opt) > p) hi = m; else lo = m; }
  return (lo + hi) / 2;
}

/** Years to expiry: NSE/BSE options expire 15:30 IST, MCX 23:30. */
export function yearsTo(expiry: string, mcx: boolean, now = Date.now()) {
  const end = new Date(`${expiry}T${mcx ? "23:30" : "15:30"}:00+05:30`).getTime();
  return Math.max(0, (end - now) / (365 * 864e5));
}

// ---------------- templates ----------------
export type View = "Bullish" | "Bearish" | "Neutral" | "Volatile";
/** k = strike offset in "widths" from ATM (a width is ~1% of spot rounded to strikes); far = next expiry. */
type TLeg = { s: Side; o: Opt; k: number; n?: number; far?: boolean };
export type Template = { name: string; view: View; legs: TLeg[]; note: string };

export const TEMPLATES: Template[] = [
  { name: "Buy Call", view: "Bullish", legs: [{ s: "BUY", o: "CE", k: 0 }], note: "Pay a premium; gains if price rises past strike + premium. Loss capped at the premium." },
  { name: "Sell Put", view: "Bullish", legs: [{ s: "SELL", o: "PE", k: 0 }], note: "Collect a premium; keeps it if price stays above the strike. Large loss if price falls hard." },
  { name: "Bull Call Spread", view: "Bullish", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "SELL", o: "CE", k: 1 }], note: "Buy a call, sell a higher call. Cheaper than a call; profit and loss both capped." },
  { name: "Bull Put Spread", view: "Bullish", legs: [{ s: "SELL", o: "PE", k: 0 }, { s: "BUY", o: "PE", k: -1 }], note: "Sell a put, buy a lower put as insurance. Credit received; loss capped." },
  { name: "Call Ratio Back Spread", view: "Bullish", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "BUY", o: "CE", k: 1, n: 2 }], note: "Sell one call, buy two higher calls. Big gains on a sharp rise; worst at the upper strike." },
  { name: "Long Synthetic", view: "Bullish", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "SELL", o: "PE", k: 0 }], note: "Behaves like long futures." },
  { name: "Range Forward", view: "Bullish", legs: [{ s: "SELL", o: "PE", k: -1 }, { s: "BUY", o: "CE", k: 1 }], note: "Sell an OTM put to fund an OTM call. Flat between the strikes." },
  { name: "Bull Butterfly", view: "Bullish", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "SELL", o: "CE", k: 1, n: 2 }, { s: "BUY", o: "CE", k: 2 }], note: "Cheap bet that price ends near the middle strike, above today's price." },

  { name: "Buy Put", view: "Bearish", legs: [{ s: "BUY", o: "PE", k: 0 }], note: "Pay a premium; gains if price falls past strike − premium. Loss capped at the premium." },
  { name: "Sell Call", view: "Bearish", legs: [{ s: "SELL", o: "CE", k: 0 }], note: "Collect a premium; keeps it if price stays below the strike. Unlimited loss on a rally." },
  { name: "Bear Put Spread", view: "Bearish", legs: [{ s: "BUY", o: "PE", k: 0 }, { s: "SELL", o: "PE", k: -1 }], note: "Buy a put, sell a lower put. Cheaper than a put; profit and loss both capped." },
  { name: "Bear Call Spread", view: "Bearish", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "BUY", o: "CE", k: 1 }], note: "Sell a call, buy a higher call as insurance. Credit received; loss capped." },
  { name: "Put Ratio Back Spread", view: "Bearish", legs: [{ s: "SELL", o: "PE", k: 0 }, { s: "BUY", o: "PE", k: -1, n: 2 }], note: "Sell one put, buy two lower puts. Big gains on a sharp fall." },
  { name: "Short Synthetic", view: "Bearish", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "BUY", o: "PE", k: 0 }], note: "Behaves like short futures." },
  { name: "Risk Reversal", view: "Bearish", legs: [{ s: "SELL", o: "CE", k: 1 }, { s: "BUY", o: "PE", k: -1 }], note: "Sell an OTM call to fund an OTM put." },
  { name: "Bear Butterfly", view: "Bearish", legs: [{ s: "BUY", o: "PE", k: 0 }, { s: "SELL", o: "PE", k: -1, n: 2 }, { s: "BUY", o: "PE", k: -2 }], note: "Cheap bet that price ends near the middle strike, below today's price." },

  { name: "Short Straddle", view: "Neutral", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "SELL", o: "PE", k: 0 }], note: "Sell the ATM call and put. Most premium, gains if price stays put. Unlimited risk both ways." },
  { name: "Short Strangle", view: "Neutral", legs: [{ s: "SELL", o: "CE", k: 1.5 }, { s: "SELL", o: "PE", k: -1.5 }], note: "Sell an OTM call and put. Wider profit zone than a straddle. Unlimited risk." },
  { name: "Iron Condor", view: "Neutral", legs: [{ s: "SELL", o: "CE", k: 1 }, { s: "BUY", o: "CE", k: 2 }, { s: "SELL", o: "PE", k: -1 }, { s: "BUY", o: "PE", k: -2 }], note: "Short strangle with insurance on both sides. Capped profit and capped loss." },
  { name: "Iron Butterfly", view: "Neutral", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "SELL", o: "PE", k: 0 }, { s: "BUY", o: "CE", k: 1.5 }, { s: "BUY", o: "PE", k: -1.5 }], note: "Short straddle with insurance on both sides. Capped loss." },
  { name: "Long Call Butterfly", view: "Neutral", legs: [{ s: "BUY", o: "CE", k: -1 }, { s: "SELL", o: "CE", k: 0, n: 2 }, { s: "BUY", o: "CE", k: 1 }], note: "Small debit; best if price ends at the middle strike." },
  { name: "Jade Lizard", view: "Neutral", legs: [{ s: "SELL", o: "PE", k: -1 }, { s: "SELL", o: "CE", k: 1 }, { s: "BUY", o: "CE", k: 2 }], note: "Short put plus a bear call spread. No upside risk when the credit exceeds the call spread width." },
  { name: "Call Calendar", view: "Neutral", legs: [{ s: "SELL", o: "CE", k: 0 }, { s: "BUY", o: "CE", k: 0, far: true }], note: "Sell this expiry, buy the next. Gains from the near option's faster time decay." },
  { name: "Put Calendar", view: "Neutral", legs: [{ s: "SELL", o: "PE", k: 0 }, { s: "BUY", o: "PE", k: 0, far: true }], note: "Sell this expiry, buy the next. Gains from the near option's faster time decay." },

  { name: "Long Straddle", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "BUY", o: "PE", k: 0 }], note: "Buy the ATM call and put. Gains on a big move either way; loses to time decay." },
  { name: "Long Strangle", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 1.5 }, { s: "BUY", o: "PE", k: -1.5 }], note: "Cheaper than a straddle; needs a bigger move." },
  { name: "Reverse Iron Condor", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 1 }, { s: "SELL", o: "CE", k: 2 }, { s: "BUY", o: "PE", k: -1 }, { s: "SELL", o: "PE", k: -2 }], note: "Long strangle with the far wings sold to cut cost. Capped both ways." },
  { name: "Reverse Iron Butterfly", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "BUY", o: "PE", k: 0 }, { s: "SELL", o: "CE", k: 1.5 }, { s: "SELL", o: "PE", k: -1.5 }], note: "Long straddle with the wings sold to cut cost." },
  { name: "Strip", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 0 }, { s: "BUY", o: "PE", k: 0, n: 2 }], note: "Straddle with an extra put: pays more on a fall." },
  { name: "Strap", view: "Volatile", legs: [{ s: "BUY", o: "CE", k: 0, n: 2 }, { s: "BUY", o: "PE", k: 0 }], note: "Straddle with an extra call: pays more on a rise." },
];

export const strikeStep = (rows: ChainRow[]) => {
  const d = rows.slice(1).map((r, i) => r.strike - rows[i].strike).filter((x) => x > 0).sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : 1;
};

let nextId = 1;
export const newId = () => nextId++;

/** Build a template's legs on this chain. A "width" is about 1% of spot, rounded to whole strikes. */
export function fromTemplate(t: Template, c: Chain, lots = 1): Leg[] {
  const step = strikeStep(c.rows), atm = c.rows[c.atm].strike;
  const w = Math.max(1, Math.round(c.spot * 0.01 / step)) * step;
  const strikes = c.rows.map((r) => r.strike);
  const near = (x: number) => strikes.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a), strikes[0]);
  const farExp = c.expiries[c.expiries.indexOf(c.expiry) + 1] || c.expiry;
  return t.legs.map((l) => ({ id: newId(), side: l.s, opt: l.o, strike: near(atm + Math.round(l.k * w / step) * step), expiry: l.far ? farExp : c.expiry,
    lots: (l.n || 1) * lots, price: null, on: true }));
}

// ---------------- payoff ----------------
const dirOf = (s: Side) => (s === "BUY" ? 1 : -1);

/** Strategy P&L (₹) if the underlying is at S, `days` from now, with IV shifted by `ivShift` vol points.
 *  Legs already past their expiry are worth intrinsic. carry = annual forward premium over spot. */
export function pnlAt(legs: Priced[], S: number, days: number, units: number, carry = 0, ivShift = 0) {
  let t = 0;
  for (const l of legs) {
    const T = Math.max(0, l.T - days / 365);
    const v = price(S * (1 + carry * T), l.strike, T, Math.max(0.001, l.iv + ivShift / 100), l.opt);
    t += dirOf(l.side) * (v - l.entry) * l.lots * units;
  }
  return t;
}

export function netGreeks(legs: Priced[], F: number, units: number) {
  const g = { delta: 0, gamma: 0, theta: 0, vega: 0 };
  for (const l of legs) {
    const x = greeks(F, l.strike, l.T, l.iv, l.opt), q = dirOf(l.side) * l.lots * units;
    g.delta += x.delta * q; g.gamma += x.gamma * q; g.theta += x.theta * q; g.vega += x.vega * q;
  }
  return g;
}

export type Stats = { maxProfit: number; maxLoss: number; unlimitedProfit: boolean; unlimitedLoss: boolean; breakevens: number[];
  pop: number | null; net: number; rr: number | null };

/** Max profit/loss, breakevens and probability of profit on the first expiry. POP assumes a lognormal price with the ATM IV. */
export function stats(legs: Priced[], spot: number, units: number, carry: number, atmIv: number): Stats {
  const front = Math.min(...legs.map((l) => l.T));
  const days = front * 365;
  const f = (S: number) => pnlAt(legs, S, days, units, carry);
  const lo = spot * 0.3, hi = spot * 2.5, n = 1400;
  const xs: number[] = [];
  for (let i = 0; i <= n; i++) xs.push(lo + (hi - lo) * i / n);
  for (const l of legs) xs.push(l.strike);
  xs.sort((a, b) => a - b);
  const ys = xs.map(f);
  let maxP = -Infinity, maxL = Infinity;
  ys.forEach((y) => { maxP = Math.max(maxP, y); maxL = Math.min(maxL, y); });
  // P&L change per point of the underlying, per contract unit, far out on each side: ~0 when capped. Calendars'
  // far legs keep a sliver of carry out there, so only a slope worth 2% of a lot counts as unlimited.
  const slopeHi = (f(spot * 4) - f(spot * 3.5)) / (spot * 0.5 * units), slopeLo = (f(spot * 0.05) - f(spot * 0.1)) / (spot * 0.05 * units);
  const eps = 0.02;
  const unlimitedProfit = slopeHi > eps, unlimitedLoss = slopeHi < -eps;
  if (slopeLo > eps) maxP = Math.max(maxP, f(0.01));
  if (slopeLo < -eps) maxL = Math.min(maxL, f(0.01));
  const be: number[] = [];
  for (let i = 1; i < xs.length; i++) {
    const a = ys[i - 1], b = ys[i];
    if ((a < 0 && b >= 0) || (a > 0 && b <= 0)) {
      const x = xs[i - 1] + (xs[i] - xs[i - 1]) * (a / (a - b));
      if (!be.length || Math.abs(x - be[be.length - 1]) > spot * 1e-4) be.push(x);
    }
  }
  let pop: number | null = null;
  if (atmIv > 0 && front > 0) {
    const s = atmIv * Math.sqrt(front), mu = Math.log(spot * (1 + carry * front)) - s * s / 2;
    const P = (x: number) => cdf((Math.log(x) - mu) / s);
    pop = 0;
    for (let i = 1; i < xs.length; i++) if ((ys[i - 1] + ys[i]) / 2 > 0) pop += P(xs[i]) - P(xs[i - 1]);
    if (ys[0] > 0) pop += P(xs[0]);
    if (ys[ys.length - 1] > 0) pop += 1 - P(xs[xs.length - 1]);
  }
  const net = legs.reduce((t, l) => t - dirOf(l.side) * l.entry * l.lots * units, 0);
  const rr = !unlimitedProfit && !unlimitedLoss && maxL < 0 && maxP > 0 ? maxP / -maxL : null;
  return { maxProfit: maxP, maxLoss: maxL, unlimitedProfit, unlimitedLoss, breakevens: be, pop, net, rr };
}
