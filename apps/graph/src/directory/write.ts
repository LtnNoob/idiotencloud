// Schreibende Benutzer-/Gruppen-Endpunkte wie Entra ID: schreiben ins AD (eigenes, delegiertes Dienstkonto),
// danach läuft der Lebenszyklus-Abgleich für den Benutzer sofort (Postfach, Rollen, Sperre).
// Antworten wie Graph: POST 201 mit Objekt, PATCH/DELETE/$ref 204, Fehler Request_BadRequest/…ResourceNotFound/…RequestDenied.
import type { FastifyReply, FastifyRequest } from "fastify";
import { requireTrustedClient, type Caller } from "../auth.js";
import { GraphError, Upstream } from "../errors.js";
import type { Parameter, Schluessel } from "../i18n/index.js";
import { auth } from "../files/runtime.js";
import { services } from "../lib/services.js";
import { userSessions } from "../lib/sessions.js";
import { AdError, LDAP, dnUnder, type AdGroup, type AdUser, type DirectoryWriter } from "../lifecycle/ad.js";
import { personalAddress, roleLocalPart } from "../lifecycle/naming.js";
import { lifecycleRuntime, track, type LifecycleRuntime } from "../lifecycle/runtime.js";
import { Keycloak, type KcUser } from "./keycloak.js";
import { mapUser } from "./service.js";

type Obj = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_USERS_OU = "OU=Benutzer,OU=Firma,DC=wolke,DC=int";

const Bad = (k: Schluessel, p?: Parameter) => new GraphError(400, "Request_BadRequest", k, p);
const Denied = (k: Schluessel = "auth.insufficientPrivileges", p?: Parameter) => new GraphError(403, "Authorization_RequestDenied", k, p);
const NoResource = (id: string) => new GraphError(404, "Request_ResourceNotFound", "directory.resourceNotFound", { id });
const invalid = (prop: string, type = "User") => Bad("directory.invalidValue", { prop, type });

/** Graph-Eigenschaft → AD-Attribut (einfache Zeichenketten). */
const USER_ATTRS: Record<string, string> = {
  givenName: "givenName",
  surname: "sn",
  displayName: "displayName",
  jobTitle: "title",
  department: "department",
  companyName: "company",
  officeLocation: "physicalDeliveryOfficeName",
  mobilePhone: "mobile",
  employeeId: "employeeID",
  preferredLanguage: "preferredLanguage",
  usageLocation: "c",
  city: "l",
  state: "st",
  postalCode: "postalCode",
  streetAddress: "streetAddress",
};
const READ_ONLY = new Set(["id", "createdDateTime", "onPremisesSamAccountName", "onPremisesSyncEnabled", "deletedDateTime", "@odata.type", "@odata.context"]);
const SAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

// ---------------------------------------------------------------- Zugang und Rechte

interface Ctx {
  caller: Caller;
  rt: LifecycleRuntime & { writer: DirectoryWriter };
  w: DirectoryWriter;
}

async function ctx(req: FastifyRequest, area: "users" | "groups"): Promise<Ctx> {
  const caller = await auth(req);
  const rt = lifecycleRuntime();
  if (!rt?.writer) throw new GraphError(501, "notImplemented", "directory.writeNotConfigured");
  requireAdmin(caller, area, rt.settings.adminGroups);
  // Schreiben ins AD nicht mit dem Token eines Connectors oder selbst registrierten Clients
  requireTrustedClient(caller);
  return { caller, rt: rt as Ctx["rt"], w: rt.writer };
}

