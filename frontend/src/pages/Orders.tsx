import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import type { Order } from "../lib/types";
import { px } from "../lib/format";
import { Empty, SectionTitle } from "./Portfolio";

const STATUS: Record<string, string> = {
  FILLED: "bg-up/15 text-up", PENDING: "bg-warn/15 text-warn", REJECTED: "bg-down/15 text-down", CANCELLED: "bg-raised text-muted",
};

export function Orders() {
  const { data, isLoading } = useQuery({ queryKey: ["orders"], queryFn: () => api.get<Order[]>("/api/orders"), refetchInterval: 10_000 });
  if (isLoading) return <div className="grid h-64 place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  const rows = data || [];
  return (
    <div className="mx-auto max-w-6xl p-4 lg:p-6">
      <SectionTitle title="Order book" count={rows.length} />
      {!rows.length ? <Empty text="No orders yet." /> : (
        <div className="card divide-y divide-line/70 overflow-hidden">
          {rows.map((o) => (
            <div key={o.id} className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-0.5 px-4 py-3 text-sm md:grid-cols-[130px_70px_1fr_120px_110px_90px]">
              <span className="num text-xs text-muted md:order-none">{new Date(o.created_at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
              <span className={clsx("chip w-fit", o.side === "BUY" ? "bg-buy/15 text-buy" : "bg-sell/15 text-sell")}>{o.side}</span>
              <span className="col-span-3 min-w-0 truncate font-semibold md:col-span-1">{o.symbol}
                <span className="ml-2 text-[11px] font-normal text-muted">{o.product === "MIS" ? "Intraday" : o.product === "CNC" ? "Delivery" : "Carry"} · {o.order_type.toLowerCase()}</span>
                {o.note && o.status !== "FILLED" && <div className="truncate text-[11px] font-normal text-muted">{o.note}</div>}
                {o.note && o.status === "FILLED" && ["SL", "TARGET", "MANUAL", "SQUARE-OFF", "BREAKEVEN", "EXPIRED"].includes(o.note) && <span className="ml-2 text-[11px] font-normal text-faint">exit · {o.note.toLowerCase()}</span>}
              </span>
              <span className="num text-right text-muted">{o.qty} @ {px(o.fill_price ?? o.limit_price)}</span>
              <span className="text-right text-[11px] text-faint">{o.source === "web" ? "" : o.source}</span>
              <span className={clsx("chip w-fit justify-self-end", STATUS[o.status] || "bg-raised text-muted")}>{o.status}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
