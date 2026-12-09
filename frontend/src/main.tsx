import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import "./index.css";
import { api } from "./lib/api";
import { connect, disconnect } from "./lib/live";
import { Login } from "./pages/Login";
import { Shell } from "./components/Shell";

const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 2000 } } });

function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  useEffect(() => { api.get<{ authed: boolean }>("/api/me").then((r) => setAuthed(r.authed)).catch(() => setAuthed(false)); }, []);
  useEffect(() => {
    const f = () => { setAuthed(false); disconnect(); qc.clear(); };
    window.addEventListener("auth-expired", f);
    return () => window.removeEventListener("auth-expired", f);
  }, []);
  useEffect(() => { if (authed) connect(); }, [authed]);
  if (authed === null) return <div className="grid h-full place-items-center"><Loader2 className="animate-spin text-faint" /></div>;
  if (!authed) return <Login onDone={() => setAuthed(true)} />;
  return <Shell onLogout={async () => { await api.post("/api/logout"); disconnect(); qc.clear(); setAuthed(false); }} />;
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><QueryClientProvider client={qc}><App /></QueryClientProvider></React.StrictMode>,
);
