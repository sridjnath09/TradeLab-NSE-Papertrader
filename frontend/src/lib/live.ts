// Live prices: one WebSocket to the backend, which streams every subscribed instrument (Upstox feed underneath).
// Components subscribe with useLive([...keys]); the union of all keys is sent to the server.
import { create } from "zustand";
import { useEffect } from "react";
import type { EventMsg, Quote } from "./types";

type S = { quotes: Record<string, Quote>; connected: boolean; events: EventMsg[] };
export const useQuotes = create<S>(() => ({ quotes: {}, connected: false, events: [] }));

const refs = new Map<string, number>();
let sock: WebSocket | null = null;
let retry = 0;
let sendTimer: number | undefined;
const listeners = new Set<(e: EventMsg) => void>();

export const onEvent = (f: (e: EventMsg) => void) => { listeners.add(f); return () => { listeners.delete(f); }; };

function sendSubs() {
  window.clearTimeout(sendTimer);
  sendTimer = window.setTimeout(() => {
    if (sock?.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ sub: [...refs.keys()] }));
  }, 50);
}

export function connect() {
  if (sock && sock.readyState <= WebSocket.OPEN) return;
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
  sock = new WebSocket(url);
  sock.onopen = () => { retry = 0; useQuotes.setState({ connected: true }); sendSubs(); };
  sock.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.t === "q") useQuotes.setState((s) => ({ quotes: { ...s.quotes, ...msg.d } }));
    if (msg.t === "ev") {
      useQuotes.setState((s) => ({ events: [...msg.d.reverse(), ...s.events].slice(0, 100) }));
      msg.d.forEach((e: EventMsg) => listeners.forEach((f) => f(e)));
    }
  };
  sock.onclose = (e) => {
    useQuotes.setState({ connected: false });
    sock = null;
    if (e.code === 4401) { window.dispatchEvent(new Event("auth-expired")); return; }
    window.setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++));
  };
}

export function disconnect() { sock?.close(); sock = null; }

/** Keep these instruments streaming while the component is mounted. */
export function useLive(keys: (string | null | undefined)[]) {
  const sig = keys.filter(Boolean).sort().join(",");
  useEffect(() => {
    const ks = sig ? sig.split(",") : [];
    ks.forEach((k) => refs.set(k, (refs.get(k) || 0) + 1));
    sendSubs();
    return () => {
      ks.forEach((k) => { const n = (refs.get(k) || 1) - 1; if (n <= 0) refs.delete(k); else refs.set(k, n); });
      sendSubs();
    };
  }, [sig]);
}

export const useQuote = (key?: string | null) => useQuotes((s) => (key ? s.quotes[key] : undefined));
