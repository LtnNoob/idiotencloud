// Echte Umsetzung des MailBackend: IMAP über imapflow, Versand über nodemailer (SMTP 587, STARTTLS).
// Die Zugangsdaten kommen ausschliesslich aus services().mail(caller, mailbox) bzw. mail/external.ts.
// Fremde Server (weitere E-Mail-Konten) gelten als feindlich: Grössengrenzen je Antwort, Byte-Budget und harte Frist
// je Anfrage, höchstens poolMax Verbindungen je Konto (Warteschlange), SMTP-Eingang gekappt, AUTH erzwungen.
import { createHash } from "node:crypto";
import net from "node:net";
import { rootCertificates } from "node:tls";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { Readable } from "node:stream";
import { GraphError, Upstream } from "../errors.js";
import type { MailAccess } from "../lib/services.js";
import { externalError, scrubSecret } from "./mailerror.js";
import type { FolderInfo, FolderStatus, MailBackend, RawMessage, SearchCriteria, SearchHit } from "./types.js";

// schmale Sicht auf imapflow (unabhängig von dessen Typversion)
interface Lock { release(): void }
interface FetchObj { uid: number; flags?: Set<string>; internalDate?: Date | string; size?: number; source?: Buffer; headers?: Buffer; modseq?: bigint | number }
interface NsEntry { prefix: string; delimiter: string | null }
interface ImapLike {
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  list(): Promise<{ path: string; name: string; delimiter: string; specialUse?: string; flags?: Set<string> }[]>;
  status(path: string, q: Record<string, boolean>): Promise<{ messages?: number; unseen?: number; uidValidity?: bigint | number; highestModseq?: bigint | number }>;
  mailboxCreate(path: string): Promise<unknown>;
  mailboxRename(from: string, to: string): Promise<unknown>;
  mailboxDelete(path: string): Promise<unknown>;
  getMailboxLock(path: string): Promise<Lock>;
  mailbox: false | { uidValidity?: bigint | number };
  search(q: SearchCriteria, o: { uid: true }): Promise<number[] | false>;
  fetchAll(range: string | number[], q: Record<string, unknown>, o: Record<string, unknown>): Promise<FetchObj[]>;
  messageFlagsAdd(range: number[], flags: string[], o: { uid: true }): Promise<boolean>;
  messageFlagsRemove(range: number[], flags: string[], o: { uid: true }): Promise<boolean>;
  messageMove(range: number[], dest: string, o: { uid: true }): Promise<false | { uidMap?: Map<number, number> }>;
  messageCopy(range: number[], dest: string, o: { uid: true }): Promise<false | { uidMap?: Map<number, number> }>;
  messageDelete(range: number[], o: { uid: true }): Promise<boolean>;
  append(path: string, content: Buffer, flags: string[], idate?: Date): Promise<false | { uid?: number; uidValidity?: bigint | number }>;
  download(range: string, part: string | undefined, o: { uid: true; chunkSize?: number }): Promise<{ content?: Readable }>;
  on(ev: "error" | "close", fn: (e?: Error) => void): unknown;
  noop(): Promise<unknown>;
  usable?: boolean;
  /** NAMESPACE (imapflow): persönlicher, fremder und geteilter Namensraum */
  namespaces?: { personal?: NsEntry[] | false; other?: NsEntry[] | false; shared?: NsEntry[] | false };
  socket?: { bytesRead?: number };
}

const num = (v: bigint | number | undefined) => (v === undefined ? undefined : Number(v));
const envNum = (name: string, d: number) => Number(process.env[name] ?? d);

