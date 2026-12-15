import { Loader2, RefreshCw } from "lucide-react";

/** A background job's state as the API returns it (Swing / Futures picks). */
export type JobResp<T> = { result: T | null; asof: number | null; error: string | null; busy: boolean; progress: [number, number] };

export function JobLoading({ job, what }: { job?: JobResp<unknown>; what: string }) {
  const [a, b] = job?.progress || [0, 0];
  return (
    <div className="card flex flex-col items-center gap-3 px-4 py-14 text-center">
      <Loader2 className="animate-spin text-accent" />
      <div className="text-sm font-semibold">{what}…</div>
      {b > 0 && <div className="w-64"><div className="h-1.5 rounded-full bg-raised"><div className="h-full rounded-full bg-accent transition-all" style={{ width: `${(100 * a) / b}%` }} /></div>
        <div className="num mt-1 text-[11px] text-muted">{a} / {b}</div></div>}
      {job?.error && <div className="text-xs text-warn">{job.error}</div>}
      <div className="max-w-md text-xs text-muted">Runs in the background, so you can use other tabs meanwhile. Afterwards it refreshes on its own while markets are open.</div>
    </div>
  );
}

export function JobStamp({ job, onRefresh }: { job?: JobResp<unknown>; onRefresh: () => void }) {
  const at = job?.asof ? new Date(job.asof * 1000) : null;
  const t = at ? (at.toDateString() === new Date().toDateString() ? "" : at.toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) + ", ")
    + at.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "";
  return (
    <div className="ml-auto flex items-center gap-1 text-[11px] text-faint">
      {job?.busy ? `updating ${job.progress[0]}/${job.progress[1]}…` : t && `as of ${t}`}
      <button className="btn-ghost p-1.5" title="Refresh now" onClick={onRefresh}><RefreshCw size={14} className={job?.busy ? "animate-spin" : ""} /></button>
    </div>
  );
}
