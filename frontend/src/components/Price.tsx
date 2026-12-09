import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { pct, px, tone } from "../lib/format";

/** A live price that flashes green/red when it ticks. */
export function Price({ value, className }: { value?: number | null; className?: string }) {
  const prev = useRef(value);
  const [flash, setFlash] = useState<"" | "up" | "down">("");
  useEffect(() => {
    if (value != null && prev.current != null && value !== prev.current) {
      setFlash(value > prev.current ? "up" : "down");
      const t = window.setTimeout(() => setFlash(""), 900);
      prev.current = value;
      return () => window.clearTimeout(t);
    }
    prev.current = value;
  }, [value]);
  return (
    <span className={clsx("num rounded px-0.5 -mx-0.5", flash === "up" && "animate-flashUp", flash === "down" && "animate-flashDown", className)}>
      {px(value)}
    </span>
  );
}

export function Change({ pctValue, abs, className }: { pctValue?: number | null; abs?: number | null; className?: string }) {
  return (
    <span className={clsx("num", tone(pctValue), className)}>
      {abs != null && <>{abs > 0 ? "+" : abs < 0 ? "−" : ""}{px(Math.abs(abs))} </>}
      ({pct(pctValue)})
    </span>
  );
}
