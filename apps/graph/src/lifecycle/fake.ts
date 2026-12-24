// Attrappen für Tests: AD im Speicher (lesen + schreiben, mit LDAP-Fehlercodes), Mailcow, IMAP-ACL.
import { randomUUID } from "node:crypto";
import { AdError, LDAP, dnUnder, type AdGroup, type AdUser, type DirectoryReader, type DirectoryWriter, type NewAdGroup, type NewAdUser, type UserRef } from "./ad.js";
import type { AclFolder, AclPort, AclSession } from "./imapacl.js";
import type { MailboxChange, MailcowPort, NewMailbox } from "./mailcow.js";
import type { AclMap, AdSnapshot, AliasIst, MailboxIst } from "./model.js";
import { roleLocalPart } from "./naming.js";

const ATTR: Record<string, keyof AdUser> = {
  givenName: "givenName", sn: "sn", displayName: "displayName", mail: "mail", userPrincipalName: "upn", title: "title",
  department: "department", company: "company", physicalDeliveryOfficeName: "physicalDeliveryOfficeName", mobile: "mobile",
  telephoneNumber: "telephoneNumber", employeeID: "employeeID", preferredLanguage: "preferredLanguage", c: "c", l: "l", st: "st",
  postalCode: "postalCode", streetAddress: "streetAddress",
};

export class FakeDirectory implements DirectoryReader, DirectoryWriter {
  users = new Map<string, AdUser & { password?: string; mustChange?: boolean }>();
  groups = new Map<string, AdGroup>();
  /** Schreibrechte nur hier (wie das delegierte Dienstkonto) */
  writable: (dn: string) => boolean;
  /** Mindestlänge als Kennwortrichtlinie */
  minPasswordLength = 8;
  calls: string[] = [];

  constructor(
    readonly usersOu = "OU=Benutzer,OU=Firma,DC=wolke,DC=int",
    readonly groupsOu = "OU=Gruppen,OU=Firma,DC=wolke,DC=int",
  ) {
    this.writable = (dn) => dnUnder(dn, usersOu) || (dnUnder(dn, groupsOu) && /^CN=GR-FP-/i.test(dn));
  }

  addUser(u: Partial<AdUser> & { sam: string }): AdUser {
    const x: AdUser = { guid: u.guid ?? randomUUID(), dn: u.dn ?? `CN=${u.sam},${this.usersOu}`, enabled: true, expired: false, uac: u.enabled === false ? 514 : 512, memberOf: [], ...u };
    this.users.set(x.guid, x);
    return x;
  }
  addGroup(cn: string, members: string[] = [], extra: Partial<AdGroup> = {}): AdGroup {
    const g: AdGroup = { guid: extra.guid ?? randomUUID(), dn: `CN=${cn},${this.groupsOu}`, cn, sam: cn, member: members.map((guid) => this.users.get(guid)!.dn), ...extra };
    this.groups.set(g.guid, g);
    return g;
  }

  private guard(dn: string) {
    if (!this.writable(dn)) throw new AdError(LDAP.insufficientAccessRights, `00002098: SecErr: DSID-03150F94, problem 4003 (INSUFF_ACCESS_RIGHTS) ${dn}`);
  }
  private byDn(dn: string) {
    return [...this.users.values()].find((u) => u.dn.toLowerCase() === dn.toLowerCase());
  }
  private groupByDn(dn: string) {
    return [...this.groups.values()].find((g) => g.dn.toLowerCase() === dn.toLowerCase());
  }

  async snapshot(): Promise<AdSnapshot> {
    this.calls.push("snapshot");
    const persons = [...this.users.values()].filter((u) => dnUnder(u.dn, this.usersOu)).map((u) => {
      const { password: _p, mustChange: _m, uac: _u, ...p } = u;
      void _p; void _m; void _u;
      return { ...p, memberOf: [...this.groups.values()].filter((g) => g.member.includes(u.dn)).map((g) => g.dn) };
    });
    const roles = [...this.groups.values()]
      .filter((g) => roleLocalPart(g.cn))
      .map((g) => ({ guid: g.guid, dn: g.dn, cn: g.cn, localPart: roleLocalPart(g.cn)!, mail: g.mail, displayName: g.displayName, description: g.description, members: g.member.map((dn) => this.byDn(dn)?.guid).filter((x): x is string => !!x) }));
    return { persons, roles };
  }

  async findUser(ref: UserRef) {
    const l = (s?: string) => s?.toLowerCase();
    return [...this.users.values()].find(
      (u) => (ref.guid && u.guid === ref.guid.toLowerCase()) || (ref.dn && l(u.dn) === l(ref.dn)) || (ref.upn && l(u.upn) === l(ref.upn)) || (ref.mail && l(u.mail) === l(ref.mail)) || (ref.sam && l(u.sam) === l(ref.sam)),
    );
  }
  async findGroup(ref: { guid?: string; cn?: string; dn?: string }) {
    return [...this.groups.values()].find((g) => (ref.guid && g.guid === ref.guid.toLowerCase()) || (ref.cn && g.cn.toLowerCase() === ref.cn.toLowerCase()) || (ref.dn && g.dn.toLowerCase() === ref.dn.toLowerCase()));
  }

