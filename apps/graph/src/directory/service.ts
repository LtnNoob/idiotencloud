// Benutzer und Gruppen im Schema von Microsoft Graph, gelesen aus Keycloak.
import type { FastifyRequest } from "fastify";
import { config } from "../config.js";
import { BadRequest, GraphError } from "../errors.js";
import { page, parseOData, type FilterNode, type ODataQuery } from "../lib/odata.js";
import { services } from "../lib/services.js";
import { auth } from "../files/runtime.js";
import { Keycloak, type KcGroup, type KcUser } from "./keycloak.js";
import { managerOf, photoOf, profileFields, profileOf, profiles, reportsOf, type AdProfile } from "./profile.js";

type Obj = Record<string, unknown>;
const first = (a?: Record<string, string[]>, k?: string) => (k && a?.[k]?.[0]) || undefined;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ResourceNotFound = (id: string) => new GraphError(404, "Request_ResourceNotFound", "directory.resourceNotFound", { id });

export function mapUser(u: KcUser, p?: AdProfile): Obj {
  const name = [u.firstName, u.lastName].filter(Boolean).join(" ");
  return {
    id: u.id,
    displayName: first(u.attributes, "displayName") ?? first(p?.attrs, "displayName") ?? (name || u.username),
    givenName: u.firstName ?? null,
    surname: u.lastName ?? null,
    mail: u.email ?? null,
    userPrincipalName: u.email ?? u.username,
    onPremisesSamAccountName: first(u.attributes, "sAMAccountName") ?? p?.username ?? u.username,
    accountEnabled: u.enabled ?? true,
    createdDateTime: u.createdTimestamp ? new Date(u.createdTimestamp).toISOString() : null,
    // Profil aus dem AD (directory/profile.ts); ohne Quelle null bzw. leer
    ...profileFields(p, u),
  };
}

/** AD-Profil ohne Konto im Realm idiotencloud (noch nie angemeldet): Benutzer mit der AD-Objekt-ID als id. */
function mapProfileOnly(p: AdProfile): Obj {
  return {
    id: p.guid ?? p.id,
    displayName: first(p.attrs, "displayName") ?? p.username,
    givenName: null,
    surname: null,
    mail: null,
    userPrincipalName: p.username,
    onPremisesSamAccountName: p.username,
    accountEnabled: true,
    createdDateTime: null,
    ...profileFields(p),
  };
}

export function mapGroup(g: KcGroup): Obj {
  const mail = first(g.attributes, "mail") ?? null;
  return {
    id: g.id,
    displayName: g.name,
    description: g.description ?? first(g.attributes, "description") ?? null,
    mail,
    mailEnabled: !!mail,
    securityEnabled: true,
    groupTypes: [],
  };
}

const typed = (t: "user" | "group", o: Obj) => ({ "@odata.type": `#microsoft.graph.${t}`, ...o });

// ---------------------------------------------------------------- $filter / $search lokal auswerten

function evalFilter(n: FilterNode, o: Obj): boolean {
  switch (n.op) {
    case "and": return evalFilter(n.left, o) && evalFilter(n.right, o);
    case "or": return evalFilter(n.left, o) || evalFilter(n.right, o);
    case "not": return !evalFilter(n.expr, o);
    default: break; // Vergleiche: unten
  }
  if (!(n.field in o)) throw BadRequest("odata.filterFieldUnsupported", { field: n.field });
  const v = o[n.field];
  const s = (x: unknown) => (x === null || x === undefined ? "" : String(x).toLowerCase());
  switch (n.op) {
    case "eq": return typeof n.value === "string" ? s(v) === n.value.toLowerCase() : v === n.value;
    case "ne": return typeof n.value === "string" ? s(v) !== n.value.toLowerCase() : v !== n.value;
    case "startswith": return s(v).startsWith(n.value.toLowerCase());
    case "endswith": return s(v).endsWith(n.value.toLowerCase());
    case "contains": return s(v).includes(n.value.toLowerCase());
    default: throw BadRequest("odata.filterOperatorUnsupported", { op: n.op });
  }
}

/** $search wie Graph: "displayName:abc" (auch mehrere mit AND/OR) oder freier Begriff. */
function evalSearch(search: string, o: Obj): boolean {
  const ors = search.split(/\s+OR\s+/);
  return ors.some((part) =>
    part.split(/\s+AND\s+/).every((term) => {
      const t = term.trim().replace(/^"|"$/g, "");
      const m = /^(\w+):(.*)$/.exec(t);
      const needle = (m ? m[2] : t).toLowerCase();
      const fields = m ? [m[1]] : ["displayName", "mail", "userPrincipalName"];
      return fields.some((f) => String(o[f] ?? "").toLowerCase().includes(needle));
    }),
  );
}

