// POST /v1.0/$batch – JSON-Batching wie Microsoft Graph:
// bis 20 Anfragen, Ausführung parallel, außer dependsOn verlangt eine Reihenfolge;
// schlägt eine Abhängigkeit fehl, bekommt die abhängige Anfrage 424 (Failed Dependency).
// Sprache der Meldungen: Accept-Language der Teilanfrage, sonst die der äusseren Anfrage (wird weitergereicht).
import type { FastifyInstance } from "fastify";
import { BadRequest } from "../errors.js";
import { text, waehleSprache } from "../i18n/index.js";

interface BatchRequest {
  id: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  dependsOn?: string[];
}

interface BatchResponse {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export const MAX_BATCH = 20;

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
/**
 * Kopfzeilen, die eine Teilanfrage selbst setzen darf. Alles andere wird verworfen – vor allem Authorization (kommt
 * von der äusseren Anfrage), Cookie, Host, X-Forwarded-* und die internen Kennungen (X-Graph-Internal-Secret,
 * X-Graph-Inner): eine Teilanfrage darf sich nicht als interner Aufrufer ausgeben.
 */
const INNER_HEADERS = new Set([
  "accept", "accept-language", "content-type", "prefer", "if-match", "if-none-match", "consistencylevel", "content-range", "range",
]);
const INNER_BASE = "http://batch.invalid";

/**
 * Adresse einer Teilanfrage prüfen und vereinheitlichen (Pfad + Abfrage unter /v1.0/). app.inject normalisiert wie
 * ein Browser: Tabulator/Zeilenumbruch fallen weg, ".." und Backslash werden aufgelöst – damit erreichte
 * "/v1.0/../internal/v1/…" jeden Pfad des Prozesses und "$ba\tch" einen verschachtelten Batch. Deshalb hier ablehnen,
 * was sich beim Normalisieren ändern würde, und danach nur /v1.0/… (ohne $batch) zulassen.
 */
export function innerBatchUrl(raw: string): string {
  // Steuerzeichen (auch Tab/CR/LF), Leerraum am Rand, Backslash, Fragment
  if (/[\u0000-\u001f\u007f\\#]/.test(raw) || raw !== raw.trim()) throw BadRequest("request.invalidValue", { name: "url" });
  const p = raw.startsWith("/") ? raw : `/${raw}`;
  const full = p.startsWith("/v1.0/") ? p : `/v1.0${p}`;
  const path = full.split("?")[0];
  // kodierte Punkte/Schrägstriche/Backslashes (jede Schreibweise), leere Segmente, "." und ".."
  if (/%(2e|2f|5c)/i.test(path) || path.split("/").slice(1).some((s) => s === "" || s === "." || s === "..")) throw BadRequest("request.invalidValue", { name: "url" });
  let u: URL;
  try {
    u = new URL(full, INNER_BASE);
  } catch {
    throw BadRequest("request.invalidValue", { name: "url" });
  }
  if (u.origin !== INNER_BASE || !u.pathname.startsWith("/v1.0/")) throw BadRequest("request.invalidValue", { name: "url" });
  let decoded: string;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    throw BadRequest("request.invalidValue", { name: "url" });
  }
  if (decoded.replace(/\/+$/, "").toLowerCase() === "/v1.0/$batch") throw BadRequest("batch.nested");
  return u.pathname + u.search;
}

/** dependsOn darf keinen Kreis bilden (sonst wartet die Auflösung endlos auf sich selbst bzw. läuft in die Tiefe). */
function hasCycle(reqs: BatchRequest[]): boolean {
  const deps = new Map(reqs.map((r) => [r.id, r.dependsOn ?? []]));
  const state = new Map<string, 1 | 2>(); // 1 = in Arbeit, 2 = fertig
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const d of deps.get(id) ?? []) if (visit(d)) return true;
    state.set(id, 2);
    return false;
  };
  return reqs.some((r) => visit(r.id));
}