// ---------------------------------------------------------------- Grenzen für fremde Server
export interface ExternalLimits {
  /** grösstes einzelnes Literal (imapflow maxLiteralSize) */
  maxLiteralSize: number;
  /** grösste einzelne Antwort, auch eine Zeile ohne Ende (imapflow maxResponseSize, über maxLiteralSize) */
  maxResponseSize: number;
  /** Bytes, die eine Anfrage insgesamt von einem fremden IMAP-Server lesen darf (Summe aller Antworten) */
  requestBytes: number;
  /** harte Frist je IMAP-Vorgang (Anmelden, Befehl), unabhängig davon, ob der Server tröpfelnd sendet */
  opMs: number;
  /** harte Frist je Datenstrom (Rohmail/Anhang) */
  streamMs: number;
  /** harte Frist je SMTP-Sitzung (verify oder Versand) */
  smtpMs: number;
  /** Bytes, die ein SMTP-Server insgesamt senden darf (Antworten sind klein; begrenzt z. B. endlose EHLO-Zeilen) */
  smtpInboundBytes: number;
  /** höchstens so viele Ordner eines fremden Kontos */
  maxFolders: number;
  /** so lange wartet eine Anfrage auf eine freie Verbindung des Kontos */
  queueMs: number;
}

const defaultLimits = (): ExternalLimits => ({
  // Vorgabe 10.11.: 150 MB wie die grössten Anhänge (Upload-Sitzung); eine Antwort darf etwas darüber liegen
  maxLiteralSize: 150 * 1024 * 1024,
  maxResponseSize: 160 * 1024 * 1024,
  // nie unter der Antwortgrenze, sonst liesse sich eine erlaubte grosse Nachricht nicht abrufen
  requestBytes: Math.max(envNum("EXTERNAL_MAIL_MAX_REQUEST_BYTES", 256 * 1024 * 1024), 160 * 1024 * 1024 + 16 * 1024 * 1024),
  opMs: envNum("EXTERNAL_MAIL_OP_TIMEOUT_MS", 120_000),
  streamMs: 10 * 60_000,
  smtpMs: 180_000,
  smtpInboundBytes: 1024 * 1024,
  maxFolders: 5000,
  queueMs: 30_000,
});
let limits = defaultLimits();
/** Nur für zusätzliche Wurzelzertifikate in Tests (fremde Server sonst nur gegen die öffentlichen Wurzeln). */
let testCa: string | undefined;

/** Tests: Grenzen verkleinern bzw. eine eigene Test-CA zulassen; ohne Argument zurück auf die Vorgaben. */
export function setExternalMailTestOverrides(o?: { limits?: Partial<ExternalLimits>; ca?: string }) {
  limits = { ...defaultLimits(), ...(o?.limits ?? {}) };
  testCa = o?.ca;
}
export const externalLimits = () => limits;

/**
 * Wurzeln für fremde Server: nur die öffentlichen (Node-Liste), nicht die interne CA aus NODE_EXTRA_CA_CERTS –
 * ein fremdes Postfach hat ein öffentlich ausgestelltes Zertifikat.
 */
const externalCa = () => (testCa ? [...rootCertificates, testCa] : [...rootCertificates]);

// ---------------------------------------------------------------- Verbindungs-Pool
// Anmelden (TLS + LOGIN) kostet ~350 ms je Anfrage. Angemeldete Verbindungen werden daher je Postfach-Zugang
// wiederverwendet: jede Verbindung gehört immer nur einem ImapBackend (also einer Anfrage) zur Zeit, nach der
// Anfrage ruht sie bis IDLE_MS im Pool. Nach einem Fehler wird sie nie zurückgelegt, sondern abgemeldet.
// Fremde Konten: höchstens poolMax offene Verbindungen je Konto (Pool und laufende zusammen), weitere Anfragen warten.
interface PoolConn { client: ImapLike; ready: Promise<void>; key: string; tag?: string; busy: boolean; dead: boolean; counted: boolean; idle?: NodeJS.Timeout; reused: boolean }
const pool = new Map<string, PoolConn[]>();
const POOL_MAX = Number(process.env.MAIL_IMAP_POOL ?? 4);
const IDLE_MS = 60_000;
/** offene Verbindungen je Pool-Gruppe (fremdes Konto) und Wartende */
const open = new Map<string, number>();
const waiters = new Map<string, (() => void)[]>();

