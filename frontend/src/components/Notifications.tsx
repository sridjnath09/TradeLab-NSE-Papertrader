import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, CheckCheck, CheckCircle2, Info, Loader2, XCircle, Zap } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { onEvent } from "../lib/live";
import { type Seg, useScanUI } from "../lib/scan";
import { type Route, useRoute } from "../lib/ui";

type Note = { id: number; at: string; text: string; kind: "info" | "profit" | "loss"; link: string | null; read: boolean };
type Page = { items: Note[]; has_more: boolean; unread: number; unseen: number };
const PAGE = 30;

/** Facebook-style bell: the badge counts what arrived since you last opened it; items stay highlighted until clicked. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const qc = useQueryClient();
  const box = useRef<HTMLDivElement>(null);
  const [, go] = useRoute();
  const openOptions = useScanUI((s) => s.openOptions);
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading } = useInfiniteQuery({
    queryKey: ["notes", unreadOnly], initialPageParam: 0,
    queryFn: ({ pageParam }) => api.get<Page>(`/api/notifications?limit=${PAGE}${pageParam ? `&before=${pageParam}` : ""}${unreadOnly ? "&unread=true" : ""}`),
    getNextPageParam: (last) => (last.has_more ? last.items[last.items.length - 1].id : undefined),
    refetchInterval: 60_000,
  });
  const first = data?.pages[0];
  const items = data?.pages.flatMap((p) => p.items) || [];
  const refresh = () => qc.invalidateQueries({ queryKey: ["notes"] });

  useEffect(() => onEvent(() => { refresh(); }), []);                // a new fill / alert: badge and list update at once
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && first?.unseen) api.post("/api/notifications/seen", {}).then(refresh);
  };
  const markAll = () => api.post("/api/notifications/read", {}).then(refresh);
  const click = (n: Note) => {
    if (!n.read) api.post("/api/notifications/read", { id: n.id }).then(refresh);
    setOpen(false);
    follow(n.link);
  };
  const follow = (link: string | null) => {
    if (!link) return;
    const [route, tab, seg, ...sym] = link.split(":");
    if (route === "scanner" && tab && seg) { openOptions(sym.join(":"), seg as Seg, tab); go("scanner"); return; }
    if (route === "strategy") { try { localStorage.setItem("stratMode", "mine"); } catch { /* private mode */ } window.dispatchEvent(new CustomEvent("strat-mode", { detail: "mine" })); }
    go(route as Route);
  };

  const today = new Date().toDateString();
  const groups: [string, Note[]][] = [["Today", items.filter((n) => new Date(n.at).toDateString() === today)],
    ["Earlier", items.filter((n) => new Date(n.at).toDateString() !== today)]];
  const badge = first?.unseen || 0;

  return (
    <div className="relative" ref={box}>
      <button className={clsx("btn-ghost relative p-2", open && "bg-raised text-ink")} title="Notifications" aria-label={`Notifications${badge ? `, ${badge} new` : ""}`} onClick={toggle}>
        <Bell size={17} />
        {badge > 0 && <span className="num absolute -right-0.5 -top-0.5 grid h-[17px] min-w-[17px] place-items-center rounded-full bg-[#7F1D24] px-1 text-[10px] font-bold leading-none text-[#F8F0DE] ring-2 ring-surface">
          {badge > 9 ? "9+" : badge}</span>}
      </button>
      {open && (
        <div className="app-tokens text-ink fixed inset-x-2 top-[calc(3.5rem+env(safe-area-inset-top))] z-50 flex max-h-[75vh] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-pop sm:absolute sm:inset-x-auto sm:right-0 sm:top-11 sm:w-[390px]">
          <div className="flex items-center justify-between px-4 pb-2 pt-3">
            <span className="text-lg font-bold">Notifications</span>
            <button className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-accent hover:bg-raised disabled:text-faint disabled:hover:bg-transparent"
              disabled={!first?.unread} onClick={markAll}><CheckCheck size={14} />Mark all as read</button>
          </div>
          <div className="flex gap-1 px-3 pb-2">
            {[false, true].map((u) => (
              <button key={String(u)} onClick={() => setUnreadOnly(u)}
                className={clsx("rounded-full px-3 py-1 text-[13px] font-semibold transition", unreadOnly === u ? "bg-accent/15 text-accent" : "text-muted hover:bg-raised")}>
                {u ? `Unread${first?.unread ? ` (${first.unread})` : ""}` : "All"}</button>))}
          </div>
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-2">
            {isLoading ? <div className="grid h-24 place-items-center"><Loader2 size={18} className="animate-spin text-faint" /></div>
              : !items.length ? <div className="px-4 py-10 text-center text-sm text-muted">{unreadOnly ? "You're all caught up." : "No notifications yet. Fills, stop-losses, targets and breakout alerts will show up here."}</div>
              : groups.map(([g, list]) => list.length > 0 && (
                <div key={g}>
                  <div className="px-4 pb-1 pt-2 text-[13px] font-semibold">{g}</div>
                  {list.map((n) => <Item key={n.id} n={n} onClick={() => click(n)} />)}
                </div>))}
            {hasNextPage && <button className="mx-3 mt-1 w-[calc(100%-24px)] rounded-lg bg-raised py-2 text-[13px] font-semibold hover:bg-line/60" onClick={() => fetchNextPage()}>
              {isFetchingNextPage ? "Loading…" : "See previous notifications"}</button>}
          </div>
        </div>
      )}
    </div>
  );
}

function Item({ n, onClick }: { n: Note; onClick: () => void }) {
  const alert = n.text.startsWith("⚡");
  const Icon = alert ? Zap : n.kind === "profit" ? CheckCircle2 : n.kind === "loss" ? XCircle : Info;
  const tint = alert ? "bg-warn/15 text-warn" : n.kind === "profit" ? "bg-up/15 text-up" : n.kind === "loss" ? "bg-down/15 text-down" : "bg-accent/15 text-accent";
  return (
    <button onClick={onClick} className={clsx("mx-1.5 flex w-[calc(100%-12px)] items-start gap-3 rounded-lg px-2.5 py-2 text-left transition hover:bg-raised", !n.read && "bg-accent/[0.06]")}>
      <span className={clsx("grid h-10 w-10 shrink-0 place-items-center rounded-full", tint)}><Icon size={19} /></span>
      <span className="min-w-0 flex-1">
        <span className={clsx("block text-[13px] leading-snug", n.read ? "text-muted" : "text-ink")}>{n.text.replace(/^⚡\s*/, "")}</span>
        <span className={clsx("mt-0.5 block text-[11.5px]", n.read ? "text-faint" : "font-semibold text-accent")}>{ago(n.at)}</span>
      </span>
      {!n.read && <span className="mt-4 h-2.5 w-2.5 shrink-0 rounded-full bg-accent" aria-label="unread" />}
    </button>
  );
}

function ago(iso: string) {
  const t = new Date(iso), s = (Date.now() - t.getTime()) / 1000;
  const hm = t.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (t.toDateString() === new Date().toDateString()) return `${Math.floor(s / 3600)}h ago · ${hm}`;
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (t.toDateString() === y.toDateString()) return `Yesterday at ${hm}`;
  return `${t.toLocaleDateString("en-IN", { day: "numeric", month: "short" })} at ${hm}`;
}
