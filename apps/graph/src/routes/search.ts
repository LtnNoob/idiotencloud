// POST /v1.0/search/query – Antwortform wie Microsoft Graph (searchResponse mit hitsContainers).
import type { FastifyInstance } from "fastify";
import { authenticate } from "../auth.js";
import { BadRequest } from "../errors.js";
import { searchProviders } from "../lib/search.js";

interface SearchRequest {
  entityTypes: string[];
  query: { queryString: string };
  from?: number;
  size?: number;
  fields?: string[];
}

/** Höchstzahl der Suchanfragen je Aufruf und der entityTypes je Suchanfrage */
export const MAX_REQUESTS = 10;
export const MAX_ENTITY_TYPES = 5;

export async function searchRoutes(app: FastifyInstance) {
  app.post(
    "/v1.0/search/query",
    { schema: { summary: "Search across mail, events, files and people", tags: ["Search"], security: [{ bearer: [] }] } },
    async (req) => {
      const caller = await authenticate(req);
      const requests = (req.body as { requests?: SearchRequest[] })?.requests;
      if (!Array.isArray(requests) || requests.length === 0) throw BadRequest("request.missing", { name: "requests" });
      // Auffächerung begrenzen: jede Anfrage × jeder entityType ist eine eigene Suche über Postfach, Kalender, Laufwerk
      if (requests.length > MAX_REQUESTS) throw BadRequest("request.tooMany", { max: MAX_REQUESTS, name: "requests" });
      for (const r of requests) {
        if (!r || typeof r !== "object") throw BadRequest("request.invalidValue", { name: "requests" });
        if (typeof r.query?.queryString !== "string" || !r.query.queryString) throw BadRequest("request.missing", { name: "query.queryString" });
        if (r.entityTypes !== undefined && (!Array.isArray(r.entityTypes) || r.entityTypes.some((t) => typeof t !== "string"))) throw BadRequest("request.invalidValue", { name: "entityTypes" });
        if ((r.entityTypes ?? []).length > MAX_ENTITY_TYPES) throw BadRequest("request.tooMany", { max: MAX_ENTITY_TYPES, name: "entityTypes" });
        for (const k of ["from", "size"] as const) if (r[k] !== undefined && (!Number.isInteger(r[k]) || (r[k] as number) < 0)) throw BadRequest("request.invalidValue", { name: k });
      }
      const value = await Promise.all(
        requests.map(async (r) => {
          const from = r.from ?? 0;
          const size = Math.min(r.size ?? 25, 500);
          const containers = await Promise.all(
            [...new Set(r.entityTypes ?? [])].map(async (t) => {
              const ps = searchProviders(t);
              const results = await Promise.all(ps.map((p) => p.search(caller, r.query.queryString, { from, size, fields: r.fields }, req).catch((e) => {
                req.log.warn({ err: e, entityType: t }, "Suchanbieter fehlgeschlagen");
                return { hits: [], total: 0, moreResultsAvailable: false };
              })));
              return {
                hits: results.flatMap((x) => x.hits).slice(0, size),
                total: results.reduce((s, x) => s + x.total, 0),
                moreResultsAvailable: results.some((x) => x.moreResultsAvailable),
              };
            }),
          );
          return { searchTerms: r.query.queryString.split(/\s+/).filter(Boolean), hitsContainers: containers };
        }),
      );
      return { "@odata.context": "$metadata#Collection(microsoft.graph.searchResponse)", value };
    },
  );
}
