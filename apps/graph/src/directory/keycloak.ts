// Adapter zur Keycloak-Admin-REST-API (Realm idiotencloud, Benutzer/Gruppen föderiert aus dem AD).
// Dienstkonto-Token aus services().directory(); HTTP über runtime.http (injizierbar).
import { Upstream } from "../errors.js";
import type { DirectoryAccess } from "../lib/services.js";
import { http, upstreamError } from "../files/runtime.js";

export interface KcUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  createdTimestamp?: number;
  attributes?: Record<string, string[]>;
}
export interface KcGroup {
  id: string;
  name: string;
  path?: string;
  parentId?: string;
  description?: string;
  subGroupCount?: number;
  subGroups?: KcGroup[];
  attributes?: Record<string, string[]>;
}

export class Keycloak {
  private tokenP?: Promise<string>;
  constructor(readonly access: DirectoryAccess) {}

  async get<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}, allow404 = false): Promise<T | undefined> {
    const u = new URL(this.access.keycloakAdminUrl.replace(/\/$/, "") + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
    const token = await (this.tokenP ??= this.access.getServiceToken());
    const res = await http(u.toString(), { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    if (res.status === 404 && allow404) return undefined;
    // 401/403 betreffen das Dienstkonto der Graph, nicht den Aufrufer: als Störung melden, sonst hält die Oberfläche
    // die Sitzung für abgelaufen und schickt endlos zur Anmeldung (10.11.2026, Keycloak 26.8.2 ohne kc-admin-api)
    if (res.status === 401 || res.status === 403) throw Upstream("Keycloak", `Dienstkonto abgelehnt (HTTP ${res.status})`);
    if (!res.ok) throw await upstreamError("Keycloak", res);
    return (await res.json()) as T;
  }

  /** Alle Seiten einer Liste holen (first/max). */
  async all<T>(path: string, query: Record<string, string | number | boolean | undefined> = {}, pageSize = 500): Promise<T[]> {
    const out: T[] = [];
    for (let first = 0; ; first += pageSize) {
      const chunk = (await this.get<T[]>(path, { ...query, first, max: pageSize })) ?? [];
      out.push(...chunk);
      if (chunk.length < pageSize) return out;
    }
  }

  users(query: Record<string, string | number | boolean | undefined>) {
    return this.get<KcUser[]>("/users", { briefRepresentation: false, ...query }).then((x) => x ?? []);
  }
  usersCount(query: Record<string, string | number | boolean | undefined> = {}) {
    return this.get<number>("/users/count", query).then((x) => x ?? 0);
  }
  user(id: string) {
    return this.get<KcUser>(`/users/${encodeURIComponent(id)}`, {}, true);
  }
  userGroups(id: string) {
    return this.all<KcGroup>(`/users/${encodeURIComponent(id)}/groups`, { briefRepresentation: false });
  }
  group(id: string) {
    return this.get<KcGroup>(`/groups/${encodeURIComponent(id)}`, {}, true);
  }
  topGroups(search?: string) {
    return this.all<KcGroup>("/groups", { briefRepresentation: false, search });
  }
  /** Untergruppen: aus subGroups (ältere Keycloak) oder /children (ab 23). */
  async children(g: KcGroup): Promise<KcGroup[]> {
    if (g.subGroups && g.subGroups.length) return g.subGroups;
    if (g.subGroupCount === 0 || (g.subGroupCount === undefined && g.subGroups)) return [];
    return this.all<KcGroup>(`/groups/${encodeURIComponent(g.id)}/children`, { briefRepresentation: false });
  }
  groupMembers(id: string) {
    return this.all<KcUser>(`/groups/${encodeURIComponent(id)}/members`, { briefRepresentation: false });
  }
}
