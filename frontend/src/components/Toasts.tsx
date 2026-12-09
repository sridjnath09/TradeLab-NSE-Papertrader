import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import clsx from "clsx";
import { useUI } from "../lib/ui";

export function Toasts() {
  const { toasts, dismiss } = useUI();
  return (
    <div className="pointer-events-none fixed bottom-20 right-3 z-[60] flex w-[min(380px,calc(100vw-24px))] flex-col gap-2 lg:bottom-4">
      {toasts.map((t) => {
        const Icon = t.kind === "profit" ? CheckCircle2 : t.kind === "loss" || t.kind === "error" ? XCircle : Info;
        return (
          <div key={t.id} className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-3 text-sm shadow-pop animate-rise">
            <Icon size={18} className={clsx("mt-px shrink-0", t.kind === "profit" ? "text-up" : t.kind === "loss" || t.kind === "error" ? "text-down" : "text-accent")} />
            <div className="flex-1">{t.text}</div>
            <button className="text-faint hover:text-ink" onClick={() => dismiss(t.id)}><X size={15} /></button>
          </div>
        );
      })}
    </div>
  );
}
