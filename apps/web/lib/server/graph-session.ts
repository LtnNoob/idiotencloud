// Sitzungen der Graph (nur solange der Benutzer angemeldet ist, je Gerät):
//  - nach der Anmeldung das Refresh-Token übergeben (POST /internal/v1/sessions)
//  - Abmelden dieses Geräts (DELETE /internal/v1/sessions/current, widerruft auch bei Keycloak)
//  - Geräte auflisten / überall abmelden (GET|DELETE /internal/v1/sessions/me)
// Interne Kennung im Kopf X-Graph-Internal-Secret. Fehler verhindern weder Anmelden noch Abmelden.
import "server-only";
import { serverConfig } from "./config";
import type { Session } from "./session";

function internalHeaders(at: string): Record<string, string> {
  const h: Record<string, string> = { authorization: `Bearer ${at}`, "content-type": "application/json" };
  if (serverConfig.internalSecret) h[serverConfig.internalHeader] = serverConfig.internalSecret;
  return h;
}

const call = (method: string, path: string, s: Session, body?: unknown) =>
  fetch(`${serverConfig.graphUrl}/internal/v1/sessions${path}`, {
    method,
    headers: internalHeaders(s.at),
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });

export async function registerGraphSession(s: Session): Promise<void> {
  if (!s.rt || serverConfig.authMode === "dev") return;
  try {
    const res = await call("POST", "", s, { refreshToken: s.rt });
    if (!res.ok) console.warn(`[sitzung] Übergabe an die Graph abgelehnt: HTTP ${res.status}`);
  } catch (e) {
    console.warn("[sitzung] Übergabe an die Graph fehlgeschlagen:", (e as Error).message);
  }
}

/** Abmelden dieses Geräts in der Graph (vor dem Keycloak-Logout). */
export async function signOutGraphSession(s: Session): Promise<void> {
  if (serverConfig.authMode === "dev") return;
  try {
    const res = await call("DELETE", "/current", s);
    if (!res.ok && res.status !== 404) console.warn(`[sitzung] Abmelden in der Graph: HTTP ${res.status}`);
  } catch (e) {
    console.warn("[sitzung] Abmelden in der Graph fehlgeschlagen:", (e as Error).message);
  }
}

export const listGraphSessions = (s: Session) => call("GET", "/me", s);
export const signOutEverywhere = (s: Session) => call("DELETE", "/me", s);