  async createUser(n: NewAdUser) {
    const dn = `CN=${n.sam},${this.usersOu}`;
    this.calls.push(`createUser ${n.sam}`);
    this.guard(dn);
    if ([...this.users.values()].some((u) => u.sam.toLowerCase() === n.sam.toLowerCase() || u.upn?.toLowerCase() === n.upn.toLowerCase())) throw new AdError(LDAP.entryAlreadyExists, "00000524: UpdErr: DSID-031A11E2, problem 6005 (ENTRY_EXISTS)");
    if (n.password.length < this.minPasswordLength) throw new AdError(LDAP.constraintViolation, "0000052D: Constraint violation - check_password_restrictions: the password does not meet the complexity criteria!");
    const u = this.addUser({ sam: n.sam, dn, upn: n.upn, displayName: n.displayName, givenName: n.givenName, sn: n.sn, mail: n.mail, enabled: n.enabled, uac: n.enabled ? 512 : 514, createdDateTime: "2026-11-02T12:00:00Z" });
    Object.assign(u, { password: n.password, mustChange: n.mustChangePassword });
    for (const [k, v] of Object.entries(n.extra ?? {})) (u as unknown as Record<string, unknown>)[ATTR[k] ?? k] = v;
    return u;
  }
  async updateUser(dn: string, attrs: Record<string, string | null>) {
    this.calls.push(`updateUser ${dn} ${Object.keys(attrs).join(",")}`);
    this.guard(dn);
    const u = this.byDn(dn);
    if (!u) throw new AdError(LDAP.noSuchObject, "0000208D: NameErr: DSID-03100241, problem 2001 (NO_OBJECT)");
    for (const [k, v] of Object.entries(attrs)) (u as unknown as Record<string, unknown>)[ATTR[k] ?? k] = v ?? undefined;
  }
  async setPassword(dn: string, password: string, mustChange: boolean) {
    this.guard(dn);
    const u = this.byDn(dn);
    if (!u) throw new AdError(LDAP.noSuchObject, "kein Objekt");
    if (password.length < this.minPasswordLength) throw new AdError(LDAP.constraintViolation, "0000052D: Constraint violation");
    Object.assign(u, { password, mustChange });
  }
  async setEnabled(dn: string, enabled: boolean) {
    this.calls.push(`setEnabled ${dn} ${enabled}`);
    this.guard(dn);
    const u = this.byDn(dn);
    if (!u) throw new AdError(LDAP.noSuchObject, "kein Objekt");
    u.enabled = enabled;
    u.uac = enabled ? u.uac & ~2 : u.uac | 2;
  }
  async deleteUser(dn: string) {
    this.calls.push(`deleteUser ${dn}`);
    this.guard(dn);
    const u = this.byDn(dn);
    if (!u) throw new AdError(LDAP.noSuchObject, "kein Objekt");
    this.users.delete(u.guid);
    for (const g of this.groups.values()) g.member = g.member.filter((m) => m.toLowerCase() !== dn.toLowerCase());
  }
  async createGroup(n: NewAdGroup) {
    const dn = `CN=${n.cn},${this.groupsOu}`;
    this.calls.push(`createGroup ${n.cn}`);
    this.guard(dn);
    if ([...this.groups.values()].some((g) => g.cn.toLowerCase() === n.cn.toLowerCase() || g.sam?.toLowerCase() === n.sam.toLowerCase())) throw new AdError(LDAP.entryAlreadyExists, "ENTRY_EXISTS");
    return this.addGroup(n.cn, [], { sam: n.sam, description: n.description, mail: n.mail, groupType: -2147483646 });
  }
  async addMember(groupDn: string, memberDn: string) {
    this.calls.push(`addMember ${groupDn} ${memberDn}`);
    this.guard(groupDn);
    const g = this.groupByDn(groupDn);
    if (!g) throw new AdError(LDAP.noSuchObject, "kein Objekt");
    if (g.member.some((m) => m.toLowerCase() === memberDn.toLowerCase())) throw new AdError(LDAP.attributeOrValueExists, "00000562: UpdErr: DSID-031A11C4, problem 6005 (ENTRY_EXISTS)");
    g.member.push(memberDn);
  }
  async removeMember(groupDn: string, memberDn: string) {
    this.calls.push(`removeMember ${groupDn} ${memberDn}`);
    this.guard(groupDn);
    const g = this.groupByDn(groupDn);
    if (!g) throw new AdError(LDAP.noSuchObject, "kein Objekt");
    if (!g.member.some((m) => m.toLowerCase() === memberDn.toLowerCase())) throw new AdError(LDAP.unwillingToPerform, "00000561: SvcErr: DSID-031A1021, problem 5003 (WILL_NOT_PERFORM)");
    g.member = g.member.filter((m) => m.toLowerCase() !== memberDn.toLowerCase());
  }
}