// Fremde Konten: Schlüssel ohne IP (der Name kann bei jeder Anfrage anders aufgelöst werden; eine Verbindung im Pool
// ging bereits an eine geprüfte Adresse), dafür mit Pool-Gruppe und Zertifikatsname
const poolKey = (a: MailAccess) =>
  createHash("sha256")
    .update(a.external ? `ext\0${a.external.poolTag}\0${a.external.servername}\0${a.imapPort}\0${a.external.starttls}\0${a.user}\0${a.pass}` : `${a.host}\0${a.imapPort}\0${a.secure}\0${a.user}\0${a.pass}`)
    .digest("base64url");

/** Verbindungsoptionen für imapflow; fremde Konten: TLS Pflicht (direkt oder STARTTLS erzwungen), Zertifikat immer geprüft, Grössengrenzen. */
export function imapOptions(acc: MailAccess): Record<string, unknown> {
  const base = {
    host: acc.host,
    port: acc.imapPort,
    auth: { user: acc.user, pass: acc.pass },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 120_000,
  };
  const x = acc.external;
  if (!x) return { ...base, secure: acc.secure };
  return {
    ...base,
    secure: !x.starttls,
    doSTARTTLS: x.starttls ? true : undefined,
    servername: x.servername,
    maxLiteralSize: limits.maxLiteralSize,
    maxResponseSize: limits.maxResponseSize,
    tls: { rejectUnauthorized: true, servername: x.servername, minVersion: "TLSv1.2", ca: externalCa() },
  };
}

/** Versandoptionen für nodemailer; fremde Konten mit geprüfter IP, SNI, erzwungenem TLS und erzwungener Anmeldung. */
export function smtpOptions(acc: MailAccess, ext?: { host: string; servername: string; port: number; secure: boolean }): Record<string, unknown> {
  const base = { auth: { user: acc.user, pass: acc.pass }, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 180_000 };
  if (!ext) return { ...base, host: acc.host, port: acc.smtpPort, secure: acc.smtpPort === 465, requireTLS: acc.smtpPort === 587 };
  return {
    ...base,
    host: ext.host,
    port: ext.port,
    secure: ext.secure,
    requireTLS: !ext.secure,
    ignoreTLS: false,
    // ohne AUTH-Angebot nicht einfach ohne Anmeldung senden (sonst offenes Relais mit beliebigem Absender)
    forceAuth: true,
    servername: ext.servername,
    tls: { rejectUnauthorized: true, servername: ext.servername, minVersion: "TLSv1.2", ca: externalCa() },
  };
}

/**
 * SMTP-Sitzung zu einem fremden Server mit eigenem Socket: Eingang gekappt (smtpInboundBytes, auch vor STARTTLS –
 * nodemailer sammelt unvollständige Zeilen sonst ohne Grenze), harte Gesamtfrist (smtpMs). fn bekommt den Transport.
 */
export async function withExternalSmtp<T>(acc: MailAccess, ext: { host: string; servername: string; port: number; secure: boolean; label: string }, fn: (t: nodemailer.Transporter) => Promise<T>): Promise<T> {
  let sock: net.Socket | undefined;
  let watch: NodeJS.Timeout | undefined;
  const fail = (why: string) => { sock?.destroy(Object.assign(new Error(why), { code: "ECONNECTION" })); };
  const opts = {
    ...smtpOptions(acc, ext),
    getSocket: (_o: unknown, cb: (err: Error | null, s?: { connection: net.Socket }) => void) => {
      const s = net.connect({ host: ext.host, port: ext.port });
      sock = s;
      const done = (err: Error | null) => { s.removeAllListeners("connect"); cb(err, err ? undefined : { connection: s }); };
      s.once("connect", () => done(null));
      s.once("error", (e) => done(e));
      // Zähler auf dem rohen Socket (zählt auch nach STARTTLS weiter, die TLS-Schicht liest darüber)
      watch = setInterval(() => { if ((s.bytesRead ?? 0) > limits.smtpInboundBytes) fail("SMTP-Antworten zu gross"); }, 50);
      watch.unref();
    },
  };
  const t = nodemailer.createTransport(opts as Parameters<typeof nodemailer.createTransport>[0]);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => { fail("SMTP-Frist überschritten"); t.close(); reject(Object.assign(new Error("SMTP timeout"), { code: "ETIMEDOUT" })); }, limits.smtpMs);
      timer.unref();
      fn(t).then(resolve, reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (watch) clearInterval(watch);
    t.close();
    sock?.destroy();
  }
}