/** Anwendungen: Graph-Rollen (User.ReadWrite.All …); delegiert: Mitglied einer Admin-Gruppe (GRAPH_ADMIN_GROUPS). */
export function requireAdmin(caller: Caller, area: "users" | "groups", adminGroups: string[]) {
  const roles = area === "users" ? ["User.ReadWrite.All", "Directory.ReadWrite.All"] : ["Group.ReadWrite.All", "GroupMember.ReadWrite.All", "Directory.ReadWrite.All"];
  const app = (caller as Caller & { app?: { roles: string[] } }).app;
  if (app) {
    if (app.roles.some((r) => roles.includes(r))) return;
    throw Denied();
  }
  const wanted = new Set(adminGroups.map((g) => g.toLowerCase()));
  if (caller.groups.some((g) => wanted.has(g.replace(/^.*\//, "").toLowerCase()))) return;
  throw Denied();
}

/** AD-Fehler in Graph-Fehler übersetzen. */
function adError(e: unknown): never {
  if (e instanceof GraphError) throw e;
  if (e instanceof AdError) {
    switch (e.code) {
      case LDAP.insufficientAccessRights:
        throw Denied("directory.adDenied");
      case LDAP.entryAlreadyExists:
        throw Bad("directory.duplicateValue");
      case LDAP.constraintViolation:
      case LDAP.unwillingToPerform:
        if (/0000052D|password|kennwort|unicodePwd/i.test(e.message)) throw Bad("directory.passwordPolicy");
        throw Bad("directory.adRejected", { detail: e.message });
      case LDAP.noSuchObject:
        throw new GraphError(404, "Request_ResourceNotFound", "directory.adNoSuchObject");
    }
    throw Upstream("Active Directory", e.message);
  }
  throw e;
}
const ad = async <T>(p: Promise<T>): Promise<T> => p.catch(adError);

/** Abgleich im Hintergrund anstoßen (Antwort wartet nicht; Fehler landen im Protokoll). */
/**
 * Konto gesperrt oder gelöscht: alle Anmeldungen der Person gelten ab jetzt als beendet (lib/sessions.ts). Ohne das
 * blieben ihre Access-Tokens bis zum Ablauf gültig und vorab berechtigte Upload-Adressen bis zu 24 h.
 * Nach bestem Bemühen: scheitert die Zuordnung zur Keycloak-ID, bleibt die Sperre im AD trotzdem bestehen.
 */
async function endSessions(req: FastifyRequest, u: AdUser, anlass: string) {
  try {
    const k = await keycloak();
    const hit = (await k?.users({ username: u.sam, exact: true }))?.find((x) => x.username.toLowerCase() === u.sam.toLowerCase());
    if (!hit) return req.log.warn({ guid: u.guid, anlass }, "lebenszyklus graph anmeldungen nicht beendet: Keycloak kennt das Konto nicht");
    await userSessions().markEndedUser(hit.id, anlass);
  } catch (e) {
    req.log.warn({ guid: u.guid, anlass, grund: (e as Error).message }, "lebenszyklus graph anmeldungen nicht beendet");
  }
}

function afterWrite(req: FastifyRequest, rt: LifecycleRuntime, guid?: string) {
  void track(rt.trigger(guid)).catch((e) => req.log.warn({ err: e }, "Lebenszyklus nach Änderung fehlgeschlagen"));
}

// ---------------------------------------------------------------- Auflösen von IDs

async function keycloak(): Promise<Keycloak | undefined> {
  try {
    return new Keycloak(await services().directory());
  } catch {
    return undefined;
  }
}

/** /users/{id}: objectGUID, Keycloak-ID (über LDAP_ID), userPrincipalName, mail oder sAMAccountName. */
async function resolveUser(w: DirectoryWriter, id: string): Promise<AdUser> {
  let u: AdUser | undefined;
  if (UUID.test(id)) {
    u = await ad(w.findUser({ guid: id }));
    if (!u) {
      const kc = await (await keycloak())?.user(id).catch(() => undefined);
      const ldapId = kc?.attributes?.LDAP_ID?.[0];
      if (ldapId) u = await ad(w.findUser({ guid: ldapId }));
      else if (kc) u = await ad(w.findUser({ sam: kc.username }));
    }
  } else {
    u = await ad(w.findUser(id.includes("@") ? { upn: id, mail: id } : { sam: id }));
  }
  if (!u) throw NoResource(id);
  return u;
}

async function resolveGroup(w: DirectoryWriter, id: string): Promise<AdGroup> {
  let g: AdGroup | undefined;
  if (UUID.test(id)) {
    g = await ad(w.findGroup({ guid: id }));
    if (!g) {
      const kc = await (await keycloak())?.group(id).catch(() => undefined);
      if (kc) g = await ad(w.findGroup({ cn: kc.name }));
    }
  }
  if (!g) throw NoResource(id);
  return g;
}

function usersOu(rt: LifecycleRuntime) {
  return rt.settings.ldap?.usersOu ?? DEFAULT_USERS_OU;
}
function writableUser(rt: LifecycleRuntime, u: AdUser) {
  if (!dnUnder(u.dn, usersOu(rt))) throw Denied("directory.outsideUserOu");
  // Geschützte Konten (adminCount): wer hier das Kennwort setzen oder das Konto ändern dürfte, übernähme einen Admin.
  // Das gilt auch, wenn ein solches Konto in der Benutzer-OU liegt und das Dienstkonto der Graph es schreiben könnte.
  if ((u.adminCount ?? 0) > 0) throw Denied("directory.protectedAccount");
}
function writableGroup(g: AdGroup) {
  if (!roleLocalPart(g.cn)) throw Denied("directory.onlyRoleGroups");
}

/** Benutzer im Schema von Graph: über Keycloak (wie GET /users), sonst aus dem AD (id = objectGUID). */
async function userView(u: AdUser): Promise<Obj> {
  const k = await keycloak();
  const hit = await k
    ?.users({ username: u.sam, exact: true })
    .then((xs: KcUser[]) => xs.find((x) => x.username.toLowerCase() === u.sam.toLowerCase()))
    .catch(() => undefined);
  if (hit) return mapUser(hit);
  return {
    id: u.guid,
    displayName: u.displayName ?? u.sam,
    givenName: u.givenName ?? null,
    surname: u.sn ?? null,
    mail: u.mail ?? null,
    userPrincipalName: u.mail ?? u.sam,
    onPremisesSamAccountName: u.sam,
    accountEnabled: u.enabled,
    createdDateTime: u.createdDateTime ?? null,
    businessPhones: u.telephoneNumber ? [u.telephoneNumber] : [],
  };
}

// ---------------------------------------------------------------- Eingaben prüfen

const isObj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);

function checkUpn(rt: LifecycleRuntime, upn: unknown): string {
  if (typeof upn !== "string" || !/^[^@\s]+@[^@\s]+$/.test(upn)) throw invalid("userPrincipalName");
  const suffix = upn.split("@")[1].toLowerCase();
  if (!rt.settings.upnSuffixes.includes(suffix)) throw Bad("directory.upnDomainInvalid", { domains: rt.settings.upnSuffixes.join(", ") });
  return upn;
}

function passwordOf(p: unknown): { password: string; mustChange: boolean } {
  if (!isObj(p) || typeof p.password !== "string" || !p.password) throw invalid("passwordProfile");
  return { password: p.password, mustChange: p.forceChangePasswordNextSignIn === undefined ? true : p.forceChangePasswordNextSignIn === true };
}

/** Einfache Attribute aus dem Körper; null = löschen. businessPhones: höchstens eine Nummer (wie Entra). */
function simpleAttrs(b: Obj): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [k, attr] of Object.entries(USER_ATTRS)) {
    if (!(k in b)) continue;
    const v = b[k];
    if (v !== null && typeof v !== "string") throw invalid(k);
    if (k === "usageLocation" && v && !/^[A-Za-z]{2}$/.test(v)) throw invalid(k);
    out[attr] = v === null || v === "" ? null : k === "usageLocation" ? v.toUpperCase() : v;
  }
  if ("businessPhones" in b) {
    const v = b.businessPhones;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw invalid("businessPhones");
    if (v.length > 1) throw Bad("directory.oneBusinessPhone");
    out.telephoneNumber = v[0] ?? null;
  }
  return out;
}

// ---------------------------------------------------------------- Benutzer

export async function createUser(req: FastifyRequest, reply: FastifyReply) {
  const { rt, w } = await ctx(req, "users");
  const b = req.body;
  if (!isObj(b)) throw Bad("request.bodyNotObject");
  if (typeof b.accountEnabled !== "boolean") throw invalid("accountEnabled");
  if (typeof b.displayName !== "string" || !b.displayName.trim()) throw invalid("displayName");
  if (typeof b.mailNickname !== "string" || !SAM.test(b.mailNickname) || b.mailNickname.endsWith(".")) throw invalid("mailNickname");
  const upn = checkUpn(rt, b.userPrincipalName);
  const pw = passwordOf(b.passwordProfile);
  for (const k of Object.keys(b)) {
    if (READ_ONLY.has(k) && k !== "@odata.type") throw Bad("directory.propertyReadOnly", { name: k });
    if (!(k in USER_ATTRS) && !["accountEnabled", "displayName", "mailNickname", "userPrincipalName", "passwordProfile", "businessPhones", "mail", "@odata.type"].includes(k)) {
      throw Bad("directory.propertyNotOnCreate", { name: k });
    }
  }
  const attrs = simpleAttrs(b);
  const addr = personalAddress(attrs.givenName, attrs.sn, rt.settings.domain);
  if (!addr.ok) throw Bad("directory.namingRuleCreate", { domain: rt.settings.domain, reason: addr.meldung });
  if (b.mail !== undefined && (typeof b.mail !== "string" || b.mail.toLowerCase() !== addr.address)) throw Bad("directory.mailByNamingRule", { address: addr.address });
  const conflict = await rt.addressConflict(addr.address);
  if (conflict) throw Bad("directory.addressTaken", { reason: conflict });

  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) if (v && !["givenName", "sn", "displayName"].includes(k)) extra[k] = v;
  const u = await ad(
    w.createUser({
      sam: b.mailNickname,
      upn,
      displayName: b.displayName.trim(),
      givenName: attrs.givenName ?? undefined,
      sn: attrs.sn ?? undefined,
      mail: addr.address,
      password: pw.password,
      mustChangePassword: pw.mustChange,
      enabled: b.accountEnabled,
      extra,
    }),
  );
  req.log.info({ guid: u.guid, sam: u.sam }, "lebenszyklus graph benutzer-angelegt");
  afterWrite(req, rt, u.guid);
  return reply.code(201).send({ "@odata.context": "$metadata#users/$entity", ...(await userView(u)) });
}

