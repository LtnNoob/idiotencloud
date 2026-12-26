// Active Directory über LDAPS (ldapts): Soll lesen (Personen der Benutzer-OU, Rollen GR-FP-*) und – mit eigenem
// Dienstkonto, delegiert nur auf Benutzer-OU und Rollen-Gruppen – schreiben. Alles hinter Schnittstellen,
// damit Tests mit Attrappen laufen (lifecycle/fake.ts).
import { readFileSync } from "node:fs";
import { Attribute, Change, Client, type Entry } from "ldapts";
import { roleLocalPart } from "./naming.js";
import type { AdPerson, AdRole, AdSnapshot } from "./model.js";

// ---------------------------------------------------------------- Hilfen

/** objectGUID (16 Byte, gemischt little-endian) → Microsoft-Schreibweise. */
export function guidFromBytes(b: Buffer): string {
  const h = b.toString("hex");
  const le = (s: string) => s.match(/../g)!.reverse().join("");
  return `${le(h.slice(0, 8))}-${le(h.slice(8, 12))}-${le(h.slice(12, 16))}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** GUID → Byte-Folge für einen LDAP-Filter (objectGUID=\xx\xx…). */
export function guidToFilterValue(guid: string): string {
  const h = guid.replace(/[{}-]/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) throw new Error("keine GUID");
  const le = (s: string) => s.match(/../g)!.reverse().join("");
  const bytes = le(h.slice(0, 8)) + le(h.slice(8, 12)) + le(h.slice(12, 16)) + h.slice(16);
  return bytes.match(/../g)!.map((x) => `\\${x}`).join("");
}

/** Wert für einen LDAP-Filter maskieren (RFC 4515). */
export const escFilter = (v: string) => v.replace(/[\\*()\u0000]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

/** Wert für einen RDN maskieren (RFC 4514). */
export const escRdn = (v: string) => v.replace(/[,+"\\<>;=]/g, (c) => `\\${c}`).replace(/^[ #]/, (c) => `\\${c}`).replace(/ $/, "\\ ");

/** accountExpires (FILETIME, 100 ns seit 1601) abgelaufen? 0 und 2^63-1 = nie. */
export function isExpired(accountExpires: string | undefined, now = Date.now()): boolean {
  if (!accountExpires) return false;
  let v: bigint;
  try {
    v = BigInt(accountExpires);
  } catch {
    return false;
  }
  if (v <= 0n || v >= 9223372036854775807n) return false;
  const nowFt = (BigInt(now) + 11644473600000n) * 10000n;
  return v <= nowFt;
}

/** Ist dn unterhalb von base (gleich oder Kind)? Vergleich ohne Groß/Klein und Leerzeichen nach Kommas. */
export function dnUnder(dn: string, base: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/\s*,\s*/g, ",");
  return n(dn) === n(base) || n(dn).endsWith("," + n(base));
}

/** Fehler des Verzeichnisses mit LDAP-Ergebniscode (RFC 4511) – Attrappe und echte Schicht werfen dasselbe. */
export class AdError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export const LDAP = {
  noSuchAttribute: 16,
  constraintViolation: 19,
  attributeOrValueExists: 20,
  noSuchObject: 32,
  insufficientAccessRights: 50,
  unwillingToPerform: 53,
  entryAlreadyExists: 68,
} as const;

// ---------------------------------------------------------------- Schnittstellen

export interface AdUser extends AdPerson {
  uac: number;
  /** adminCount > 0: Konto ist oder war Mitglied einer geschützten Gruppe (Domänen-Admins …); über die Graph nie änderbar */
  adminCount?: number;
  title?: string;
  department?: string;
  company?: string;
  physicalDeliveryOfficeName?: string;
  mobile?: string;
  telephoneNumber?: string;
  employeeID?: string;
  preferredLanguage?: string;
  c?: string;
  l?: string;
  st?: string;
  postalCode?: string;
  streetAddress?: string;
}

export interface AdGroup {
  guid: string;
  dn: string;
  cn: string;
  sam?: string;
  mail?: string;
  description?: string;
  displayName?: string;
  /** direkte Mitglieder (DNs) */
  member: string[];
  groupType?: number;
}

export interface NewAdUser {
  sam: string;
  upn: string;
  displayName: string;
  givenName?: string;
  sn?: string;
  mail?: string;
  password: string;
  mustChangePassword: boolean;
  enabled: boolean;
  /** weitere AD-Attribute (title, department …) */
  extra?: Record<string, string>;
}

export interface NewAdGroup {
  cn: string;
  sam: string;
  description?: string;
  mail?: string;
}

/** Lesen (Konto des Abgleichs). */
export interface DirectoryReader {
  snapshot(): Promise<AdSnapshot>;
}

export type UserRef = { guid?: string; sam?: string; upn?: string; mail?: string; dn?: string };

/** Schreiben (eigenes Dienstkonto der Graph). Werte null = Attribut löschen. */
export interface DirectoryWriter {
  findUser(ref: UserRef): Promise<AdUser | undefined>;
  findGroup(ref: { guid?: string; cn?: string; dn?: string }): Promise<AdGroup | undefined>;
  createUser(u: NewAdUser): Promise<AdUser>;
  updateUser(dn: string, attrs: Record<string, string | null>): Promise<void>;
  setPassword(dn: string, password: string, mustChange: boolean): Promise<void>;
  setEnabled(dn: string, enabled: boolean): Promise<void>;
  deleteUser(dn: string): Promise<void>;
  createGroup(g: NewAdGroup): Promise<AdGroup>;
  addMember(groupDn: string, memberDn: string): Promise<void>;
  removeMember(groupDn: string, memberDn: string): Promise<void>;
}

export interface LdapSettings {
  urls: string[];
  caFile?: string;
  baseDn: string;
  usersOu: string;
  groupsOu: string;
  read: { dn: string; password: string };
  write?: { dn: string; password: string };
  timeoutMs?: number;
}

// ---------------------------------------------------------------- Abbildung LDAP-Eintrag → Modell

const USER_ATTRS = [
  "objectGUID", "sAMAccountName", "userPrincipalName", "givenName", "sn", "displayName", "mail", "userAccountControl",
  "accountExpires", "memberOf", "whenCreated", "title", "department", "company", "physicalDeliveryOfficeName", "mobile",
  "telephoneNumber", "employeeID", "preferredLanguage", "c", "l", "st", "postalCode", "streetAddress", "adminCount",
];
const GROUP_ATTRS = ["objectGUID", "cn", "sAMAccountName", "mail", "description", "displayName", "member", "groupType"];

const one = (e: Entry, k: string): string | undefined => {
  const v = e[k];
  if (v === undefined) return undefined;
  const x = Array.isArray(v) ? v[0] : v;
  if (x === undefined) return undefined;
  const s = Buffer.isBuffer(x) ? x.toString("utf8") : String(x);
  return s === "" ? undefined : s;
};
const many = (e: Entry, k: string): string[] => {
  const v = e[k];
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v]).map((x) => (Buffer.isBuffer(x) ? x.toString("utf8") : String(x)));
};
const guidOf = (e: Entry) => {
  const v = e.objectGUID;
  const b = Array.isArray(v) ? v[0] : v;
  return Buffer.isBuffer(b) ? guidFromBytes(b) : String(b ?? "");
};
/** whenCreated (GeneralizedTime 20261016015354.0Z) → ISO */
const genTime = (s?: string) => {
  const m = s && /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : undefined;
};

export function toUser(e: Entry): AdUser {
  const uac = Number(one(e, "userAccountControl") ?? 0);
  return {
    guid: guidOf(e),
    dn: e.dn,
    sam: one(e, "sAMAccountName") ?? "",
    upn: one(e, "userPrincipalName"),
    givenName: one(e, "givenName"),
    sn: one(e, "sn"),
    displayName: one(e, "displayName"),
    mail: one(e, "mail"),
    enabled: (uac & 2) === 0,
    expired: isExpired(one(e, "accountExpires")),
    memberOf: many(e, "memberOf"),
    createdDateTime: genTime(one(e, "whenCreated")),
    uac,
    adminCount: Number(one(e, "adminCount") ?? 0) || undefined,
    title: one(e, "title"),
    department: one(e, "department"),
    company: one(e, "company"),
    physicalDeliveryOfficeName: one(e, "physicalDeliveryOfficeName"),
    mobile: one(e, "mobile"),
    telephoneNumber: one(e, "telephoneNumber"),
    employeeID: one(e, "employeeID"),
    preferredLanguage: one(e, "preferredLanguage"),
    c: one(e, "c"),
    l: one(e, "l"),
    st: one(e, "st"),
    postalCode: one(e, "postalCode"),
    streetAddress: one(e, "streetAddress"),
  };
}

function toGroup(e: Entry): AdGroup {
  return {
    guid: guidOf(e),
    dn: e.dn,
    cn: one(e, "cn") ?? "",
    sam: one(e, "sAMAccountName"),
    mail: one(e, "mail"),
    description: one(e, "description"),
    displayName: one(e, "displayName"),
    member: many(e, "member"),
    groupType: one(e, "groupType") ? Number(one(e, "groupType")) : undefined,
  };
}

/** unicodePwd: Kennwort in Anführungszeichen, UTF-16LE (nur über LDAPS). */
export const unicodePwd = (pw: string) => Buffer.from(`"${pw}"`, "utf16le");

const replace = (type: string, values: (string | Buffer)[]) =>
  new Change({ operation: "replace", modification: new Attribute({ type, values: values as string[] }) });

// ---------------------------------------------------------------- LDAPS-Umsetzung

export class LdapDirectory implements DirectoryReader, DirectoryWriter {
  private ca?: Buffer;
  constructor(private readonly s: LdapSettings) {
    if (s.caFile) this.ca = readFileSync(s.caFile);
  }

  get canWrite() {
    return !!this.s.write;
  }

  /** Verbindung zum ersten erreichbaren DC, Bind, Arbeit, Unbind. Fehler mit LDAP-Code → AdError. */
  private async with<T>(mode: "lesen" | "schreiben", fn: (c: Client) => Promise<T>): Promise<T> {
    const cred = mode === "lesen" ? this.s.read : this.s.write;
    if (!cred) throw new AdError(LDAP.insufficientAccessRights, "AD-Schreibzugang nicht eingerichtet");
    let last: unknown;
    for (const url of this.s.urls) {
      const c = new Client({ url, timeout: this.s.timeoutMs ?? 15000, connectTimeout: 8000, tlsOptions: { ca: this.ca, minVersion: "TLSv1.2" } });
      try {
        await c.bind(cred.dn, cred.password);
      } catch (e) {
        last = e;
        await c.unbind().catch(() => {});
        if ((e as { code?: number }).code === 49) throw new AdError(49, "AD-Anmeldung des Dienstkontos fehlgeschlagen");
        continue; // nächster DC
      }
      try {
        return await fn(c);
      } catch (e) {
        const code = (e as { code?: unknown }).code;
        if (e instanceof AdError) throw e;
        if (typeof code === "number") throw new AdError(code, (e as Error).message);
        throw e;
      } finally {
        await c.unbind().catch(() => {});
      }
    }
    throw new AdError(52, `kein Domänencontroller erreichbar (${(last as Error)?.message ?? "?"})`);
  }

  async snapshot(): Promise<AdSnapshot> {
    return this.with("lesen", async (c) => {
      const users = await c.search(this.s.usersOu, {
        scope: "sub",
        filter: "(&(objectClass=user)(objectCategory=person))",
        attributes: USER_ATTRS,
        explicitBufferAttributes: ["objectGUID"],
        paged: true,
      });
      const persons: AdPerson[] = users.searchEntries.map(toUser).map(({ uac: _u, ...p }) => (void _u, p));
      const groups = await c.search(this.s.groupsOu, {
        scope: "sub",
        filter: "(&(objectClass=group)(cn=GR-FP-*))",
        attributes: GROUP_ATTRS,
        explicitBufferAttributes: ["objectGUID"],
        paged: true,
      });
      const roles: AdRole[] = [];
      for (const g of groups.searchEntries.map(toGroup)) {
        const lp = roleLocalPart(g.cn);
        if (!lp) continue;
        // Mitglieder verschachtelt (LDAP_MATCHING_RULE_IN_CHAIN), nur Personen der Benutzer-OU
        const m = await c.search(this.s.usersOu, {
          scope: "sub",
          filter: `(&(objectClass=user)(objectCategory=person)(memberOf:1.2.840.113556.1.4.1941:=${escFilter(g.dn)}))`,
          attributes: ["objectGUID"],
          explicitBufferAttributes: ["objectGUID"],
          paged: true,
        });
        roles.push({ guid: g.guid, dn: g.dn, cn: g.cn, localPart: lp, mail: g.mail, displayName: g.displayName, description: g.description, members: m.searchEntries.map(guidOf) });
      }
      return { persons, roles };
    });
  }

  private async findOne<T>(c: Client, base: string, filter: string, attrs: string[], map: (e: Entry) => T): Promise<T | undefined> {
    const r = await c.search(base, { scope: "sub", filter, attributes: attrs, explicitBufferAttributes: ["objectGUID"], sizeLimit: 2 });
    return r.searchEntries[0] ? map(r.searchEntries[0]) : undefined;
  }

  async findUser(ref: UserRef): Promise<AdUser | undefined> {
    const f = ref.guid
      ? `(objectGUID=${guidToFilterValue(ref.guid)})`
      : ref.dn
        ? `(distinguishedName=${escFilter(ref.dn)})`
        : `(|${ref.upn ? `(userPrincipalName=${escFilter(ref.upn)})` : ""}${ref.mail ? `(mail=${escFilter(ref.mail)})` : ""}${ref.sam ? `(sAMAccountName=${escFilter(ref.sam)})` : ""})`;
    return this.with("lesen", (c) => this.findOne(c, this.s.baseDn, `(&(objectClass=user)(objectCategory=person)${f})`, USER_ATTRS, toUser));
  }

  async findGroup(ref: { guid?: string; cn?: string; dn?: string }): Promise<AdGroup | undefined> {
    const f = ref.guid ? `(objectGUID=${guidToFilterValue(ref.guid)})` : ref.dn ? `(distinguishedName=${escFilter(ref.dn)})` : `(cn=${escFilter(ref.cn ?? "")})`;
    return this.with("lesen", (c) => this.findOne(c, this.s.baseDn, `(&(objectClass=group)${f})`, GROUP_ATTRS, toGroup));
  }

  /** Anlegen wie Entra: deaktiviert anlegen, Kennwort setzen, dann aktivieren; scheitert ein Schritt, wird zurückgerollt. */
  async createUser(u: NewAdUser): Promise<AdUser> {
    const dn = `CN=${escRdn(u.sam)},${this.s.usersOu}`;
    await this.with("schreiben", async (c) => {
      const attrs: Record<string, string[] | string> = {
        objectClass: ["top", "person", "organizationalPerson", "user"],
        sAMAccountName: u.sam,
        userPrincipalName: u.upn,
        displayName: u.displayName,
        userAccountControl: "514", // NORMAL_ACCOUNT | ACCOUNTDISABLE
      };
      if (u.givenName) attrs.givenName = u.givenName;
      if (u.sn) attrs.sn = u.sn;
      if (u.mail) attrs.mail = u.mail;
      for (const [k, v] of Object.entries(u.extra ?? {})) if (v) attrs[k] = v;
      await c.add(dn, attrs);
      try {
        await c.modify(dn, replace("unicodePwd", [unicodePwd(u.password)]));
        await c.modify(dn, replace("pwdLastSet", [u.mustChangePassword ? "0" : "-1"]));
        if (u.enabled) await c.modify(dn, replace("userAccountControl", ["512"]));
      } catch (e) {
        await c.del(dn).catch(() => {});
        throw e;
      }
    });
    const created = await this.findUser({ dn });
    if (!created) throw new AdError(LDAP.noSuchObject, "angelegtes Konto nicht wiedergefunden");
    return created;
  }

  async updateUser(dn: string, attrs: Record<string, string | null>): Promise<void> {
    const changes = Object.entries(attrs).map(([k, v]) => replace(k, v === null || v === "" ? [] : [v]));
    if (changes.length) await this.with("schreiben", (c) => c.modify(dn, changes));
  }

  async setPassword(dn: string, password: string, mustChange: boolean): Promise<void> {
    await this.with("schreiben", async (c) => {
      await c.modify(dn, replace("unicodePwd", [unicodePwd(password)]));
      await c.modify(dn, replace("pwdLastSet", [mustChange ? "0" : "-1"]));
    });
  }

  async setEnabled(dn: string, enabled: boolean): Promise<void> {
    const u = await this.findUser({ dn });
    if (!u) throw new AdError(LDAP.noSuchObject, "Konto nicht gefunden");
    const uac = enabled ? u.uac & ~2 : u.uac | 2;
    if (uac !== u.uac) await this.with("schreiben", (c) => c.modify(dn, replace("userAccountControl", [String(uac)])));
  }

  async deleteUser(dn: string): Promise<void> {
    await this.with("schreiben", (c) => c.del(dn));
  }

  async createGroup(g: NewAdGroup): Promise<AdGroup> {
    const dn = `CN=${escRdn(g.cn)},${this.s.groupsOu}`;
    await this.with("schreiben", async (c) => {
      const attrs: Record<string, string[] | string> = {
        objectClass: ["top", "group"],
        sAMAccountName: g.sam,
        groupType: String(-2147483646), // globale Sicherheitsgruppe
      };
      if (g.description) attrs.description = g.description;
      if (g.mail) attrs.mail = g.mail;
      await c.add(dn, attrs);
    });
    const created = await this.findGroup({ dn });
    if (!created) throw new AdError(LDAP.noSuchObject, "angelegte Gruppe nicht wiedergefunden");
    return created;
  }

  async addMember(groupDn: string, memberDn: string): Promise<void> {
    await this.with("schreiben", (c) => c.modify(groupDn, new Change({ operation: "add", modification: new Attribute({ type: "member", values: [memberDn] }) })));
  }

  async removeMember(groupDn: string, memberDn: string): Promise<void> {
    await this.with("schreiben", (c) => c.modify(groupDn, new Change({ operation: "delete", modification: new Attribute({ type: "member", values: [memberDn] }) })));
  }
}