/** Alle Verbindungen einer Pool-Gruppe abmelden (fremdes Konto entfernt oder Zugang geändert). */
export async function closeImapPoolTag(tag: string): Promise<number> {
  const hit = [...pool.values()].flat().filter((p) => p.tag === tag);
  for (const p of hit) if (p.busy) unpool(p); // läuft noch: nach der Anfrage nicht zurücklegen, sondern abmelden
  await Promise.all(hit.filter((p) => !p.busy).map((p) => logoutConn(p)));
  return hit.length;
}

/** Offene Verbindungen einer Pool-Gruppe (Tests, Betrieb). */
export const openConnections = (tag: string) => open.get(tag) ?? 0;

function wake(tag: string | undefined) {
  if (!tag) return;
  const w = waiters.get(tag);
  const next = w?.shift();
  if (w && !w.length) waiters.delete(tag);
  next?.();
}

/** aus dem Pool nehmen (wird nicht mehr wiederverwendet), zählt aber weiter als offen */
function unpool(p: PoolConn) {
  p.dead = true;
  if (p.idle) clearTimeout(p.idle);
  const list = pool.get(p.key);
  if (list) {
    const i = list.indexOf(p);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) pool.delete(p.key);
  }
}

/** Verbindung ist zu: aus dem Pool und aus der Zählung (einmalig), Wartende wecken */
function closed(p: PoolConn) {
  unpool(p);
  if (!p.counted || !p.tag) return;
  p.counted = false;
  const n = (open.get(p.tag) ?? 1) - 1;
  if (n > 0) open.set(p.tag, n); else open.delete(p.tag);
  wake(p.tag);
}

function newConn(acc: MailAccess, key: string, pooled: boolean): PoolConn {
  const client = new ImapFlow(imapOptions(acc) as unknown as ConstructorParameters<typeof ImapFlow>[0]) as unknown as ImapLike;
  const tag = acc.external?.poolTag;
  const p: PoolConn = { client, ready: Promise.resolve(), key, tag, busy: true, dead: false, counted: !!tag, reused: false };
  if (tag) open.set(tag, (open.get(tag) ?? 0) + 1);
  // ohne Zuhörer würde ein späterer Verbindungsfehler ("error"-Ereignis) den ganzen Prozess beenden
  client.on("error", () => closed(p));
  client.on("close", () => closed(p));
  p.ready = client.connect();
  p.ready.catch(() => closed(p));
  if (pooled) {
    const list = pool.get(key) ?? [];
    list.push(p);
    pool.set(key, list);
  }
  return p;
}

function take(p: PoolConn): PoolConn {
  p.busy = true;
  p.reused = true;
  if (p.idle) clearTimeout(p.idle);
  p.idle = undefined;
  return p;
}

const PoolBusy = (host: string) => new GraphError(503, "ErrorExternalServerBusy", "mail.externalBusy", { host });

async function acquire(acc: MailAccess): Promise<PoolConn> {
  const key = poolKey(acc);
  for (;;) {
    const list = pool.get(key) ?? [];
    const free = list.find((p) => !p.busy && !p.dead && p.client.usable !== false);
    if (free) return take(free);
    const x = acc.external;
    if (!x) return newConn(acc, key, POOL_MAX > 0 && list.length < POOL_MAX);
    if ((open.get(x.poolTag) ?? 0) < x.poolMax) return newConn(acc, key, true);
    // Platz frei machen: ruhende Verbindung derselben Gruppe mit anderem Zugang (z. B. altes Passwort)
    const stale = [...pool.values()].flat().find((p) => p.tag === x.poolTag && p.key !== key && !p.busy);
    if (stale) { await logoutConn(stale); continue; }
    await new Promise<void>((resolve, reject) => {
      const w = waiters.get(x.poolTag) ?? [];
      const t = setTimeout(() => { const i = w.indexOf(go); if (i >= 0) w.splice(i, 1); reject(PoolBusy(x.label)); }, limits.queueMs);
      t.unref();
      const go = () => { clearTimeout(t); resolve(); };
      w.push(go);
      waiters.set(x.poolTag, w);
    });
  }
}

