// Token-Prüfung: Signatur (JWKS des Realms), Issuer, Audience, Ablauf.
// Kein Vertrauen in unsignierte Inhalte (Lehre aus dem alten caldav-proxy).
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { FastifyRequest } from "fastify";
import { config } from "./config.js";
import { GraphError, Unauthorized } from "./errors.js";
import { sessionEnded } from "./lib/sessions.js";

const jwks = createRemoteJWKSet(new URL(`${config.oidc.issuer}/protocol/openid-connect/certs`), {
  cacheMaxAge: 10 * 60 * 1000,
});
/** Schlüssel des Realms (JWKS), auch für Logout-Tokens des Back-Channel-Logouts */
export const realmKeys = jwks;

export interface Caller {
  /** Keycloak-Benutzer-ID (sub) */
  id: string;
  username: string;
  email?: string;
  name?: string;
  givenName?: string;
  familyName?: string;
  groups: string[];
  scopes: string[];
  token: string;
  claims: JWTPayload;
  /** Nur bei Anwendungen (client_credentials, kein Benutzer): Client und Rollen mit Graph-Namen (Mail.Read …) */
  app?: { clientId: string; roles: string[] };
}

/** Anwendungs-Token erkennen: Keycloak-Dienstkonto (client_id-Claim, Benutzer service-account-…). */
export function appOf(claims: JWTPayload & Record<string, unknown>): Caller["app"] {
  const user = String(claims.preferred_username ?? "");
  const clientId = (claims.client_id ?? claims.azp) as string | undefined;
  if (!clientId || !(user.startsWith("service-account-") || claims.client_id !== undefined)) return undefined;
  const ra = (claims.resource_access ?? {}) as Record<string, { roles?: unknown }>;
  const roles = ra[config.oidc.audience]?.roles;
  return { clientId, roles: Array.isArray(roles) ? roles.filter((r): r is string => typeof r === "string") : [] };
}

declare module "fastify" {
  interface FastifyRequest {
    caller?: Caller;
  }
}

// Für Tests: zentral austauschbare Anmeldung (alle Bereiche nutzen authenticate()).
let override: ((req: FastifyRequest) => Promise<Caller>) | undefined;
export function setAuthOverride(f: ((req: FastifyRequest) => Promise<Caller>) | undefined) {
  override = f;
}

/** Ist eine Test-Anmeldung gesetzt? (Der Berechtigungs-Hook prüft dann auch ohne Authorization-Kopf.) */
export const hasAuthOverride = () => override !== undefined;

/**
 * Token-Art (Claim typ, Keycloak: Bearer | Refresh | Offline | ID | Logout …): alles, was sich ausdrücklich als etwas
 * anderes als ein Zugriffstoken ausweist, wird abgelehnt. Fehlt der Claim, entscheidet weiter die Audience – eine
 * Positivprüfung (nur "Bearer"/"at+jwt") wäre für Keycloak-Einstellungen wie DPoP nicht belegt.
 */
const KEIN_ZUGRIFFSTOKEN = new Set(["refresh", "offline", "id", "logout", "serialized-id"]);
export const tokenTypeOk = (claims: Record<string, unknown>) =>
  typeof claims.typ !== "string" || !KEIN_ZUGRIFFSTOKEN.has(claims.typ.toLowerCase());

/** Access-Token prüfen (Signatur über JWKS, Issuer, Audience, Ablauf, Token-Art); wirft bei Fehlern. Auch für Tokens aus Benutzer-Sitzungen. */
export async function verifyAccessToken(token: string): Promise<JWTPayload & Record<string, unknown>> {
  const { payload } = await jwtVerify(token, jwks, { issuer: config.oidc.issuer, audience: config.oidc.audience, clockTolerance: 30 });
  if (!tokenTypeOk(payload as Record<string, unknown>)) throw new Error(`Token-Art ${String(payload.typ)} ist kein Zugriffstoken`);
  return payload as JWTPayload & Record<string, unknown>;
}

// ---------------------------------------------------------------- Bindung an den Client (azp)
// Jedes Benutzer-Token mit der Audience der Graph gilt für die gewöhnlichen Routen (Mail, Kalender, Dateien …) – auch
// das eines selbst registrierten MCP-Clients oder des Connectors für claude.ai; dafür sind sie da. Routen, die mehr
// können als das Postfach der Person (Befehle auf ihrem Rechner, Tunnel ins LAN, Zugangsdaten und Modell-Endpunkte des
// Assistenten, weitere Mailkonten, Verzeichnis schreiben), verlangen zusätzlich, dass das Token von einem vertrauten
// interaktiven Client ausgestellt wurde (Claim azp).
//   GRAPH_TRUSTED_CLIENTS   Komma-Liste von Client-IDs; ohne Angabe die Clients, die Sitzungen übergeben dürfen
//                           (WEB_OIDC_CLIENT_ID, dazu GRAPH_SESSION_EXTRA_CLIENT_ID, wenn gesetzt)

/** Vertraute interaktive Clients (bei jedem Aufruf gelesen, damit Tests die Liste setzen können). */
export function trustedClients(): Set<string> {
  const raw = (process.env.GRAPH_TRUSTED_CLIENTS ?? "").trim();
  const list = raw ? raw.split(",") : [config.sessions.webClientId, config.sessions.extraClientId];
  return new Set(list.map((s) => s.trim()).filter(Boolean));
}

/** Wurde das Token des Aufrufers von einem vertrauten interaktiven Client ausgestellt? */
export const fromTrustedClient = (c: Caller) => typeof c.claims?.azp === "string" && trustedClients().has(c.claims.azp);

/**
 * Für gefährliche Routen: Benutzer-Tokens nur von einem vertrauten interaktiven Client (sonst 403). Anwendungen
 * (client_credentials) sind nicht betroffen – was sie dürfen, regeln ihre Rollen (lib/permissions.ts) bzw. die Sperre
 * "nur delegiert" der jeweiligen Route.
 */
export function requireTrustedClient(c: Caller): void {
  if (c.app || fromTrustedClient(c)) return;
  throw new GraphError(403, "ErrorAccessDenied", "auth.clientNotTrusted");
}

export async function authenticate(req: FastifyRequest): Promise<Caller> {
  if (req.caller) return req.caller; // schon vom Berechtigungs-Hook geprüft
  if (override) {
    const c = await override(req);
    req.caller = c;
    return c;
  }
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) throw Unauthorized("auth.tokenEmpty");
  const token = h.slice(7).trim();
  let claims: JWTPayload & Record<string, unknown>;
  try {
    claims = await verifyAccessToken(token);
  } catch (e) {
    req.log.info({ grund: (e as Error).message }, "Token abgelehnt");
    throw Unauthorized();
  }
  if (!claims.sub) throw Unauthorized("auth.tokenNoSubject");
  // gemeinsames Abmelden: Tokens einer beendeten SSO-Sitzung gelten sofort nicht mehr (lib/sessions.ts)
  if (!appOf(claims) && (await sessionEnded(claims))) {
    req.log.info({ grund: "anmeldung beendet" }, "Token abgelehnt");
    throw Unauthorized("auth.sessionEnded");
  }
  const caller: Caller = {
    id: claims.sub,
    username: String(claims.preferred_username ?? claims.sub),
    email: claims.email as string | undefined,
    name: claims.name as string | undefined,
    givenName: claims.given_name as string | undefined,
    familyName: claims.family_name as string | undefined,
    groups: Array.isArray(claims.groups) ? (claims.groups as string[]) : [],
    scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
    token,
    claims,
    app: appOf(claims),
  };
  req.caller = caller;
  return caller;
}
