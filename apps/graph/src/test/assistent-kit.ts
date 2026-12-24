// Gemeinsame Attrappen für die Tests von MCP-Server und Assistent: Keycloak (SSO-Sitzungen, Token-Endpunkt, Widerruf),
// Anmeldung über unsignierte Test-Tokens (setAuthOverride), Mail-Attrappe je Benutzer.
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
process.env.LOG_LEVEL = "silent";

const { setAuthOverride } = await import("../auth.js");
const { Unauthorized } = await import("../errors.js");
const { Vault } = await import("../lib/vault.js");
const { UserSessions, SESSION_NS, setUserSessions } = await import("../lib/sessions.js");
const { setMailTestHooks } = await import("../mail/context.js");
const { FakeMailBackend } = await import("../mail/fake.js");
const { SieveSettingsStore, MemorySieveClient } = await import("../mail/sieve.js");
type Caller = import("../auth.js").Caller;

export const ISS = process.env.OIDC_ISSUER;
export const VAULT_KEY = randomBytes(32).toString("base64");
export const A = "aaaaaaaa-0000-0000-0000-00000000000a";
export const B = "bbbbbbbb-0000-0000-0000-00000000000b";
export const APP = "cccccccc-0000-0000-0000-00000000000c";

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
export const jwt = (p: Record<string, unknown>) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64(p)}.unterschrift`;
export const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString()) as Record<string, unknown>;

export const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
export const log = (msg: string, extra?: Record<string, unknown>) => { logs.push({ msg, extra }); };

/** Keycloak-Attrappe: SSO-Sitzungen je sid, Refresh beim Token-Endpunkt, Widerruf beendet die Sitzung. */
export function fakeRealm() {
  const sessions = new Map<string, { sub: string; alive: boolean }>();
  let n = 0;
  let refreshes = 0;
  const access = (sub: string, sid: string) => jwt({ sub, sid, azp: "idiotencloud-web", aud: ["idiotencloud-graph"], typ: "Bearer", exp: Math.floor(Date.now() / 1000) + 300, preferred_username: sub === A ? "graph-test" : "anna", email: sub === A ? "graph-test@wolke.example" : "anna@wolke.example", n: ++n });
  const refresh = (sub: string, sid: string) => jwt({ sub, sid, azp: "idiotencloud-web", typ: "Refresh", exp: Math.floor(Date.now() / 1000) + 1800, n: ++n });
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const p = new URLSearchParams(String(init?.body ?? ""));
    if (url.endsWith("/token")) {
      const c = claims(p.get("refresh_token")!);
      const s = sessions.get(String(c.sid));
      if (!s || !s.alive) return Response.json({ error: "invalid_grant", error_description: "Session not active" }, { status: 400 });
      refreshes++;
      return Response.json({ access_token: access(s.sub, String(c.sid)), refresh_token: refresh(s.sub, String(c.sid)), expires_in: 300, refresh_expires_in: 1800 });
    }
    if (url.endsWith("/revoke")) {
      const s = sessions.get(String(claims(p.get("token")!).sid));
      if (s) s.alive = false;
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
  /** Neue Anmeldung (ein Gerät) */
  const login = (sub: string) => {
    const sid = randomUUID();
    sessions.set(sid, { sub, alive: true });
    return { sid, access: access(sub, sid), refresh: refresh(sub, sid) };
  };
  return { sessions, fetch, login, get refreshes() { return refreshes; } };
}

/** Anmeldung aus dem (unsignierten) Test-Token; "app:<rollen>" = Anwendung. */
export function installAuth() {
  setAuthOverride(async (req: FastifyRequest): Promise<Caller> => {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) throw Unauthorized("auth.tokenEmpty");
    const t = h.slice(7);
    if (t.startsWith("app:")) {
      return { id: APP, username: "service-account-app", groups: [], scopes: [], token: t, claims: { sub: APP, client_id: "app" }, app: { clientId: "app", roles: t.slice(4).split(",") } };
    }
    let c: Record<string, unknown>;
    try { c = claims(t); } catch { throw Unauthorized(); }
    if (typeof c.exp === "number" && c.exp * 1000 < Date.now()) throw Unauthorized();
    return { id: String(c.sub), username: String(c.preferred_username ?? c.sub), email: c.email as string, name: c.sub === A ? "Graph Test" : "Anna", groups: [], scopes: [], token: t, claims: c };
  });
}

/** Mail-Attrappe je Benutzer (Postfächer sind getrennt). */
export const mailboxes = new Map<string, InstanceType<typeof FakeMailBackend>>();
export function installMail() {
  const sieve = new MemorySieveClient();
  setMailTestHooks({
    backend: async (caller) => {
      let f = mailboxes.get(caller.id);
      if (!f) { f = new FakeMailBackend(caller.email ?? "x@wolke.example"); mailboxes.set(caller.id, f); }
      return f;
    },
    settings: async (caller) => new SieveSettingsStore(sieve, caller.email ?? "x@wolke.example"),
  });
}
export const mail = (n: number, subject: string, to = "graph-test@wolke.example") =>
  `From: Anna <anna@example.org>\nTo: ${to}\nSubject: ${subject}\nMessage-ID: <m${n}-${randomUUID()}@example.org>\nDate: Mon, 02 Nov 2026 10:0${n % 10}:00 +0000\nContent-Type: text/plain; charset=utf-8\n\nHallo ${n}\n`;

/** Benutzer-Sitzungen mit der Realm-Attrappe einrichten. */
export function installSessions(realm: ReturnType<typeof fakeRealm>, idleMs = 1800_000) {
  const s = new UserSessions({
    issuer: ISS!,
    audience: "idiotencloud-graph",
    clients: [{ id: "idiotencloud-web", secret: "web-secret" }],
    vault: new Vault(VAULT_KEY, SESSION_NS),
    fetch: realm.fetch,
    verify: async () => undefined,
    log,
    lockWaitMs: 500,
    idleMs,
  });
  setUserSessions(s);
  return s;
}

/** Caller-Objekt wie aus authenticate() für ein Access-Token. */
export const callerOf = (access: string): Caller => {
  const c = claims(access);
  return { id: String(c.sub), username: String(c.preferred_username), email: c.email as string, groups: [], scopes: [], token: access, claims: c };
};

/** JSON-RPC über MCP (Streamable HTTP) an app.inject; liefert das Ergebnis-Objekt. */
export async function mcpCall(app: { inject: Function }, token: string | undefined, method: string, params: unknown = {}) {
  const r = await (app.inject as (o: unknown) => Promise<{ statusCode: number; body: string; headers: Record<string, string> }>)({
    method: "POST",
    url: "/mcp",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  let body: any;
  const ct = String(r.headers["content-type"] ?? "");
  if (ct.includes("text/event-stream")) {
    const data = r.body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    body = data.length ? JSON.parse(data[data.length - 1]) : undefined;
  } else {
    try { body = JSON.parse(r.body); } catch { body = r.body; }
  }
  return { status: r.statusCode, body, raw: r.body, headers: r.headers };
}
