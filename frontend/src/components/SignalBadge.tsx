import clsx from "clsx";
import { signalTone } from "../lib/format";

const ARROW: Record<string, string> = { "Strong Buy": "▲▲", Buy: "▲", Neutral: "■", Sell: "▼", "Strong Sell": "▼▼", "—": "" };

export function SignalBadge({ signal, small }: { signal: string; small?: boolean }) {
  return (
    <span className={clsx("chip whitespace-nowrap", signalTone[signal] || signalTone["—"], small && "px-1 text-[10px]")}>
      {ARROW[signal] && <span className="text-[9px] leading-none">{ARROW[signal]}</span>}
      {signal}
    </span>
  );
}

/** Small arrow for tight rows (watchlist): ▲ green for Buy/Strong Buy, ▼ red for Sell, · grey for neutral. */
export function SignalArrow({ score, label }: { score?: number | null; label: string }) {
  const s = score == null ? null : score >= 15 ? 1 : score <= -15 ? -1 : 0;
  const strong = score != null && Math.abs(score) >= 45;
  return (
    <span title={`${label}: ${score == null ? "—" : score}`} className="inline-flex w-7 flex-col items-center leading-none">
      <span className={clsx("text-[11px]", s === 1 ? "text-up" : s === -1 ? "text-down" : "text-faint", strong && "font-black")}>
        {s === 1 ? (strong ? "▲▲" : "▲") : s === -1 ? (strong ? "▼▼" : "▼") : "•"}
      </span>
      <span className="mt-0.5 text-[9px] font-medium text-faint">{label}</span>
    </span>
  );
}
