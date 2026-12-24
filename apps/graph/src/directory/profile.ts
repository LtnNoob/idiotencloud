// Benutzerprofil aus dem AD (jobTitle, department, officeLocation, Telefone, manager, directReports, Foto).
// Quelle: Realm ad-identitaeten (LDAP-Föderation, Mapper graph-* aus tools/keycloak/profil-mapper-anlegen.sh), gelesen
// mit dem Dienstkonto idiotencloud-graph-profil. Die Benutzer der Graph stammen aus dem Realm idiotencloud (über den
// Broker "ad"); verknüpft wird über ad_object_guid (idiotencloud) = LDAP_ID (ad-identitaeten), sonst über den Benutzernamen.
// Ohne eingerichtete Quelle oder bei Fehlern bleiben die Felder leer – /users und /me funktionieren weiter.
import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { DirectoryAccess } from "../lib/services.js";
import { Keycloak, type KcUser } from "./keycloak.js";

export interface AdProfile {
  id: string;
  guid?: string;
  username: string;
  dn?: string;
  attrs: Record<string, string[]>;
}

interface Index { at: number; list: AdProfile[]; byGuid: Map<string, AdProfile>; byUser: Map<string, AdProfile>; byDn: Map<string, AdProfile> }
let cache: { key: string; idx: Index } | undefined;
let pending: Promise<Index> | undefined;
const TTL = Number(process.env.PROFILE_CACHE_SECONDS ?? 300) * 1000;

const lc = (s?: string) => (s ?? "").toLowerCase();

function index(users: KcUser[]): Index {
  const list = users.map((u) => ({
    id: u.id,
    guid: u.attributes?.LDAP_ID?.[0],
    username: u.username,
    dn: u.attributes?.LDAP_ENTRY_DN?.[0],
    attrs: u.attributes ?? {},
  }));
  const idx: Index = { at: Date.now(), list, byGuid: new Map(), byUser: new Map(), byDn: new Map() };
  for (const p of list) {
    if (p.guid) idx.byGuid.set(lc(p.guid), p);
    idx.byUser.set(lc(p.username), p);
    if (p.dn) idx.byDn.set(lc(p.dn), p);
  }
  return idx;
}

/** Alle AD-Profile (zwischengespeichert); undefined, wenn keine Quelle eingerichtet ist oder sie nicht antwortet. */
export async function profiles(dir: DirectoryAccess, log?: FastifyBaseLogger): Promise<Index | undefined> {
  const src = dir.profile;
  if (!src) return undefined;
  const key = src.keycloakAdminUrl;
  if (cache && cache.key === key && Date.now() - cache.idx.at < TTL) return cache.idx;
  try {
    pending ??= new Keycloak(src).all<KcUser>("/users", { briefRepresentation: false }).then(index).finally(() => { pending = undefined; });
    const idx = await pending;
    cache = { key, idx };
    log?.info({ profile: idx.list.length }, "Profil: AD-Profile geladen");
    return idx;
  } catch (e) {
    log?.warn({ err: (e as Error).message }, "Profil: AD-Profile nicht lesbar, Felder bleiben leer");
    return cache?.key === key ? cache.idx : undefined;
  }
}

/** Für Tests. */
export function forgetProfiles() { cache = undefined; pending = undefined; }

/** Profil eines Benutzers aus dem Realm idiotencloud. */
export function profileOf(idx: Index | undefined, u: KcUser): AdProfile | undefined {
  if (!idx) return undefined;
  const guid = u.attributes?.ad_object_guid?.[0] ?? u.attributes?.LDAP_ID?.[0];
  return (guid && idx.byGuid.get(lc(guid))) || idx.byUser.get(lc(u.username)) || undefined;
}

const one = (p: AdProfile | undefined, k: string) => p?.attrs[k]?.[0] || null;

/** Felder des Graph-Benutzers aus dem Profil (wie Microsoft: nicht gesetzt = null bzw. leere Liste). */
export function profileFields(p: AdProfile | undefined, u?: KcUser) {
  const phones = p?.attrs.telephoneNumber ?? u?.attributes?.telephoneNumber ?? [];
  return {
    jobTitle: one(p, "jobTitle"),
    department: one(p, "department"),
    officeLocation: one(p, "officeLocation"),
    companyName: one(p, "companyName"),
    businessPhones: phones.filter(Boolean),
    mobilePhone: one(p, "mobilePhone"),
  };
}

export function managerOf(idx: Index | undefined, p: AdProfile | undefined): AdProfile | undefined {
  const dn = one(p, "manager");
  return dn && idx ? idx.byDn.get(lc(dn)) : undefined;
}

export function reportsOf(idx: Index | undefined, p: AdProfile | undefined): AdProfile[] {
  if (!idx || !p) return [];
  const listed = (p.attrs.directReports ?? []).map((dn) => idx.byDn.get(lc(dn))).filter((x): x is AdProfile => !!x);
  if (listed.length) return listed;
  // ohne directReports-Mapper bzw. Rückverweis: umgekehrt über manager suchen
  return p.dn ? idx.list.filter((x) => lc(x.attrs.manager?.[0]) === lc(p.dn)) : [];
}

export interface Photo { bytes: Buffer; type: string; width?: number; height?: number; etag: string }

/** Foto (thumbnailPhoto, base64 im Keycloak-Attribut) mit Bildart aus den ersten Bytes. */
export function photoOf(p: AdProfile | undefined): Photo | undefined {
  const b64 = one(p, "thumbnailPhoto");
  if (!b64) return undefined;
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length) return undefined;
  const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : bytes[0] === 0x89 && bytes[1] === 0x50 ? "image/png" : bytes[0] === 0x47 && bytes[1] === 0x49 ? "image/gif" : "application/octet-stream";
  return { bytes, type, ...imageSize(bytes), etag: `W/"${createHash("sha1").update(bytes).digest("hex").slice(0, 16)}"` };
}

/** Breite/Höhe aus JPEG- (SOF) bzw. PNG-Kopf. */
export function imageSize(b: Buffer): { width?: number; height?: number } {
  if (b[0] === 0x89 && b.length > 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return {};
}
