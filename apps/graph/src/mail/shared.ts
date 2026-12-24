// Freigegebene Postfächer (Outlook: „Freigegebene Postfächer“; Microsoft Graph: /users/{postfach}/mailFolders,
// /users/{postfach}/messages, /users/{postfach}/sendMail mit den delegierten Rechten Mail.Read.Shared,
// Mail.ReadWrite.Shared, Mail.Send.Shared).
//
// Grundlage ist allein die IMAP-ACL (Dovecot, RFC 4314): hat der angemeldete Benutzer Rechte auf Ordner eines anderen
// Postfachs, zeigt Dovecot sie in SEINEM Konto im geteilten Namensraum (Mailcow: "Shared/<postfach>/INBOX", …;
// Dovecot pflegt das Verzeichnis über acl_shared_dict selbst). Die Graph braucht dafür kein zweites Passwort:
// /users/info@…/… läuft über die IMAP-Anmeldung des Aufrufers, SharedMailBackend hängt "Shared/<postfach>/" vor jeden
// Pfad und schneidet es beim Auflisten ab – für routes/mail.ts sieht das Postfach aus wie ein eigenes.
//
// Welche Postfächer freigegeben sind, ergibt sich aus IMAP LIST (sharedMailboxesFrom): kein Ordner unter dem Präfix =
// keine Freigabe = 403 ErrorAccessDenied wie bei Microsoft. Diese Liste bedient GET /me/sharedMailboxes (IdiotenCloud-
// Erweiterung, Microsoft Graph hat dafür keinen Endpunkt – Outlook erfährt es über Autodiscover) und die
// Freigabe-Prüfung des Berechtigungs-Hooks (lib/permissions.ts, Bereich "mail").
//
// Senden als: Mailcow prüft den Absender selbst (sender_acl); die Graph erlaubt als "from" nur das Postfach selbst
// oder ein freigegebenes Postfach des Aufrufers (403 ErrorSendAsDenied sonst, statt eines SMTP-Fehlers als 502).
import type { Readable } from "node:stream";
import type { Caller } from "../auth.js";
import { isSelf, lookupUser } from "../lib/identity.js";
import { AccessDenied, type SharingCheck } from "../lib/permissions.js";
import { mailHooks, type MailHooks } from "./context.js";
import type { FolderInfo, FolderStatus, MailBackend, RawMessage, SearchCriteria, SearchHit } from "./types.js";

export interface SharedMailbox {
  /** Adresse des Postfachs, klein geschrieben (so steht sie im Pfad /users/{postfach}) */
  address: string;
  /** Wurzel im eigenen IMAP-Baum, z. B. "Shared/info@wolke.example/" */
  root: string;
  delimiter: string;
  /** Zahl der freigegebenen Ordner */
  folders: number;
}

/**
 * Freigegebene Postfächer aus einer Ordnerliste: Ordner fremder Namensräume ("<präfix><postfach><trenner><ordner>"),
 * gruppiert nach Postfach. Der Knoten des Postfachs selbst ist bei Dovecot \Noselect und fehlt in der Liste.
 */
export function sharedMailboxesFrom(all: FolderInfo[]): SharedMailbox[] {
  const out = new Map<string, SharedMailbox>();
  for (const f of all) {
    if (!f.foreign || !f.sharedPrefix || !f.path.startsWith(f.sharedPrefix)) continue;
    const delimiter = f.delimiter || "/";
    const rest = f.path.slice(f.sharedPrefix.length);
    const i = rest.indexOf(delimiter);
    if (i <= 0 || i === rest.length - delimiter.length) continue;
    const listed = rest.slice(0, i);
    const address = listed.toLowerCase();
    const m = out.get(address);
    if (m) m.folders++;
    else out.set(address, { address, root: `${f.sharedPrefix}${listed}${delimiter}`, delimiter, folders: 1 });
  }
  return [...out.values()].sort((a, b) => a.address.localeCompare(b.address));
}