export async function batchRoutes(app: FastifyInstance) {
  app.post(
    "/v1.0/$batch",
    { schema: { summary: "Combine multiple requests in one call (JSON batching)", tags: ["General"], security: [{ bearer: [] }] } },
    async (req) => {
      const reqs = (req.body as { requests?: BatchRequest[] })?.requests;
      if (!Array.isArray(reqs) || reqs.length === 0) throw BadRequest("batch.requestsMissing");
      if (reqs.length > MAX_BATCH) throw BadRequest("batch.tooMany", { max: MAX_BATCH });
      const ids = new Set<string>();
      const urls = new Map<string, string>();
      for (const r of reqs) {
        if (!r || typeof r !== "object" || !["string", "number"].includes(typeof r.id) || typeof r.method !== "string" || typeof r.url !== "string" || !r.id || !r.method || !r.url)
          throw BadRequest("batch.fieldsMissing");
        if (ids.has(r.id)) throw BadRequest("batch.duplicateId", { id: r.id });
        if (!METHODS.has(r.method.toUpperCase())) throw BadRequest("request.invalidValue", { name: "method" });
        if (r.headers !== undefined && (typeof r.headers !== "object" || r.headers === null || Array.isArray(r.headers))) throw BadRequest("request.invalidValue", { name: "headers" });
        if (r.dependsOn !== undefined && (!Array.isArray(r.dependsOn) || r.dependsOn.some((d) => !["string", "number"].includes(typeof d)))) throw BadRequest("request.invalidValue", { name: "dependsOn" });
        urls.set(r.id, innerBatchUrl(r.url));
        ids.add(r.id);
      }
      for (const r of reqs) for (const d of r.dependsOn ?? []) if (!ids.has(d)) throw BadRequest("batch.unknownDependency", { id: d });
      if (hasCycle(reqs)) throw BadRequest("request.invalidValue", { name: "dependsOn" });

      const auth = req.headers.authorization;
      const outerLang = req.headers["accept-language"];
      /** Kopfzeile einer Teilanfrage ohne Rücksicht auf Gross-/Kleinschreibung */
      const header = (r: BatchRequest, name: string) => {
        const v = Object.entries(r.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
        return typeof v === "string" ? v : undefined;
      };
      /** nur erlaubte Kopfzeilen der Teilanfrage, nur Zeichenketten */
      const ownHeaders = (r: BatchRequest) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(r.headers ?? {})) if (INNER_HEADERS.has(k.toLowerCase()) && typeof v === "string") out[k.toLowerCase()] = v;
        return out;
      };
      const done = new Map<string, Promise<BatchResponse>>();
      const run = (r: BatchRequest): Promise<BatchResponse> => {
        if (done.has(r.id)) return done.get(r.id)!;
        const p = (async () => {
          const deps = await Promise.all((r.dependsOn ?? []).map((d) => run(reqs.find((x) => x.id === d)!)));
          if (deps.some((d) => d.status >= 400)) {
            const lang = waehleSprache(header(r, "accept-language") ?? outerLang);
            return { id: r.id, status: 424, body: { error: { code: "failedDependency", message: text(lang, "batch.failedDependency") } } };
          }
          const res = await app.inject({
            method: r.method.toUpperCase() as "GET",
            url: urls.get(r.id)!,
            // Drosselung und Protokoll sehen den echten Absender, nicht 127.0.0.1
            remoteAddress: req.ip,
            headers: {
              ...ownHeaders(r),
              ...(auth ? { authorization: auth } : {}),
              ...(outerLang && header(r, "accept-language") === undefined ? { "accept-language": outerLang } : {}),
              "content-type": header(r, "content-type") ?? "application/json",
            },
            payload: r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body),
          });
          let body: unknown = res.body;
          try { body = res.body ? JSON.parse(res.body) : undefined; } catch { /* kein JSON, Rohtext */ }
          const headers: Record<string, string> = {};
          for (const k of ["content-type", "location", "retry-after", "etag"]) if (res.headers[k]) headers[k] = String(res.headers[k]);
          return { id: r.id, status: res.statusCode, headers, body };
        })();
        done.set(r.id, p);
        return p;
      };
      const responses = await Promise.all(reqs.map(run));
      return { responses };
    },
  );
}