export async function updateUser(req: FastifyRequest, reply: FastifyReply, id: string) {
  const { rt, w } = await ctx(req, "users");
  const b = req.body;
  if (!isObj(b)) throw Bad("request.bodyNotObject");
  const u = await resolveUser(w, id);
  writableUser(rt, u);
  for (const k of Object.keys(b)) {
    if (READ_ONLY.has(k)) throw Bad("directory.propertyReadOnly", { name: k });
    if (!(k in USER_ATTRS) && !["accountEnabled", "userPrincipalName", "passwordProfile", "businessPhones", "mail", "mailNickname"].includes(k)) {
      throw Bad("directory.propertyNotChangeable", { name: k });
    }
  }
  if ("accountEnabled" in b && typeof b.accountEnabled !== "boolean") throw invalid("accountEnabled");
  if ("mailNickname" in b && (typeof b.mailNickname !== "string" || b.mailNickname.toLowerCase() !== u.sam.toLowerCase())) throw Bad("directory.mailNicknameFixed");
  const attrs = simpleAttrs(b);
  if ("userPrincipalName" in b) attrs.userPrincipalName = checkUpn(rt, b.userPrincipalName);
  const pw = "passwordProfile" in b ? passwordOf(b.passwordProfile) : undefined;

  // Namensregel: neue Vor-/Nachnamen ergeben eine neue Adresse → vorher prüfen, mail im AD gleich mitziehen
  const given = "givenName" in attrs ? attrs.givenName : u.givenName;
  const sn = "sn" in attrs ? attrs.sn : u.sn;
  if ("givenName" in attrs || "sn" in attrs || "mail" in b) {
    const addr = personalAddress(given, sn, rt.settings.domain);
    if (!addr.ok) throw Bad("directory.namingRule", { domain: rt.settings.domain, reason: addr.meldung });
    if ("mail" in b && (typeof b.mail !== "string" || b.mail.toLowerCase() !== addr.address)) throw Bad("directory.mailByNamingRule", { address: addr.address });
    if (addr.address !== (u.mail ?? "").toLowerCase()) {
      const conflict = await rt.addressConflict(addr.address, u.guid);
      if (conflict) throw Bad("directory.newAddressTaken", { reason: conflict });
      attrs.mail = addr.address;
    }
  }
  if (Object.keys(attrs).length) await ad(w.updateUser(u.dn, attrs));
  if (typeof b.accountEnabled === "boolean" && b.accountEnabled !== u.enabled) {
    await ad(w.setEnabled(u.dn, b.accountEnabled));
    if (!b.accountEnabled) await endSessions(req, u, "konto gesperrt");
  }
  if (pw) await ad(w.setPassword(u.dn, pw.password, pw.mustChange));
  req.log.info({ guid: u.guid, felder: Object.keys(b) }, "lebenszyklus graph benutzer-geaendert");
  afterWrite(req, rt, u.guid);
  return reply.code(204).send();
}