export class FakeMailcow implements MailcowPort {
  boxes = new Map<string, MailboxIst & { password?: string }>();
  aliasMap = new Map<string, AliasIst>();
  apps: { id: number; mailbox: string; name: string; pass: string }[] = [];
  calls: string[] = [];
  private seq = 1;
  failOn?: (call: string) => boolean;

  box(address: string, x: Partial<MailboxIst> = {}) {
    const m: MailboxIst = { address, name: address.split("@")[0], active: 1, authsource: "keycloak", senderAcl: [], tags: [], ...x };
    this.boxes.set(address, m);
    return m;
  }
  private rec(c: string) {
    this.calls.push(c);
    if (this.failOn?.(c)) throw new Error(`Mailcow-API: Fehler bei ${c}`);
  }
  async mailboxes() {
    return [...this.boxes.values()].map(({ password: _p, ...m }) => (void _p, structuredClone(m)));
  }
  async aliases() {
    return [...this.aliasMap.values()].map((a) => structuredClone(a));
  }
  async createMailbox(m: NewMailbox) {
    this.rec(`create ${m.address} ${m.authsource}`);
    if (this.boxes.has(m.address)) throw new Error("Mailcow-API add/mailbox: object_exists");
    this.boxes.set(m.address, { address: m.address, name: m.name, active: 1, authsource: m.authsource, senderAcl: [], tags: m.tags, password: m.password });
  }
  async editMailbox(address: string, c: MailboxChange) {
    this.rec(`edit ${address} ${JSON.stringify({ ...c, password: c.password ? "***" : undefined })}`);
    const m = this.boxes.get(address);
    if (!m) throw new Error("Mailcow-API edit/mailbox: access_denied");
    if (c.active !== undefined) m.active = c.active;
    if (c.authsource) m.authsource = c.authsource;
    if (c.password) m.password = c.password;
    if (c.name !== undefined) m.name = c.name;
    if (c.senderAcl) m.senderAcl = [...c.senderAcl];
  }
  async renameMailbox(oldAddress: string, newAddress: string, keepAlias: boolean) {
    this.rec(`rename ${oldAddress} ${newAddress} alias=${keepAlias}`);
    const m = this.boxes.get(oldAddress);
    if (!m) throw new Error("access_denied");
    this.boxes.delete(oldAddress);
    this.boxes.set(newAddress, { ...m, address: newAddress });
    if (keepAlias) this.aliasMap.set(oldAddress, { address: oldAddress, goto: [newAddress], active: true });
  }
  async addAlias(address: string, goto: string) {
    this.rec(`alias ${address} ${goto}`);
    this.aliasMap.set(address, { address, goto: [goto], active: true });
  }
  async appPasswords(address: string) {
    return this.apps.filter((a) => a.mailbox === address).map(({ id, name }) => ({ id, name }));
  }
  async addAppPassword(address: string, name: string, pass: string) {
    this.rec(`app-add ${address}`);
    this.apps.push({ id: this.seq++, mailbox: address, name, pass });
  }
  async deleteAppPasswords(ids: number[]) {
    this.rec(`app-del ${ids.join(",")}`);
    this.apps = this.apps.filter((a) => !ids.includes(a.id));
  }
}

/** IMAP-ACL im Speicher: Postfach → Ordner → Kennung → Rechte. */
export class FakeAcl implements AclPort {
  data: Record<string, AclMap> = {};
  opened: string[] = [];
  calls: string[] = [];
  folders(owner: string, ...names: string[]) {
    this.data[owner] = Object.fromEntries(names.map((n) => [n, {}]));
  }
  async open(owner: string): Promise<AclSession> {
    this.opened.push(owner);
    const m = (this.data[owner] ??= { INBOX: {}, Sent: {}, Trash: {} });
    return {
      folders: async (): Promise<AclFolder[]> => Object.keys(m).map((p) => ({ path: p, raw: p })),
      get: async (f) => ({ ...(m[f.path] ?? {}) }),
      set: async (f, id, rights) => {
        this.calls.push(`set ${owner} ${f.path} ${id} ${rights}`);
        (m[f.path] ??= {})[id] = rights;
      },
      remove: async (f, id) => {
        this.calls.push(`remove ${owner} ${f.path} ${id}`);
        delete m[f.path]?.[id];
      },
      close: async () => {},
    };
  }
}