/**
 * Dovecot meldet SPECIAL-USE nur für Ordner des eigenen Namensraums (Mailcow definiert \Sent usw. nur dort). Für die
 * Standardordner eines freigegebenen Postfachs gelten daher die Mailcow-Namen (und gängige Varianten) als Rückfall.
 */
const SPECIAL_BY_NAME: Record<string, string> = {
  sent: "\\Sent", "sent items": "\\Sent", "sent messages": "\\Sent",
  drafts: "\\Drafts",
  junk: "\\Junk", spam: "\\Junk", "junk e-mail": "\\Junk", "junk email": "\\Junk",
  trash: "\\Trash", "deleted items": "\\Trash", "deleted messages": "\\Trash",
  archive: "\\Archive", archives: "\\Archive",
};
export function guessSpecialUse(path: string, delimiter: string): string | undefined {
  if (delimiter && path.includes(delimiter)) return undefined; // nur oberste Ebene
  return SPECIAL_BY_NAME[path.toLowerCase()];
}

/**
 * Postfach eines anderen Benutzers über die eigene IMAP-Anmeldung: jeder Pfad wird unter die Wurzel des geteilten
 * Namensraums gelegt; Auflisten liefert nur die Ordner dieses Postfachs mit relativen Pfaden. Ohne Freigabe (keine
 * Ordner) scheitert jeder Zugriff mit 403.
 */
export class SharedMailBackend implements MailBackend {
  readonly address: string;
  /** nach dem ersten LIST bekannt; undefined = (noch) nicht gelistet, "" = keine Freigabe */
  private root?: string;
  private cache?: FolderInfo[];

  constructor(private readonly own: MailBackend, address: string) {
    this.address = address.toLowerCase();
  }

  get connected() { return this.own.connected; }
  /** Ordner entstehen direkt unter der Wurzel des Postfachs (kein "INBOX."-Präfix) */
  readonly namespacePrefix = "";

  async listFolders(): Promise<FolderInfo[]> {
    const all = await this.own.listFolders();
    const box = sharedMailboxesFrom(all).find((m) => m.address === this.address);
    if (!box) {
      this.root = "";
      return (this.cache = []);
    }
    this.root = box.root;
    this.cache = all
      .filter((f) => f.path.startsWith(box.root) && f.path.length > box.root.length)
      .map((f) => {
        const { foreign: _foreign, sharedPrefix: _prefix, ...rest } = f;
        const path = f.path.slice(box.root.length);
        return { ...rest, path, specialUse: f.specialUse ?? guessSpecialUse(path, f.delimiter) };
      });
    return this.cache;
  }

  /** Voller IMAP-Pfad; ohne Freigabe 403 */
  private async p(path: string): Promise<string> {
    if (this.root === undefined) await this.listFolders();
    if (!this.root) throw AccessDenied();
    return this.root + path;
  }
  private forget() { this.cache = undefined; }

  async status(path: string): Promise<FolderStatus> { return this.own.status(await this.p(path)); }
  async createFolder(path: string) { await this.own.createFolder(await this.p(path)); this.forget(); }
  async renameFolder(from: string, to: string) { await this.own.renameFolder(await this.p(from), await this.p(to)); this.forget(); }
  async deleteFolder(path: string) { await this.own.deleteFolder(await this.p(path)); this.forget(); }
  async search(path: string, criteria: SearchCriteria): Promise<SearchHit[]> { return this.own.search(await this.p(path), criteria); }
  async fetch(path: string, uids: number[], opts?: { maxSourceBytes?: number; source?: false }): Promise<RawMessage[]> { return this.own.fetch(await this.p(path), uids, opts); }
  async headerFields(path: string, uids: number[], fields: string[]) { return this.own.headerFields(await this.p(path), uids, fields); }
  async openSource(path: string, uid: number): Promise<Readable | undefined> { return this.own.openSource(await this.p(path), uid); }
  async addFlags(path: string, uids: number[], flags: string[]) { return this.own.addFlags(await this.p(path), uids, flags); }
  async removeFlags(path: string, uids: number[], flags: string[]) { return this.own.removeFlags(await this.p(path), uids, flags); }
  async move(path: string, uids: number[], dest: string) { return this.own.move(await this.p(path), uids, await this.p(dest)); }
  async copy(path: string, uids: number[], dest: string) { return this.own.copy(await this.p(path), uids, await this.p(dest)); }
  async append(path: string, raw: Buffer, flags: string[], date?: Date) { return this.own.append(await this.p(path), raw, flags, date); }
  async expunge(path: string, uids: number[]) { return this.own.expunge(await this.p(path), uids); }
  async changedSince(path: string, modseq: number) { return this.own.changedSince(await this.p(path), modseq); }
  /** SMTP mit der Anmeldung des Aufrufers; der Umschlag-Absender ist das freigegebene Postfach (Mailcow: sender_acl) */
  send(raw: Buffer, envelope: { from: string; to: string[] }) { return this.own.send(raw, envelope); }
  close() { return this.own.close(); }
}

