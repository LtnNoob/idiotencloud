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

export async function batchRoutes(app: FastifyInstance) {
  app.post(
    "/v1.0/$batch",
    { schema: { summary: "Combine multiple requests in one call (JSON batching)", tags: ["General"], security: [{ bearer: [] }] } },
    async (req) => {
      const reqs = (req.body as { requests?: BatchRequest[] })?.requests;
      if (!Array.isArray(reqs) || reqs.length === 0) throw BadRequest("batch.requestsMissing");
      if (reqs.length > MAX_BATCH) throw BadRequest("batch.tooMany", { max: MAX_BATCH });
      const ids = new Set<string>();
      for (const r of reqs) {
        if (!r.id || !r.method || !r.url) throw BadRequest("batch.fieldsMissing");
        if (ids.has(r.id)) throw BadRequest("batch.duplicateId", { id: r.id });
        if (r.url.includes("$batch")) throw BadRequest("batch.nested");
        ids.add(r.id);
      }
      for (const r of reqs) for (const d of r.dependsOn ?? []) if (!ids.has(d)) throw BadRequest("batch.unknownDependency", { id: d });

      const auth = req.headers.authorization;
      const outerLang = req.headers["accept-language"];
      /** Kopfzeile einer Teilanfrage ohne Rücksicht auf Gross-/Kleinschreibung */
      const header = (r: BatchRequest, name: string) => Object.entries(r.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
      const done = new Map<string, Promise<BatchResponse>>();
      const run = (r: BatchRequest): Promise<BatchResponse> => {
        if (done.has(r.id)) return done.get(r.id)!;
        const p = (async () => {
          const deps = await Promise.all((r.dependsOn ?? []).map((d) => run(reqs.find((x) => x.id === d)!)));
          if (deps.some((d) => d.status >= 400)) {
            const lang = waehleSprache(header(r, "accept-language") ?? outerLang);
            return { id: r.id, status: 424, body: { error: { code: "failedDependency", message: text(lang, "batch.failedDependency") } } };
          }
          const url = r.url.startsWith("/") ? r.url : `/${r.url}`;
          const res = await app.inject({
            method: r.method.toUpperCase() as "GET",
            url: url.startsWith("/v1.0/") ? url : `/v1.0${url}`,
            headers: {
              ...(r.headers ?? {}),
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
