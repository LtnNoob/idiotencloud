// OIDC Back-Channel-Logout für den Client idiotencloud-web: Keycloak meldet hier beendete SSO-Sitzungen (z. B. Abmelden in
// OpenCloud). Die Oberfläche reicht das signierte Logout-Token unverändert an die Graph weiter
// (POST /internal/v1/backchannel-logout); die Graph prüft es (Signatur, iss, aud, iat, events, jti), entfernt die Sitzungen
// und lehnt ab sofort die Access-Tokens dieser Sitzung ab -> die nächste Anfrage der Oberfläche bekommt 401 und schickt
// den Benutzer zur Anmeldung (lib/graph.ts); Keycloak hat keine Sitzung mehr, also Anmeldemaske. Das Auffrischen des
// Cookies scheitert ohnehin (Refresh-Token tot). So bleibt die Graph intern; Keycloak braucht nur die öffentliche Adresse
// der Oberfläche.
// In Keycloak (Client idiotencloud-web): Backchannel logout URL = https://<oberfläche>/api/auth/backchannel-logout,
// "Backchannel logout session required" = an. Greppbar im Log: "[back-channel-logout]".
import { serverConfig } from "@/lib/server/config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX = 64 * 1024;
const answer = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "cache-control": "no-store", ...(body === undefined ? {} : { "content-type": "application/json" }) },
  });

export async function POST(req: Request) {
  const ct = req.headers.get("content-type") ?? "";
  if (!/application\/x-www-form-urlencoded/i.test(ct)) return answer(400, { error: "invalid_request", error_description: "logout_token fehlt." });
  if (Number(req.headers.get("content-length") ?? 0) > MAX) return answer(400, { error: "invalid_request", error_description: "Anfrage zu gross." });
  const body = await req.text();
  if (body.length > MAX) return answer(400, { error: "invalid_request", error_description: "Anfrage zu gross." });
  let res: Response;
  try {
    res = await fetch(`${serverConfig.graphUrl}/internal/v1/backchannel-logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    console.warn("[back-channel-logout] Graph nicht erreichbar:", (e as Error).message);
    // 5xx: Keycloak protokolliert das Scheitern (die SSO-Sitzung ist bei Keycloak trotzdem beendet)
    return answer(502, { error: "temporarily_unavailable", error_description: "Die IdiotenCloud Graph ist nicht erreichbar." });
  }
  const text = await res.text().catch(() => "");
  if (res.ok) console.info("[back-channel-logout] angenommen");
  else console.warn(`[back-channel-logout] abgelehnt: HTTP ${res.status}`);
  return new Response(text || null, {
    status: res.status,
    headers: { "cache-control": "no-store", ...(text ? { "content-type": res.headers.get("content-type") ?? "application/json" } : {}) },
  });
}