/** Adresse zu einer userId: Adresse direkt, sonst (Keycloak-ID/Benutzername) über das Verzeichnis, wenn erreichbar. */
async function addressOf(userId: string): Promise<string> {
  const v = userId.trim().toLowerCase();
  if (v.includes("@")) return v;
  const u = await lookupUser(v).catch(() => undefined);
  return u?.mail ?? v;
}

/**
 * Postfach-Adapter für eine Anfrage: eigenes Postfach bzw. Anwendung (eigener Zugang des Zielpostfachs) wie bisher;
 * ein delegierter Aufrufer auf einem fremden Postfach bekommt dessen Freigabe über seine eigene Anmeldung (shared).
 */
export async function openMailBackend(h: MailHooks, caller: Caller, mailbox?: string): Promise<{ mb: MailBackend; shared?: string }> {
  if (mailbox === undefined || caller.app || isSelf(caller, mailbox)) return { mb: await h.backend(caller, mailbox) };
  const address = await addressOf(mailbox);
  const own = await h.backend(caller);
  const mb = new SharedMailBackend(own, address);
  let ok = false;
  try {
    ok = (await mb.listFolders()).length > 0;
  } finally {
    if (!ok) await own.close().catch(() => undefined);
  }
  if (!ok) throw AccessDenied();
  return { mb, shared: address };
}

// ---------------------------------------------------------------- Liste der Freigaben (kurz gemerkt)
const TTL_MS = 20_000;
const known = new Map<string, { at: number; list: SharedMailbox[] }>();

/** Freigegebene Postfächer des Aufrufers (IMAP LIST des eigenen Kontos), je Benutzer kurz zwischengespeichert. */
export async function sharedMailboxesOf(caller: Caller): Promise<SharedMailbox[]> {
  const c = known.get(caller.id);
  if (c && Date.now() - c.at < TTL_MS) return c.list;
  const mb = await mailHooks().backend(caller);
  let list: SharedMailbox[];
  try {
    list = sharedMailboxesFrom(await mb.listFolders());
  } finally {
    await mb.close().catch(() => undefined);
  }
  known.set(caller.id, { at: Date.now(), list });
  if (known.size > 5000) for (const [k, e] of known) if (Date.now() - e.at > TTL_MS) known.delete(k);
  return list;
}

export async function isSharedMailboxOf(caller: Caller, userId: string): Promise<boolean> {
  if (caller.app) return false;
  const address = await addressOf(userId);
  return (await sharedMailboxesOf(caller)).some((m) => m.address === address);
}

/** Freigabe-Prüfung für lib/permissions.ts: delegiert, Bereich Mail, Postfach steht in der eigenen Shared-Liste. */
export const mailSharingCheck: SharingCheck = async (caller, userId, area) => area === "mail" && isSharedMailboxOf(caller, userId);

/** Für Tests: gemerkte Listen verwerfen. */
export function forgetSharedMailboxes() {
  known.clear();
}
