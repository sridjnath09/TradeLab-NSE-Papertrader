import { useState } from "react";
import { Loader2, Lock } from "lucide-react";
import { api } from "../lib/api";

export function Login({ onDone }: { onDone: () => void }) {
  const [u, setU] = useState("");
  const [p, setP] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr("");
    try { await api.post("/api/login", { username: u, password: p }); onDone(); }
    catch (x) { setErr((x as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="relative grid min-h-full place-items-center overflow-hidden p-4">
      <div className="pointer-events-none absolute -left-40 -top-40 h-[520px] w-[520px] rounded-full bg-accent/20 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-48 -right-40 h-[520px] w-[520px] rounded-full bg-up/10 blur-3xl" />
      <form onSubmit={submit} className="card relative w-full max-w-sm p-7 shadow-pop animate-rise">
        <img src="/tradelab-logo.svg" className="mb-5 h-16 w-16" alt="TradeLab" />
        <h1 className="text-xl font-bold tracking-tight">Welcome back to TradeLab</h1>
        <p className="mb-6 text-sm text-muted">Sign in to your paper trading desk.</p>
        <label className="label" htmlFor="u">Username</label>
        <input id="u" className="input mb-3" autoComplete="username" value={u} onChange={(e) => setU(e.target.value)} autoFocus />
        <label className="label" htmlFor="p">Password</label>
        <input id="p" className="input mb-4" type="password" autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} />
        {err && <div className="mb-3 rounded-lg bg-down/10 px-3 py-2 text-sm text-down">{err}</div>}
        <button className="btn-buy w-full py-2.5" disabled={busy || !u || !p}>{busy ? <Loader2 size={16} className="animate-spin" /> : <Lock size={15} />}Sign in</button>
        <p className="mt-4 text-center text-[11px] text-faint">You stay signed in until 4:00 am each day.</p>
      </form>
    </div>
  );
}
