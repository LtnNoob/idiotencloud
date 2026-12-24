// Suche über alles (POST /v1.0/search/query). Jeder Bereich meldet einen Anbieter für seine entityTypes an
// (message, event, driveItem, person, contact, todoTask …); die Suche fragt alle passenden parallel ab.
import type { FastifyRequest } from "fastify";
import type { Caller } from "../auth.js";

export interface SearchHit {
  hitId: string;
  rank?: number;
  summary?: string;
  resource: Record<string, unknown> & { "@odata.type": string };
}

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  moreResultsAvailable: boolean;
}

export interface SearchProvider {
  entityTypes: string[];
  search(caller: Caller, query: string, opts: { from: number; size: number; fields?: string[] }, req: FastifyRequest): Promise<SearchResult>;
}

const providers: SearchProvider[] = [];
export function registerSearchProvider(p: SearchProvider) {
  if (!providers.includes(p)) providers.push(p);
}
export function searchProviders(entityType: string) {
  return providers.filter((p) => p.entityTypes.includes(entityType));
}
export function resetSearchProviders() {
  providers.length = 0;
}
