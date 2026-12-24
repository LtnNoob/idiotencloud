// BFF-Durchreiche: Browser -> /api/graph/v1.0/... -> IdiotenCloud Graph (mit dem Token aus der Sitzung).
// Körper und Antworten laufen als Datenstrom durch (Uploads/Downloads ohne Puffern).
import { cookies } from "next/headers";
import { serverConfig } from "@/lib/server/config";
import { needsRefresh, OidcError, refreshSession } from "@/lib/server/oidc";
import { clearSession, getSession, writeSession } from "@/lib/server/session";
import { resolveLocale } from "@/i18n/request";
import { allowedDestination, allowedPath } from "@/lib/server/graph-guard";

/** Pseudo-Sprachen (en-XA, ar-XB) sprechen gegenüber der Graph Englisch. */
const graphLanguage = (locale: string) => (/-X[AB]$/.test(locale) ? "en" : locale);

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FORWARD_REQ = ["accept", "content-type", "content-range", "content-length", "prefer", "if-match", "if-none-match", "range", "client-request-id", "consistencylevel"];
const FORWARD_RES = ["content-type", "content-length", "content-range", "content-disposition", "etag", "last-modified", "location", "retry-after", "request-id", "preference-applied", "accept-ranges", "cache-control"];

function graphError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message, innerError: { date: new Date().toISOString() } } }, { status });
}

/** Schreibende Anfragen nur vom eigenen Ursprung (zusätzlich zu SameSite=Lax). */
function sameOrigin(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.headers.get("origin");
  return !origin || serverConfig.appOrigins.includes(origin);
}

async function handle(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  if (!sameOrigin(req)) return graphError(403, "Authorization_RequestDenied", "Anfrage von fremdem Ursprung abgelehnt.");
  const { path } = await ctx.params;
  if (!allowedPath(path)) return graphError(404, "itemNotFound", "Nicht gefunden.");
  if (!allowedDestination(req, path)) return graphError(403, "Authorization_RequestDenied", "Diese Adresse lässt sich nicht einbetten.");
  let s = await getSession();
  if (!s) return graphError(401, "sessionExpired", "Nicht angemeldet.");
  const store = await cookies();
  if (serverConfig.authMode !== "dev" && needsRefresh(s)) {
    try {
      s = await refreshSession(s);
      writeSession(store, s);
    } catch (e) {
      if (e instanceof OidcError) {
        clearSession(store);
        return graphError(401, "sessionExpired", "Die Sitzung ist abgelaufen. Bitte neu anmelden.");
      }
      throw e;
    }
  }
  const src = new URL(req.url);
  // Segmente neu kodieren, Unter-Trennzeichen ($value, ('id'), :, @ …) aber lesbar lassen wie im Original-Pfad
  const seg = (p: string) => encodeURIComponent(p).replace(/%(24|21|27|28|29|2A|3A|40|2C|3B|3D)/gi, (m) => decodeURIComponent(m));
  const target = `${serverConfig.graphUrl}/${path.map(seg).join("/")}${src.search}`;
  const headers = new Headers();
  for (const h of FORWARD_REQ) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  if (serverConfig.authMode !== "dev") headers.set("authorization", `Bearer ${s.at}`);
  // Fehlertexte der Graph in der UI-Sprache (Graph-Standard ist Englisch); gilt auch für $batch
  headers.set("accept-language", graphLanguage(await resolveLocale()));
  const hasBody = !["GET", "HEAD"].includes(req.method);
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req.body : undefined,
      // Datenstrom weiterreichen statt puffern
      ...(hasBody ? { duplex: "half" } : {}),
      redirect: "manual",
      cache: "no-store",
      signal: req.signal,
    } as RequestInit);
  } catch (e) {
    if ((e as Error).name === "AbortError") return new Response(null, { status: 499 });
    console.error("Graph nicht erreichbar:", (e as Error).message);
    return graphError(502, "serviceNotAvailable", "Die IdiotenCloud Graph ist nicht erreichbar.");
  }
  const out = new Headers();
  for (const h of FORWARD_RES) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("x-content-type-options", "nosniff");
  // Fremde Inhalte (z. B. hochgeladene HTML-Dateien) dürfen auf diesem Ursprung nie Skripte ausführen
  out.set("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
  if (!out.has("cache-control")) out.set("cache-control", "private, no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