export async function deleteUser(req: FastifyRequest, reply: FastifyReply, id: string) {
  const { rt, w } = await ctx(req, "users");
  const u = await resolveUser(w, id);
  writableUser(rt, u);
  await ad(w.deleteUser(u.dn));
  await endSessions(req, u, "konto gelöscht");
  req.log.info({ guid: u.guid, sam: u.sam }, "lebenszyklus graph benutzer-geloescht");
  afterWrite(req, rt, u.guid); // Postfach wird gesperrt, nie gelöscht
  return reply.code(204).send();
}

// ---------------------------------------------------------------- Gruppen (nur Rollen GR-FP-*)

export async function createGroup(req: FastifyRequest, reply: FastifyReply) {
  const { rt, w } = await ctx(req, "groups");
  const b = req.body;
  if (!isObj(b)) throw Bad("request.bodyNotObject");
  if (typeof b.displayName !== "string" || !b.displayName.trim()) throw invalid("displayName", "Group");
  if (typeof b.mailEnabled !== "boolean") throw invalid("mailEnabled", "Group");
  if (typeof b.securityEnabled !== "boolean") throw invalid("securityEnabled", "Group");
  if (typeof b.mailNickname !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(b.mailNickname)) throw invalid("mailNickname", "Group");
  if (Array.isArray(b.groupTypes) && b.groupTypes.length) throw Bad("directory.unifiedGroupsUnsupported");
  if (b.mailEnabled || !b.securityEnabled) throw Bad("directory.onlySecurityGroups");
  const cn = b.displayName.trim();
  const lp = roleLocalPart(cn);
  if (!lp) throw Denied("directory.onlyRoleGroups");
  if (!/^[a-z0-9][a-z0-9._+-]*$/.test(lp)) throw invalid("displayName", "Group");
  const addr = `${lp}@${rt.settings.domain}`;
  const conflict = await rt.addressConflict(addr, undefined, "rolle");
  if (conflict) throw Bad("directory.sharedMailboxAddressTaken", { reason: conflict });
  const description = typeof b.description === "string" && b.description ? b.description : `Funktionspostfach ${addr} - Mitglieder: Zugriff auf alle Ordner + Senden als (Graph)`;
  const g = await ad(w.createGroup({ cn, sam: b.mailNickname, description, mail: addr }));
  req.log.info({ guid: g.guid, cn }, "lebenszyklus graph rolle-angelegt");
  afterWrite(req, rt);
  return reply.code(201).send({
    "@odata.context": "$metadata#groups/$entity",
    id: g.guid,
    displayName: g.cn,
    description: g.description ?? description,
    mail: addr,
    mailEnabled: true,
    mailNickname: g.sam ?? b.mailNickname,
    securityEnabled: true,
    groupTypes: [],
  });
}

