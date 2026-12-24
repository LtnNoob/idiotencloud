// Gemeinsames für die Echt-Tests (gegen die laufende API auf dem Entwicklungsserver, nur Testidentität graph-test).
// Umgebung: GRAPH_BASE (z. B. http://127.0.0.1:8090), OIDC_ISSUER, GRAPH_TEST_*, GRAPH_APP_TEST_* aus der dev.env.
const E = process.env;
export const BASE = (E.GRAPH_BASE ?? "http://127.0.0.1:8090").replace(/\/$/, "");
export const ME = `${E.GRAPH_TEST_USER ?? "graph-test"}@wolke.example`;
/** Eindeutiger Name für Testdaten dieses Laufs (Aufräumen findet sie am Präfix). */
export const TAG = `igraph-real-${Date.now().toString(36)}`;

const tokens = new Map<string, { t: string; exp: number }>();
async function grant(key: string, form: Record<string, string>): Promise<string> {
  const c = tokens.get(key);
  if (c && c.exp - 30_000 > Date.now()) return c.t;
  const r = await fetch(`${E.OIDC_ISSUER}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  const b = (await r.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !b.access_token) throw new Error(`Token (${key}): HTTP ${r.status} ${b.error ?? ""}`);
  tokens.set(key, { t: b.access_token, exp: Date.now() + (b.expires_in ?? 60) * 1000 });
  return b.access_token;
}

/** Benutzer-Token (Passwort-Grant, Scope idiotencloud-graph). */
export const userToken = () =>
  grant("user", { grant_type: "password", client_id: E.GRAPH_TEST_CLIENT_ID!, client_secret: E.GRAPH_TEST_CLIENT_SECRET!, username: E.GRAPH_TEST_USER!, password: E.GRAPH_TEST_PASSWORD!, scope: "openid idiotencloud-graph" });
/** Anwendungs-Token (client_credentials des App-Test-Clients). */
export const appToken = () => grant("app", { grant_type: "client_credentials", client_id: E.GRAPH_APP_TEST_CLIENT_ID!, client_secret: E.GRAPH_APP_TEST_CLIENT_SECRET! });
export const hasApp = () => !!(E.GRAPH_APP_TEST_CLIENT_ID && E.GRAPH_APP_TEST_CLIENT_SECRET);

export interface Res<T = any> {
  status: number;
  headers: Headers;
  json: T;
  text: string;
}

/** Aufruf der API; token: "user" (Standard), "app", "none" oder ein Token. */
export async function api<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; raw?: Buffer | string; headers?: Record<string, string> } = {}): Promise<Res<T>> {
  const tk = opts.token === "none" ? undefined : opts.token === "app" ? await appToken() : opts.token && opts.token !== "user" ? opts.token : await userToken();
  const headers: Record<string, string> = { ...(tk ? { authorization: `Bearer ${tk}` } : {}), ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.raw !== undefined) body = opts.raw as unknown as BodyInit;
  else if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] ??= "application/json"; }
  const r = await fetch(path.startsWith("http") ? path : `${BASE}${path}`, { method, headers, body });
  const text = await r.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: r.status, headers: r.headers, json, text };
}

/** Kurzform für Fehlermeldungen in assert. */
export const why = (r: Res) => `HTTP ${r.status}: ${r.text.slice(0, 300)}`;

export const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** Wiederholt f, bis es einen Wert liefert (z. B. Mail im Posteingang). */
export async function eventually<T>(f: () => Promise<T | undefined>, ms = 60_000, step = 2000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v !== undefined) return v;
    if (Date.now() > end) return undefined;
    await sleep(step);
  }
}