async function logoutConn(p: PoolConn) {
  closed(p);
  try {
    await p.client.logout();
  } catch {
    try { p.client.close(); } catch { /* egal */ }
  }
}

function release(p: PoolConn, tainted: boolean) {
  const pooled = pool.get(p.key)?.includes(p);
  if (!pooled || tainted || p.dead || p.client.usable === false) return logoutConn(p);
  p.busy = false;
  p.idle = setTimeout(() => void logoutConn(p), IDLE_MS);
  p.idle.unref();
  wake(p.tag);
}

/** Alle Verbindungen des Pools abmelden (beim Beenden des Dienstes, nachdem laufende Anfragen fertig sind). */
export async function closeImapPool(): Promise<void> {
  await Promise.all([...pool.values()].flat().map((p) => logoutConn(p)));
}

/** Message-ID aus den Kopfzeilen einer Rohmail (für APPEND ohne UIDPLUS). */
function messageIdOfRaw(raw: Buffer): string | undefined {
  const head = raw.subarray(0, 64 * 1024).toString("latin1").split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
  return /^message-id:\s*(<[^>\s]+>)/im.exec(head)?.[1];
}

const SHARED_PREFIX = "Shared/";

export class ImapBackend implements MailBackend {
  readonly address: string;
  private conn?: PoolConn;
  private connP?: Promise<PoolConn>;
  /** nach einem Fehler wird die Verbindung nicht in den Pool zurückgelegt */
  private tainted = false;
  private openStreams = 0;
  /** true, sobald eine IMAP-Anmeldung in dieser Anfrage gelungen ist (Status eines fremden Kontos) */
  connected = false;
  /** Präfix des persönlichen Namensraums (z. B. "INBOX."), nach der ersten Verbindung bekannt */
  namespacePrefix?: string;
  /** gelesene Bytes des Sockets zu Beginn der Anfrage (Byte-Budget fremder Server) */
  private bytesAtStart?: number;
  private budget?: NodeJS.Timeout;

  /** Name in Fehlermeldungen: Mailcow oder der fremde Host */
  private readonly label: string;

  constructor(private readonly acc: MailAccess) {
    this.address = acc.address ?? acc.user;
    this.label = acc.external ? acc.external.label : "Mailcow IMAP";
  }

  /** Rohtext des Servers ohne Zugangsdaten */
  private raw(e: unknown) {
    const m = (e as Error)?.message ?? String(e);
    return this.acc.external ? scrubSecret(m, [this.acc.pass, this.acc.user]) : m;
  }

  private kill(reason: string) {
    this.tainted = true;
    try { this.conn?.client.close(); } catch { /* schon zu */ }
    void reason;
  }

