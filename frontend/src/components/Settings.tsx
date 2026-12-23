import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import clsx from "clsx";
import { api } from "../lib/api";
import { type Brand, useBrand } from "../lib/brand";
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
        <HeaderSettings />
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

const MAX_IMAGE = 450 * 1024;

/** Personal header: logo, centre image and a word either side. Saved with the paper account, not in the code. */
function HeaderSettings() {
  const brand = useBrand();
  const qc = useQueryClient();
  const toast = useUI((s) => s.toast);
  const [draft, setDraft] = useState<Brand>(brand);
  useEffect(() => setDraft(brand), [brand]);
  const save = useMutation({ mutationFn: (b: Brand) => api.put<Brand>("/api/brand", b),
    onSuccess: (d) => { qc.setQueryData(["brand"], d); toast("Header saved"); },
    onError: (e: Error) => toast(e.message, "error") });
  const pick = (k: "logo" | "center") => (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (!f.type.startsWith("image/")) return toast("Choose an image file (PNG, JPG, SVG or WebP)", "error");
    if (f.size > MAX_IMAGE) return toast("That image is over 450 KB. Use a smaller one.", "error");
    const r = new FileReader();
    r.onload = () => setDraft((d) => ({ ...d, [k]: String(r.result) }));
    r.readAsDataURL(f);
  };
  const changed = JSON.stringify(draft) !== JSON.stringify(brand);
  const img = (k: "logo" | "center", label: string, hint: string) => (
    <div className="flex items-center gap-3">
      <div className="grid h-11 w-16 shrink-0 place-items-center overflow-hidden rounded-lg border border-line bg-raised">
        {draft[k] ? <img src={draft[k]} alt="" className="h-full w-full object-contain" /> : <span className="text-[10px] text-faint">{k === "logo" ? "Default" : "None"}</span>}
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold">{label}</div>
        <div className="text-[11px] text-muted">{hint}</div>
      </div>
      <label className="btn-ghost cursor-pointer whitespace-nowrap border border-line text-xs">Choose…
        <input id={`brand-${k}`} type="file" accept="image/*" className="sr-only" onChange={pick(k)} /></label>
      {draft[k] && <button className="btn-ghost text-xs text-muted" onClick={() => setDraft((d) => ({ ...d, [k]: undefined }))}>Remove</button>}
    </div>
  );
  return (
    <div className="mt-5 space-y-3 border-t border-line pt-4">
      <div>
        <div className="text-sm font-semibold">Header</div>
        <div className="text-xs text-muted">Your own logo, an image in the middle of the top bar, and a word on either side. Saved with your account.</div>
      </div>
      {img("logo", "Logo", "Square works best. Leave empty for the TradeLab logo.")}
      {img("center", "Centre image", "Shown in the middle of the top bar on wide screens and phones.")}
      <div className="grid grid-cols-2 gap-2">
        <input id="brand-left" className="input" maxLength={24} placeholder="Word on the left" value={draft.left ?? ""}
          onChange={(e) => setDraft((d) => ({ ...d, left: e.target.value }))} />
        <input id="brand-right" className="input" maxLength={24} placeholder="Word on the right" value={draft.right ?? ""}
          onChange={(e) => setDraft((d) => ({ ...d, right: e.target.value }))} />
      </div>
      <div className="flex justify-end gap-2">
        {changed && <button className="btn-ghost text-xs" onClick={() => setDraft(brand)}>Undo</button>}
        <button className="btn bg-accent text-xs text-white hover:brightness-110" disabled={!changed || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? "Saving…" : "Save header"}</button>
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
