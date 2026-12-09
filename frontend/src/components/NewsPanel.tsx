import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";

type News = { scope: "symbol" | "market"; items: { title: string; link: string; source: string; mood: string; age: string }[] };

/** Headlines: company news for a stock, market news otherwise. ▲/▼ = positive/negative wording in the headline. */
export function NewsPanel({ symbol, compact }: { symbol?: string; compact?: boolean }) {
  const { data, isLoading } = useQuery({ queryKey: ["news", symbol || ""], staleTime: 600_000, refetchInterval: 600_000,
    queryFn: () => api.get<News>(`/api/news${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ""}`) });
  const items = data?.items.slice(0, compact ? 8 : 40) || [];
  return (
    <div className={clsx("flex flex-col", !compact && "h-full")}>
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-muted">{data?.scope === "symbol" ? `News · ${symbol}` : "Market news"}</div>
        {isLoading && <Loader2 size={13} className="animate-spin text-faint" />}
      </div>
      <div className={clsx("divide-y divide-line/60", !compact && "scroll-thin min-h-0 flex-1 overflow-y-auto")}>
        {items.map((x) => (
          <a key={x.link} href={x.link} target="_blank" rel="noreferrer" className="group flex gap-2 px-4 py-2.5 hover:bg-raised">
            <span className={clsx("mt-0.5 text-[10px]", x.mood === "positive" ? "text-up" : x.mood === "negative" ? "text-down" : "text-faint")}>
              {x.mood === "positive" ? "▲" : x.mood === "negative" ? "▼" : "•"}</span>
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium leading-snug group-hover:text-accent">{x.title}</span>
              <span className="mt-0.5 flex items-center gap-1 text-[10.5px] text-faint">{x.source} · {x.age}<ExternalLink size={10} className="opacity-0 group-hover:opacity-100" /></span>
            </span>
          </a>
        ))}
        {!isLoading && !items.length && <div className="px-4 py-6 text-xs text-muted">No headlines right now.</div>}
      </div>
      {data?.scope === "market" && symbol && <div className="px-4 py-2 text-[10.5px] text-faint">No company news for indices and commodities, so these are market headlines.</div>}
    </div>
  );
}
