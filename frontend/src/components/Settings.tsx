import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { useUI } from "../lib/ui";

type S = { square_off: boolean; allow_off_hours: boolean };

export function Settings() {
  const { settings: open, setSettings, toast } = useUI();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["settings"], queryFn: () => api.get<S>("/api/settings"), enabled: open });
  const save = useMutation({ mutationFn: (b: Partial<S>) => api.put<S>("/api/settings", b), onSuccess: (d) => { qc.setQueryData(["settings"], d); qc.invalidateQueries({ queryKey: ["pad"] }); } });
  const [cap, setCap] = useState(1_000_000);
  const [sure, setSure] = useState(false);
  const reset = useMutation({ mutationFn: () => api.post("/api/account/reset", { capital: cap }),
    onSuccess: () => { qc.invalidateQueries(); toast(`Account reset to ₹${cap.toLocaleString("en-IN")}`); setSure(false); setSettings(false); },
    onError: (e: Error) => toast(e.message, "error") });
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4 backdrop-blur-[2px]" onClick={() => setSettings(false)}>
      <div className="card w-full max-w-md p-5 shadow-pop animate-rise" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between"><h2 className="text-base font-bold">Settings</h2><button className="btn-ghost p-1" onClick={() => setSettings(false)}><X size={18} /></button></div>
        <Toggle on={!!data?.square_off} onChange={(v) => save.mutate({ square_off: v })} title="Auto square-off intraday"
          sub="Close Intraday (MIS) positions at 15:15 for NSE/BSE and 15 minutes before MCX closes." />
        <Toggle on={!!data?.allow_off_hours} onChange={(v) => save.mutate({ allow_off_hours: v })} title="Allow orders outside market hours"
          sub="For testing only: fills use the last traded price, which may be stale." />
        <div className="mt-5 border-t border-line pt-4">
          <div className="text-sm font-semibold">Reset paper account</div>
          <div className="mb-2 text-xs text-muted">Deletes all positions, orders and history, and starts again with this capital.</div>
          <div className="flex gap-2">
            <input className="input" type="number" min={10000} step={100000} value={cap} onChange={(e) => setCap(Number(e.target.value))} />
            {sure
              ? <button className="btn-sell whitespace-nowrap" onClick={() => reset.mutate()}>Yes, reset</button>
              : <button className="btn-ghost whitespace-nowrap border border-line" onClick={() => setSure(true)}>Reset…</button>}
          </div>
        </div>
      </div>
    </div>
  );
}

function Toggle({ on, onChange, title, sub }: { on: boolean; onChange: (v: boolean) => void; title: string; sub: string }) {
  return (
    <button className="flex w-full items-start gap-3 py-2.5 text-left" onClick={() => onChange(!on)}>
      <span className={clsx("relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition", on ? "bg-accent" : "bg-line")}>
        <span className={clsx("absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all", on ? "left-[18px]" : "left-0.5")} />
      </span>
      <span><span className="block text-sm font-semibold">{title}</span><span className="block text-xs text-muted">{sub}</span></span>
    </button>
  );
}
