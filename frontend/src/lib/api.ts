// Thin JSON client for the Python backend. Errors carry the server's message ("detail").
export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method, credentials: "include",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && url !== "/api/login") window.dispatchEvent(new Event("auth-expired"));
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(r.status, (data && (data.detail || data.message)) || r.statusText);
  return data as T;
}

export const api = {
  get: <T,>(url: string) => call<T>("GET", url),
  post: <T,>(url: string, body?: unknown) => call<T>("POST", url, body ?? {}),
  put: <T,>(url: string, body?: unknown) => call<T>("PUT", url, body),
  patch: <T,>(url: string, body?: unknown) => call<T>("PATCH", url, body),
  del: <T,>(url: string) => call<T>("DELETE", url),
};
