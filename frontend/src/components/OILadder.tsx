import clsx from "clsx";
import { fmtOI } from "../lib/scan";

type Row = { strike: number; ce: number | null; ceChg: number | null; pe: number | null; peChg: number | null };

/** Strike ladder: puts (support) to the left, calls (resistance) to the right, highest strike on top. The solid bar is today's
 *  OI; the brighter tip is what was added today, the outlined tip what was unwound. Spot sits between its strikes. */
export function OILadder({ rows, spot, resistance, support }: { rows: Row[]; spot: number; resistance?: number; support?: number }) {
  const max = Math.max(1, ...rows.flatMap((r) => [Math.max(r.ce ?? 0, (r.ce ?? 0) - (r.ceChg ?? 0)), Math.max(r.pe ?? 0, (r.pe ?? 0) - (r.peChg ?? 0))]));
  const sorted = [...rows].sort((a, b) => b.strike - a.strike);
  const spotAt = sorted.findIndex((r) => r.strike < spot);
  // puts sit on the left (bars grow leftwards from the strike), calls on the right
  const bar = (oi: number | null, chg: number | null, side: "ce" | "pe") => {
    const left = side === "pe";
    const now = oi ?? 0, c = chg ?? 0, base = c > 0 ? now - c : now;
    const unwound = c < 0 ? -c : 0, added = c > 0 ? c : 0;
    const w = (x: number) => `${(100 * x) / max}%`;
    return (
      <div className={clsx("flex h-3.5 w-full", left && "flex-row-reverse")}>
        <span className={clsx("h-full shrink-0", left ? "rounded-l-sm" : "rounded-r-sm", side === "ce" ? "bg-down/45" : "bg-up/45")} style={{ width: w(base) }} />
        {added > 0 && <span className={clsx("h-full shrink-0", side === "ce" ? "bg-down" : "bg-up")} style={{ width: w(added) }} />}
        {unwound > 0 && <span className={clsx("h-full shrink-0 border border-dashed", side === "ce" ? "border-down/70" : "border-up/70")} style={{ width: w(unwound) }} />}
      </div>
    );
  };
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-4 text-[11px] text-muted">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm bg-up/45" />Put OI (support)</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm bg-down/45" />Call OI (resistance)</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 rounded-sm bg-faint" />added today</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 rounded-sm border border-dashed border-faint" />unwound today</span>
      </div>
      <div className="grid grid-cols-[1fr_auto_1fr] gap-x-2 text-[11.5px]">
        {sorted.map((r, i) => (
          <div key={r.strike} className="contents">
            {i === spotAt && (
              <div className="col-span-3 my-0.5 flex items-center gap-2 text-[10.5px] font-semibold text-accent">
                <span className="h-px flex-1 bg-accent/60" />spot {spot.toLocaleString("en-IN")}<span className="h-px flex-1 bg-accent/60" />
              </div>
            )}
            <div title={`Puts ${fmtOI(r.pe)} (${(r.peChg ?? 0) >= 0 ? "+" : ""}${fmtOI(r.peChg)} today)`}>{bar(r.pe, r.peChg, "pe")}</div>
            <div className={clsx("num w-16 text-center font-semibold", r.strike === resistance && "text-down", r.strike === support && "text-up")}>
              {r.strike.toLocaleString("en-IN")}{r.strike === resistance ? " R" : r.strike === support ? " S" : ""}
            </div>
            <div title={`Calls ${fmtOI(r.ce)} (${(r.ceChg ?? 0) >= 0 ? "+" : ""}${fmtOI(r.ceChg)} today)`}>{bar(r.ce, r.ceChg, "ce")}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