/** Suchbegriff für Keycloak (search=) aus Filter/Suche, um die Menge vorab einzugrenzen. */
function narrowTerm(q: ODataQuery): string | undefined {
  if (q.search) {
    const m = /^(?:\w+:)?(.+?)(?:\s+(?:AND|OR)\s+.*)?$/.exec(q.search.replace(/"/g, ""));
    if (m && !/\s+OR\s+/.test(q.search)) return m[1];
    return undefined;
  }
  const leaf = (n: FilterNode): string | undefined => {
    if (n.op === "and") return leaf(n.left) ?? leaf(n.right);
    if ((n.op === "eq" || n.op === "startswith") && typeof n.value === "string" && ["mail", "displayName", "userPrincipalName", "givenName", "surname"].includes(n.field)) return n.value;
    return undefined;
  };
  return q.filter ? leaf(q.filter) : undefined;
}

function listResult(req: FastifyRequest, all: Obj[], q: ODataQuery, context: string) {
  let items = all;
  if (q.filter) items = items.filter((o) => evalFilter(q.filter!, o));
  if (q.search) items = items.filter((o) => evalSearch(q.search!, o));
  const top = q.top ?? 100;
  const slice = items.slice(q.skip, q.skip + top);
  return page({
    baseUrl: config.publicUrl.replace(/\/$/, "") + "/",
    path: req.url.split("?")[0].replace(/^\/+/, ""),
    items: slice,
    query: q,
    total: items.length,
    context,
    nextSkip: q.skip + top < items.length ? q.skip + top : null,
  });
}

// ---------------------------------------------------------------- Handler

async function kc(req: FastifyRequest) {
  const caller = await auth(req);
  const dir = await services().directory();
  return { caller, kc: new Keycloak(dir), dir };
}

export async function listUsers(req: FastifyRequest) {
  const { kc: k, dir } = await kc(req);
  const q = parseOData(req.query as Obj, 999);
  if (!q.filter && !q.search && !q.orderby) {
    const top = q.top ?? 100;
    const raw = await k.users({ first: q.skip, max: top + 1 });
    const idx = await profiles(dir, req.log);
    const items = raw.slice(0, top).map((u) => mapUser(u, profileOf(idx, u)));
    return page({
      baseUrl: config.publicUrl.replace(/\/$/, "") + "/",
      path: req.url.split("?")[0].replace(/^\/+/, ""),
      items,
      query: q,
      total: q.count ? await k.usersCount() : undefined,
      context: "$metadata#users",
      nextSkip: raw.length > top ? q.skip + top : null,
    });
  }
  const found = await k.all<KcUser>("/users", { briefRepresentation: false, search: narrowTerm(q) });
  const idx = await profiles(dir, req.log);
  const all = found.map((u) => mapUser(u, profileOf(idx, u)));
  if (q.orderby) all.sort((a, b) => { for (const o of q.orderby!) { const x = String(a[o.field] ?? ""), y = String(b[o.field] ?? ""); if (x !== y) return (x < y ? -1 : 1) * (o.desc ? -1 : 1); } return 0; });
  return listResult(req, all, q, "$metadata#users");
}

async function findUser(k: Keycloak, idOrUpn: string): Promise<KcUser> {
  if (UUID.test(idOrUpn)) {
    const u = await k.user(idOrUpn);
    if (u) return u;
    // objectGUID aus dem AD (z. B. Antwort von POST /users, bevor Keycloak das Konto kannte): Keycloak-Attribut LDAP_ID
    const byGuid = (await k.users({ q: `LDAP_ID:${idOrUpn}` })).find((x) => x.attributes?.LDAP_ID?.[0]?.toLowerCase() === idOrUpn.toLowerCase());
    if (byGuid) return byGuid;
  }
  if (UUID.test(idOrUpn)) {
    // AD-Objekt-ID wie sie der Broker "ad" am Benutzer ablegt
    const byAd = (await k.users({ q: `ad_object_guid:${idOrUpn}` })).find((x) => x.attributes?.ad_object_guid?.[0]?.toLowerCase() === idOrUpn.toLowerCase());
    if (byAd) return byAd;
  }
  const lc = idOrUpn.toLowerCase();
  const byMail = await k.users({ email: idOrUpn, exact: true });
  const hit = byMail.find((u) => u.email?.toLowerCase() === lc) ?? (await k.users({ username: idOrUpn, exact: true })).find((u) => u.username.toLowerCase() === lc);
  if (!hit) throw ResourceNotFound(idOrUpn);
  return hit;
}

export async function getUser(req: FastifyRequest, idOrUpn: string) {
  const { kc: k, dir } = await kc(req);
  const q = parseOData(req.query as Obj);
  const ku = await findUser(k, idOrUpn);
  const u = mapUser(ku, profileOf(await profiles(dir, req.log), ku));
  const out = { "@odata.context": "$metadata#users/$entity", ...u };
  if (!q.select) return out;
  const r: Obj = { "@odata.context": out["@odata.context"] };
  for (const f of ["id", ...q.select]) if (f in out) r[f] = (out as Obj)[f];
  return r;
}

/** Profil-Felder für /me (Benutzer aus dem Token); ohne Quelle oder bei Fehlern leer. */
export async function meProfile(req: FastifyRequest, userId: string): Promise<Obj> {
  try {
    const dir = await services().directory();
    if (!dir.profile) return profileFields(undefined);
    const ku = await new Keycloak(dir).user(userId);
    return ku ? profileFields(profileOf(await profiles(dir, req.log), ku), ku) : profileFields(undefined);
  } catch (e) {
    req.log.warn({ err: (e as Error).message }, "Profil: /me ohne AD-Profil");
    return profileFields(undefined);
  }
}

/** Benutzer (idiotencloud) zu AD-Profilen; wer noch kein Konto dort hat, erscheint mit der AD-Objekt-ID. */
async function usersForProfiles(k: Keycloak, ps: AdProfile[], idx: Awaited<ReturnType<typeof profiles>>): Promise<Obj[]> {
  if (!ps.length) return [];
  const all = await k.all<KcUser>("/users", { briefRepresentation: false });
  const byGuid = new Map(all.filter((u) => u.attributes?.ad_object_guid?.[0]).map((u) => [u.attributes!.ad_object_guid![0].toLowerCase(), u]));
  const byName = new Map(all.map((u) => [u.username.toLowerCase(), u]));
  return ps.map((p) => {
    const u = (p.guid && byGuid.get(p.guid.toLowerCase())) || byName.get(p.username.toLowerCase());
    return typed("user", u ? mapUser(u, profileOf(idx, u)) : mapProfileOnly(p));
  });
}

async function targetProfile(req: FastifyRequest, idOrUpn: string | "me") {
  const { caller, kc: k, dir } = await kc(req);
  const ku = idOrUpn === "me" ? await k.user(caller.id) : await findUser(k, idOrUpn);
  if (!ku) throw ResourceNotFound(idOrUpn === "me" ? caller.id : idOrUpn);
  const idx = await profiles(dir, req.log);
  return { k, ku, idx, p: profileOf(idx, ku) };
}

/** GET /users/{id}/manager wie Graph: der Vorgesetzte als user, sonst 404. */
export async function getManager(req: FastifyRequest, idOrUpn: string | "me") {
  const { k, idx, p } = await targetProfile(req, idOrUpn);
  const m = managerOf(idx, p);
  if (!m) throw new GraphError(404, "Request_ResourceNotFound", "directory.managerNotFound");
  const [u] = await usersForProfiles(k, [m], idx);
  return { "@odata.context": "$metadata#directoryObjects/$entity", ...u };
}

/** GET /users/{id}/directReports */
export async function getDirectReports(req: FastifyRequest, idOrUpn: string | "me") {
  const { k, idx, p } = await targetProfile(req, idOrUpn);
  const list = await usersForProfiles(k, reportsOf(idx, p), idx);
  return listResult(req, list, parseOData(req.query as Obj, 999), "$metadata#directoryObjects");
}

/** Foto aus thumbnailPhoto: Metadaten (profilePhoto) oder Inhalt ($value). */
export async function getPhoto(req: FastifyRequest, idOrUpn: string | "me") {
  const { ku, p } = await targetProfile(req, idOrUpn);
  const photo = photoOf(p);
  if (!photo) throw new GraphError(404, "ImageNotFound", "directory.photoNotFound");
  return { ku, photo };
}

/** Vorfahren einer Keycloak-Gruppe (Untergruppe ist in Graph verschachteltes Mitglied der Obergruppe). */
async function ancestors(k: Keycloak, g: KcGroup, cache: Map<string, KcGroup | undefined>): Promise<KcGroup[]> {
  const out: KcGroup[] = [];
  if (g.parentId) {
    let pid: string | undefined = g.parentId;
    while (pid) {
      if (!cache.has(pid)) cache.set(pid, await k.group(pid));
      const p = cache.get(pid);
      if (!p) break;
      out.push(p);
      pid = p.parentId;
    }
    return out;
  }
  const segs = (g.path ?? "").split("/").filter(Boolean);
  for (let i = segs.length - 1; i > 0; i--) {
    const path = "/" + segs.slice(0, i).join("/");
    if (!cache.has(path)) cache.set(path, await k.get<KcGroup>(`/group-by-path${path.split("/").map(encodeURIComponent).join("/")}`, {}, true));
    const p = cache.get(path);
    if (p) out.push(p);
  }
  return out;
}

async function transitiveGroupsOf(k: Keycloak, userId: string): Promise<KcGroup[]> {
  const direct = await k.userGroups(userId);
  const seen = new Map<string, KcGroup>();
  const cache = new Map<string, KcGroup | undefined>();
  for (const g of direct) {
    seen.set(g.id, g);
    for (const a of await ancestors(k, g, cache)) seen.set(a.id, a);
  }
  return [...seen.values()];
}

export async function memberOf(req: FastifyRequest, idOrUpn: string | "me", transitive = false) {
  const { caller, kc: k } = await kc(req);
  const id = idOrUpn === "me" ? caller.id : (await findUser(k, idOrUpn)).id;
  const groups = transitive ? await transitiveGroupsOf(k, id) : await k.userGroups(id);
  return listResult(req, groups.map((g) => typed("group", mapGroup(g))), parseOData(req.query as Obj, 999), "$metadata#directoryObjects");
}

export async function checkMemberGroups(req: FastifyRequest, idOrUpn: string | "me", all = false) {
  const { caller, kc: k } = await kc(req);
  const id = idOrUpn === "me" ? caller.id : (await findUser(k, idOrUpn)).id;
  const ids = new Set((await transitiveGroupsOf(k, id)).map((g) => g.id));
  if (all) return { "@odata.context": "$metadata#Collection(Edm.String)", value: [...ids] };
  const b = (req.body ?? {}) as { groupIds?: unknown };
  if (!Array.isArray(b.groupIds) || b.groupIds.some((x) => typeof x !== "string")) throw BadRequest("directory.groupIdsMissing");
  if (b.groupIds.length > 20) throw BadRequest("directory.groupIdsTooMany", { max: 20 });
  return { "@odata.context": "$metadata#Collection(Edm.String)", value: (b.groupIds as string[]).filter((g) => ids.has(g)) };
}

async function allGroups(k: Keycloak): Promise<KcGroup[]> {
  const out: KcGroup[] = [];
  const queue = await k.topGroups();
  while (queue.length) {
    const g = queue.shift()!;
    out.push(g);
    queue.push(...(await k.children(g)));
  }
  return out;
}

export async function listGroups(req: FastifyRequest) {
  const { kc: k } = await kc(req);
  const q = parseOData(req.query as Obj, 999);
  return listResult(req, (await allGroups(k)).map(mapGroup), q, "$metadata#groups");
}

async function findGroup(k: Keycloak, id: string): Promise<KcGroup> {
  const g = await k.group(id);
  if (!g) throw ResourceNotFound(id);
  return g;
}

export async function getGroup(req: FastifyRequest, id: string) {
  const { kc: k } = await kc(req);
  return { "@odata.context": "$metadata#groups/$entity", ...mapGroup(await findGroup(k, id)) };
}

export async function groupMembers(req: FastifyRequest, id: string, transitive = false) {
  const { kc: k } = await kc(req);
  const root = await findGroup(k, id);
  const out = new Map<string, Obj>();
  const queue = [root];
  const visited = new Set<string>();
  while (queue.length) {
    const g = queue.shift()!;
    if (visited.has(g.id)) continue;
    visited.add(g.id);
    for (const u of await k.groupMembers(g.id)) if (!out.has(u.id)) out.set(u.id, typed("user", mapUser(u)));
    for (const c of await k.children(g)) {
      if (!out.has(c.id)) out.set(c.id, typed("group", mapGroup(c)));
      if (transitive) queue.push(c);
    }
  }
  return listResult(req, [...out.values()], parseOData(req.query as Obj, 999), "$metadata#directoryObjects");
}

export async function lifecycleNotYet(req: FastifyRequest) {
  await auth(req);
  throw new GraphError(501, "notImplemented", "directory.groupWriteNotImplemented");
}