  /** Fremde Server: harte Frist je Vorgang (Timer schliesst die Verbindung, die Anfrage endet mit Fehler). */
  private deadline<T>(p: Promise<T>, ms = limits.opMs): Promise<T> {
    if (!this.acc.external) return p;
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        this.kill("Frist");
        reject(externalError(Object.assign(new Error("operation timeout"), { code: "ETIMEDOUT" }), this.label, this.acc.imapPort));
      }, ms);
      t.unref();
      p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  /** Fremde Server: Byte-Budget je Anfrage über den Socket-Zähler (deckt LIST, SEARCH, FETCH und Datenströme ab). */
  private watchBudget(c: ImapLike) {
    if (!this.acc.external || this.budget) return;
    this.bytesAtStart = c.socket?.bytesRead ?? 0;
    this.budget = setInterval(() => {
      const now = c.socket?.bytesRead ?? 0;
      if (now - (this.bytesAtStart ?? 0) > limits.requestBytes) {
        this.overBudget = true;
        this.kill("Byte-Budget");
      }
    }, 50);
    this.budget.unref();
  }
  private overBudget = false;

  private async c(): Promise<ImapLike> {
    this.connP ??= acquire(this.acc);
    try {
      this.conn = await this.deadline(this.connP);
      await this.deadline(this.conn.ready);
    } catch (e) {
      this.tainted = true;
      if (e instanceof GraphError) throw e;
      if (this.acc.external) throw externalError(e, this.label, this.acc.imapPort);
      throw Upstream(this.label, this.raw(e));
    }
    this.connected = true;
    const c = this.conn.client;
    this.namespacePrefix ??= (c.namespaces?.personal || [])[0]?.prefix ?? "";
    this.watchBudget(c);
    return c;
  }

  private fail(e: unknown, prefix = ""): never {
    this.tainted = true;
    if (this.overBudget) throw new GraphError(502, "ErrorExternalResponseTooLarge", "mail.externalTooLarge", { host: this.label });
    if (e instanceof GraphError) throw e;
    throw Upstream(this.label, `${prefix}${this.raw(e)}`);
  }

  /**
   * Eine wiederverwendete Verbindung hat den Ordner evtl. noch aus einer früheren Anfrage ausgewählt. Dovecot
   * meldet Löschungen anderer Sitzungen nicht während UID SEARCH/FETCH (RFC 3501 7.4.1) und STATUS liest die
   * alte Sicht: einmal je Anfrage und Ordner NOOP schicken, damit Suche, Delta und Zähler frisch sind.
   */
  private synced = new Set<string>();
  private async sync(c: ImapLike, path: string) {
    if (this.synced.has(path)) return;
    this.synced.add(path);
    const sel = c.mailbox as false | { path?: string };
    if (this.conn?.reused && sel && sel.path === path) await c.noop();
  }

  private async inBox<T>(path: string, fn: (c: ImapLike) => Promise<T>): Promise<T> {
    const c = await this.c();
    let lock: Lock;
    try {
      lock = await this.deadline(c.getMailboxLock(path));
      await this.deadline(this.sync(c, path));
    } catch (e) {
      return this.fail(e, `${path}: `);
    }
    try {
      return await this.deadline(fn(c));
    } catch (e) {
      return this.fail(e);
    } finally {
      lock.release();
    }
  }

  private async wrap<T>(fn: (c: ImapLike) => Promise<T>): Promise<T> {
    const c = await this.c();
    try {
      return await this.deadline(fn(c));
    } catch (e) {
      return this.fail(e);
    }
  }

  listFolders(): Promise<FolderInfo[]> {
    return this.wrap(async (c) => {
      // fremde und geteilte Namensräume (NAMESPACE, sonst Dovecot-Vorgabe "Shared/") sind nicht Teil des eigenen Baums
      const foreign = [...(c.namespaces?.other || []), ...(c.namespaces?.shared || [])].map((n) => n.prefix).filter(Boolean);
      if (!foreign.length) foreign.push(SHARED_PREFIX);
      const out = (await c.list())
        .filter((f) => !f.flags?.has("\\Noselect") && !f.flags?.has("\\NonExistent"))
        .map((f): FolderInfo => {
          const prefix = foreign.find((p) => f.path.startsWith(p));
          return {
            path: f.path, name: f.name, delimiter: f.delimiter, specialUse: f.specialUse,
            ...(prefix ? { foreign: true, sharedPrefix: prefix } : {}),
          };
        });
      return this.acc.external ? out.slice(0, limits.maxFolders) : out;
    });
  }

  status(path: string): Promise<FolderStatus> {
    return this.wrap(async (c) => {
      await this.sync(c, path);
      const s = await c.status(path, { messages: true, unseen: true, uidValidity: true, highestModseq: true });
      return { messages: s.messages ?? 0, unseen: s.unseen ?? 0, uidValidity: num(s.uidValidity) ?? 0, highestModseq: num(s.highestModseq) };
    });
  }

  createFolder(path: string) { return this.wrap(async (c) => { await c.mailboxCreate(path); }); }
  renameFolder(from: string, to: string) { return this.wrap(async (c) => { await c.mailboxRename(from, to); }); }
  deleteFolder(path: string) { return this.wrap(async (c) => { await c.mailboxDelete(path); }); }

  search(path: string, criteria: SearchCriteria): Promise<SearchHit[]> {
    return this.inBox(path, async (c) => {
      const uids = (await c.search(criteria, { uid: true })) || [];
      if (!uids.length) return [];
      const rows = await c.fetchAll(uids, { uid: true, internalDate: true }, { uid: true });
      return rows.map((r) => ({ uid: r.uid, date: new Date(r.internalDate ?? 0) }));
    });
  }

  fetch(path: string, uids: number[], opts: { maxSourceBytes?: number; source?: false } = {}): Promise<RawMessage[]> {
    if (!uids.length) return Promise.resolve([]);
    // Teilabholung BODY.PEEK[]<0.n>: grosse Nachrichten nicht ganz übertragen, wenn nur angezeigt wird;
    // source: false = gar kein Quelltext (nur Flags, Datum, Grösse – z. B. zum Markieren)
    const source = opts.source === false ? undefined : opts.maxSourceBytes !== undefined ? { start: 0, maxLength: opts.maxSourceBytes } : true;
    return this.inBox(path, async (c) => {
      const rows = await c.fetchAll(uids, { uid: true, flags: true, internalDate: true, size: true, ...(source ? { source } : {}) }, { uid: true });
      return rows.map((r) => ({
        uid: r.uid,
        flags: [...(r.flags ?? [])],
        internalDate: new Date(r.internalDate ?? 0),
        size: r.size ?? r.source?.length ?? 0,
        source: r.source ?? Buffer.alloc(0),
        modseq: num(r.modseq),
      }));
    });
  }

  headerFields(path: string, uids: number[], fields: string[]): Promise<{ uid: number; date: Date; headers: Buffer }[]> {
    if (!uids.length) return Promise.resolve([]);
    return this.inBox(path, async (c) => {
      const out: { uid: number; date: Date; headers: Buffer }[] = [];
      // in Stücken, damit die FETCH-Zeile kurz bleibt
      for (let i = 0; i < uids.length; i += 1000) {
        const rows = await c.fetchAll(uids.slice(i, i + 1000), { uid: true, internalDate: true, headers: fields }, { uid: true });
        for (const r of rows) out.push({ uid: r.uid, date: new Date(r.internalDate ?? 0), headers: r.headers ?? Buffer.alloc(0) });
      }
      return out;
    });
  }

  async openSource(path: string, uid: number): Promise<Readable | undefined> {
    const c = await this.c();
    let lock: Lock;
    try {
      lock = await this.deadline(c.getMailboxLock(path));
    } catch (e) {
      return this.fail(e, `${path}: `);
    }
    let content: Readable | undefined;
    try {
      // grosse Stücke: weniger Rundreisen bei Anhängen bis 150 MB
      content = (await this.deadline(c.download(String(uid), undefined, { uid: true, chunkSize: 4 * 1024 * 1024 }))).content;
    } catch (e) {
      lock.release();
      return this.fail(e);
    }
    if (!content) {
      lock.release();
      return undefined;
    }
    let released = false;
    let ended = false;
    this.openStreams++;
    const stream = content;
    // fremde Server: auch ein tröpfelnder Datenstrom endet nach streamMs
    const stop = this.acc.external ? setTimeout(() => { this.kill("Frist Datenstrom"); stream.destroy(new Error("stream timeout")); }, limits.streamMs) : undefined;
    stop?.unref();
    const free = () => {
      if (released) return;
      released = true;
      if (stop) clearTimeout(stop);
      this.openStreams--;
      // vorzeitig abgebrochen (Client weg): Verbindung nicht wiederverwenden, der Abruf läuft evtl. noch
      if (!ended) this.tainted = true;
      lock.release();
    };
    content.once("end", () => { ended = true; free(); });
    content.once("close", free);
    content.once("error", free);
    return content;
  }

  addFlags(path: string, uids: number[], flags: string[]) {
    return this.inBox(path, async (c) => { if (uids.length && flags.length) await c.messageFlagsAdd(uids, flags, { uid: true }); });
  }
  removeFlags(path: string, uids: number[], flags: string[]) {
    return this.inBox(path, async (c) => { if (uids.length && flags.length) await c.messageFlagsRemove(uids, flags, { uid: true }); });
  }

  move(path: string, uids: number[], dest: string) {
    return this.inBox(path, async (c) => { const r = await c.messageMove(uids, dest, { uid: true }); return (r && r.uidMap) || new Map<number, number>(); });
  }
  copy(path: string, uids: number[], dest: string) {
    return this.inBox(path, async (c) => { const r = await c.messageCopy(uids, dest, { uid: true }); return (r && r.uidMap) || new Map<number, number>(); });
  }

  /** APPEND; ohne UIDPLUS-Antwort wird die neue UID über die Message-ID gesucht (neueste Treffer). */
  async append(path: string, raw: Buffer, flags: string[], date?: Date) {
    const r = await this.wrap(async (c) => c.append(path, raw, flags, date));
    if (r && r.uid) return { uid: r.uid, uidValidity: num(r.uidValidity) ?? 0 };
    const mid = messageIdOfRaw(raw);
    if (!mid) return this.fail(new Error("APPEND ohne UIDPLUS-Antwort und ohne Message-ID"));
    return this.inBox(path, async (c) => {
      const uids = (await c.search({ header: { "message-id": mid } }, { uid: true })) || [];
      const uid = Math.max(0, ...uids);
      if (!uid) throw new Error("APPEND ohne UIDPLUS-Antwort, Nachricht nicht wiedergefunden");
      const st = await c.status(path, { uidValidity: true });
      return { uid, uidValidity: num(st.uidValidity) ?? 0 };
    });
  }

  expunge(path: string, uids: number[]) {
    return this.inBox(path, async (c) => { if (uids.length) await c.messageDelete(uids, { uid: true }); });
  }

  changedSince(path: string, modseq: number): Promise<number[]> {
    return this.inBox(path, async (c) => {
      const rows = await c.fetchAll("1:*", { uid: true }, { uid: true, changedSince: BigInt(modseq) });
      return rows.map((r) => r.uid);
    });
  }

  async send(raw: Buffer, envelope: { from: string; to: string[] }): Promise<void> {
    if (!this.acc.external) {
      const t = nodemailer.createTransport(smtpOptions(this.acc) as Parameters<typeof nodemailer.createTransport>[0]);
      try {
        await t.sendMail({ envelope, raw });
      } catch (e) {
        throw Upstream("Mailcow SMTP", (e as Error).message);
      } finally {
        t.close();
      }
      return;
    }
    const ext = await this.acc.external.smtp();
    try {
      await withExternalSmtp(this.acc, ext, (t) => t.sendMail({ envelope, raw }));
    } catch (e) {
      const err = e as { code?: string };
      // Verbindung/Anmeldung: eingeordnet; vom Server abgelehnte Nachricht (5xx nach der Anmeldung): gefilterter Rohtext
      if (err.code !== "EENVELOPE" && err.code !== "EMESSAGE") throw externalError(e, ext.label, ext.port);
      throw Upstream(ext.label, this.raw(e));
    }
  }

  /** Verbindung zurück in den Pool (oder abmelden, wenn etwas schiefging). */
  async close(): Promise<void> {
    if (this.budget) { clearInterval(this.budget); this.budget = undefined; }
    const pending = this.connP;
    this.connP = undefined;
    let p = this.conn;
    this.conn = undefined;
    if (!p && pending) p = await pending.catch(() => undefined);
    if (!p) return;
    // ein nicht zu Ende gelesener Datenstrom hält noch die Ordnersperre
    if (this.openStreams > 0) this.tainted = true;
    try {
      await p.ready;
    } catch {
      return void closed(p);
    }
    await release(p, this.tainted);
  }
}