/** @odata.id → ID (…/directoryObjects/{id}, …/users/{id}, directoryObjects('{id}')). */
function refId(body: unknown): string {
  const v = isObj(body) ? body["@odata.id"] : undefined;
  if (typeof v !== "string" || !v.trim()) throw Bad("directory.odataIdMissing");
  const m = /\(\s*'?([^')]+)'?\s*\)\s*$/.exec(v) ?? /\/([^/]+)\/?$/.exec(v) ?? [v, v];
  return decodeURIComponent(m[1]);
}

async function resolveMember(w: DirectoryWriter, id: string): Promise<{ dn: string; guid?: string }> {
  try {
    const u = await resolveUser(w, id);
    return { dn: u.dn, guid: u.guid };
  } catch (e) {
    if (!(e instanceof GraphError) || e.status !== 404 || !UUID.test(id)) throw e;
    const g = await ad(w.findGroup({ guid: id }));
    if (!g) throw e;
    return { dn: g.dn }; // verschachtelte Gruppe: Abgleich über alles
  }
}

export async function addMember(req: FastifyRequest, reply: FastifyReply, groupId: string) {
  const { rt, w } = await ctx(req, "groups");
  const g = await resolveGroup(w, groupId);
  writableGroup(g);
  const m = await resolveMember(w, refId(req.body));
  try {
    await w.addMember(g.dn, m.dn);
  } catch (e) {
    if (e instanceof AdError && (e.code === LDAP.attributeOrValueExists || e.code === LDAP.entryAlreadyExists)) {
      throw Bad("directory.memberExists");
    }
    adError(e);
  }
  req.log.info({ gruppe: g.cn, mitglied: m.dn }, "lebenszyklus graph rolle-mitglied-hinzu");
  afterWrite(req, rt, m.guid);
  return reply.code(204).send();
}

export async function removeMember(req: FastifyRequest, reply: FastifyReply, groupId: string, memberId: string) {
  const { rt, w } = await ctx(req, "groups");
  const g = await resolveGroup(w, groupId);
  writableGroup(g);
  const m = await resolveMember(w, memberId);
  if (!g.member.some((x) => x.toLowerCase() === m.dn.toLowerCase())) throw NoResource(memberId);
  try {
    await w.removeMember(g.dn, m.dn);
  } catch (e) {
    if (e instanceof AdError && (e.code === LDAP.unwillingToPerform || e.code === LDAP.noSuchAttribute)) throw NoResource(memberId);
    adError(e);
  }
  req.log.info({ gruppe: g.cn, mitglied: m.dn }, "lebenszyklus graph rolle-mitglied-weg");
  afterWrite(req, rt, m.guid);
  return reply.code(204).send();
}
