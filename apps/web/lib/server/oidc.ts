// OpenID Connect gegen Keycloak: Code-Flow mit PKCE (S256), vertraulicher Client, Refresh serverseitig.
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { serverConfig } from "./config";
import type { Session, SessionUser } from "./session";

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
  userinfo_endpoint?: string;
}

let discovery: { at: number; doc: Discovery } | undefined;

export async function getDiscovery(): Promise<Discovery> {
  if (discovery && Date.now() - discovery.at < 3600_000) return discovery.doc;
  const res = await fetch(`${serverConfig.issuer}/.well-known/openid-configuration`, { cache: "no-store" });
  if (!res.ok) throw new Error(`OIDC-Discovery fehlgeschlagen (HTTP ${res.status})`);
  discovery = { at: Date.now(), doc: (await res.json()) as Discovery };
  return discovery.doc;
}

const b64u = (b: Buffer) => b.toString("base64url");
export const randomToken = (n = 32) => b64u(randomBytes(n));
export const pkceChallenge = (verifier: string) => b64u(createHash("sha256").update(verifier).digest());

export function decodeJwt(token: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  refresh_expires_in?: number;
  error?: string;
  error_description?: string;
}

export class OidcError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** client "test": Testzugang (Password-Grant, nur mit WEB_TEST_LOGIN=1 auf der Entwicklungsinstanz). */
async function tokenRequest(params: Record<string, string>, client: "web" | "test" = "web"): Promise<TokenResponse> {
  const d = await getDiscovery();
  const cred = client === "test" ? { client_id: serverConfig.testClientId, client_secret: serverConfig.testClientSecret } : { client_id: serverConfig.clientId, client_secret: serverConfig.clientSecret };
  const body = new URLSearchParams({ ...params, ...cred });
  const res = await fetch(d.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    cache: "no-store",
  });
  const j = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !j.access_token) throw new OidcError(j.error ?? `http_${res.status}`, j.error_description ?? "Token-Anfrage fehlgeschlagen.");
  return j;
}

function userFrom(claims: Record<string, unknown>, prev?: SessionUser): SessionUser {
  const s = (k: string) => (typeof claims[k] === "string" ? (claims[k] as string) : undefined);
  const username = s("preferred_username") ?? prev?.username ?? "";
  return {
    sub: s("sub") ?? prev?.sub ?? "",
    name: s("name") ?? ([s("given_name"), s("family_name")].filter(Boolean).join(" ") || prev?.name || username),
    email: s("email") ?? prev?.email ?? "",
    username,
    locale: s("locale") ?? prev?.locale,
  };
}

function toSession(t: TokenResponse, prev?: Session, client?: "test"): Session {
  const now = Date.now();
  const claims = { ...decodeJwt(t.access_token), ...(t.id_token ? decodeJwt(t.id_token) : {}) };
  return {
    v: 1,
    at: t.access_token,
    rt: t.refresh_token ?? prev?.rt,
    exp: now + (t.expires_in ?? 300) * 1000,
    rexp: t.refresh_expires_in ? now + t.refresh_expires_in * 1000 : prev?.rexp,
    idt: t.id_token ?? prev?.idt,
    user: userFrom(claims, prev?.user),
    ...((client ?? prev?.cl) ? { cl: "test" as const } : {}),
  };
}

export async function exchangeCode(code: string, verifier: string, redirectUri: string, nonce: string): Promise<Session> {
  const t = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });
  if (t.id_token) {
    const c = decodeJwt(t.id_token);
    if (c.nonce !== nonce) throw new OidcError("invalid_nonce", "Anmeldung abgelehnt (Nonce stimmt nicht).");
    // Das Token kommt über TLS direkt vom Token-Endpunkt; Empfänger und Ablauf werden trotzdem geprüft
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!aud.includes(serverConfig.clientId) || typeof c.exp !== "number" || c.exp * 1000 < Date.now() - 60000) throw new OidcError("invalid_token", "Anmeldung abgelehnt (ID-Token passt nicht).");
  }
  return toSession(t);
}

/** Testzugang: Anmeldung per Password-Grant (nur Entwicklung, WEB_TEST_LOGIN=1). */
export async function passwordLogin(username: string, password: string): Promise<Session> {
  const t = await tokenRequest({ grant_type: "password", username, password, scope: `${serverConfig.scope.replace(/\boffline_access\b/, "").trim()} idiotencloud-graph` }, "test");
  return toSession(t, undefined, "test");
}

// Gleichzeitige Erneuerungen mit demselben Refresh-Token zusammenfassen (Keycloak kann Refresh-Tokens rotieren).
const inflight = new Map<string, { at: number; p: Promise<Session> }>();

export function refreshSession(s: Session): Promise<Session> {
  if (!s.rt) return Promise.reject(new OidcError("no_refresh_token", "Kein Refresh-Token."));
  const hit = inflight.get(s.rt);
  if (hit && Date.now() - hit.at < 30_000) return hit.p;
  const p = tokenRequest({ grant_type: "refresh_token", refresh_token: s.rt }, s.cl ?? "web").then((t) => toSession(t, s));
  inflight.set(s.rt, { at: Date.now(), p });
  p.catch(() => inflight.delete(s.rt!));
  for (const [k, v] of inflight) if (Date.now() - v.at > 60_000) inflight.delete(k);
  return p;
}

export function needsRefresh(s: Session) {
  return s.exp - Date.now() < 30_000;
}

/** Ursprung der Anfrage, wenn er erlaubt ist; sonst der erste erlaubte. */
export function originFor(req: Request): string {
  const allowed = serverConfig.appOrigins;
  const h = req.headers;
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto = h.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "");
  const o = host ? `${proto}://${host}` : undefined;
  return o && allowed.includes(o) ? o : allowed[0];
}
