// Weitere E-Mail-Konten eines Benutzers (Gmail, GMX, eigener IMAP/SMTP-Server …), getrennt neben dem eigenen Postfach.
// - Kontodaten im KvStore (Namensraum "mail.externalAccounts", Schlüssel "<benutzer>/<konto>"), Passwort nur im Tresor
//   (Namensraum "mail.externalAccountSecret", Name "<benutzer>/<konto>" als AAD gebunden: nicht unter anderem Konto lesbar).
// - Zugang (MailAccess) nur über netguard: geprüfte IP, Name als TLS-servername, TLS Pflicht, kleiner Pool je Konto.
// - Nur der Benutzer selbst (delegiert); das Passwort erscheint nie in Antworten, Logs oder Fehlermeldungen.
// - Nach abgelehnter Anmeldung wird das Konto bis PATCH oder /test nicht mehr angemeldet (keine Sperre beim Anbieter).
// Greppbar: "fremdkonto angelegt|geändert|entfernt|geprüft|abgelehnt|fehler|gedrosselt".
import { randomUUID } from "node:crypto";
import { ImapFlow } from "imapflow";
import type { Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound } from "../errors.js";
import type { MailAccess } from "../lib/services.js";
import { kv } from "../lib/store.js";
import { Vault } from "../lib/vault.js";
import { closeImapPoolTag, externalLimits, imapOptions, withExternalSmtp } from "./imap.js";
import type { Schluessel } from "../i18n/index.js";
import { OVERRIDES_NS } from "./inference.js";
import { classifyMailError, externalError } from "./mailerror.js";
import { checkPortSecurity, normalizeHost, resolveEndpoint, type Security } from "./netguard.js";
import { dropUploadSessionsWhere } from "./upload.js";

export const ACCOUNTS_NS = "mail.externalAccounts";
export const SECRET_NS = "mail.externalAccountSecret";

export interface ServerSettings { host: string; port: number; security: Security }

export interface ExternalAccount {
  id: string;
  /** Name der Gruppe in der Ordnerleiste (Standard: Adresse) */
  displayName: string;
  /** Absendername (Standard: Name des Benutzers) */
  senderName?: string;
  emailAddress: string;
  userName: string;
  imap: ServerSettings;
  smtp: ServerSettings;
  saveToSentItems: boolean;
  status: "ok" | "error" | "unchecked";
  /** letzter Verbindungsfehler: Graph-Fehlercode + Schlüssel der Meldung (Text je Sprache erst in der Antwort) */
  lastError?: { code: string; key: Schluessel; host: string; port?: number; dateTime: string };
  lastCheckedDateTime?: string;
  createdDateTime: string;
}

/**
 * Weitere Konten gehören allein der Person (Vorgabe 11.11.2026: "privat, nicht vom Admin lesbar und auch keinem anderen"):
 * keine Anwendung (auch nicht mit Admin-Zustimmung) und keine Keycloak-Vertretung ("als Benutzer anmelden" eines Admins,
 * Claim "impersonator" aus den Sitzungsnotizen IMPERSONATOR_*, tools/keycloak/vertretung-claim.sh). Ein /users/{id}-Weg
 * existiert nicht; der Schlüssel jedes Zugriffs ist die Benutzer-ID aus dem eigenen Token.
 */
export function ownerOnly(c: Caller): void {
  if (c.app) throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
  if (c.claims?.impersonator !== undefined) throw new GraphError(403, "ErrorAccessDenied", "auth.impersonationDenied");
}

const keyOf = (userId: string, id: string) => `${userId}/${id}`;
/** Pool-Gruppe und Ablage-Schlüssel für Relevant/Sonstige: je Benutzer und Konto getrennt (klein wie inference.ts) */
export const scopeOf = (userId: string, id: string) => `fremd:${userId}:${id}`.toLowerCase();

const MAX_ACCOUNTS = () => Number(process.env.EXTERNAL_MAIL_MAX_ACCOUNTS ?? 20);
const POOL_MAX = () => Number(process.env.EXTERNAL_MAIL_POOL ?? 2);
/** Prüfungen (Anlegen, Ändern mit Zugang, /test) je Benutzer und Viertelstunde – gegen Passwort-Durchprobieren */
const CHECKS_PER_WINDOW = () => Number(process.env.EXTERNAL_MAIL_CHECKS_PER_15MIN ?? 20);
const CHECK_WINDOW_MS = 15 * 60_000;

/** Codes, nach denen das Konto bis PATCH//test nicht mehr angemeldet wird */
const AUTH_CODES = new Set(["ErrorExternalAuthenticationFailed", "ErrorExternalAppPasswordRequired", "ErrorExternalPasswordUnreadable"]);

// ---------------------------------------------------------------- Testhaken
export interface ExternalHooks {
  /** IMAP-Anmeldung und SMTP-verify; wirft eingeordnete Fehler (mailerror.ts) */
  probe: (acc: MailAccess) => Promise<void>;
  vault: () => Vault;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

/** IMAP-Anmeldung (mit Grössengrenzen und harter Frist) und SMTP-verify (eigener Socket, gekappt, AUTH erzwungen). */
async function realProbe(acc: MailAccess): Promise<void> {
  const x = acc.external!;
  const client = new ImapFlow(imapOptions(acc) as unknown as ConstructorParameters<typeof ImapFlow>[0]);
  client.on("error", () => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => { try { client.close(); } catch { /* zu */ } reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })); }, externalLimits().opMs);
      client.connect().then(resolve, reject);
    });
    await client.logout().catch(() => {});
  } catch (e) {
    throw externalError(e, x.label, acc.imapPort, 400);
  } finally {
    if (timer) clearTimeout(timer);
    try { client.close(); } catch { /* schon zu */ }
  }
  const smtp = await x.smtp();
  try {
    await withExternalSmtp(acc, smtp, (t) => t.verify());
  } catch (e) {
    throw externalError(e, smtp.label, smtp.port, 400);
  }
}

let vaultInst: Vault | undefined;
let defaultLog: ExternalHooks["log"] = () => undefined;
const defaults = (): ExternalHooks => ({
  probe: realProbe,
  vault: () => {
    const key = config.vaultKey || process.env.GRAPH_VAULT_KEY;
    if (!key) throw new GraphError(503, "serviceNotAvailable", "mail.externalVaultMissing");
    return (vaultInst ??= new Vault(key, SECRET_NS));
  },
  log: (m, x) => defaultLog(m, x),
});
let hooks: ExternalHooks = defaults();
export function setExternalMailHooks(h: Partial<ExternalHooks>) { hooks = { ...hooks, ...h }; }
export function resetExternalMailHooks() { hooks = defaults(); vaultInst = undefined; checks.clear(); }
/** Prüfprotokoll im Betrieb: app.ts legt es auf den Fastify-Logger (greppbar "fremdkonto …", ohne Geheimnisse). */
export function setExternalMailLog(log: ExternalHooks["log"]) { defaultLog = log; }
export const externalLog = (msg: string, extra?: Record<string, unknown>) => hooks.log(msg, extra);

// ---------------------------------------------------------------- Drosselung und Sperren je Benutzer
const checks = new Map<string, number[]>();

/** Höchstens CHECKS_PER_WINDOW Prüfungen je Benutzer und Viertelstunde (je Instanz), sonst 429 mit Retry-After. */
export function countCheck(userId: string) {
  const now = Date.now();
  const list = (checks.get(userId) ?? []).filter((t) => now - t < CHECK_WINDOW_MS);
  if (list.length >= CHECKS_PER_WINDOW()) {
    hooks.log("fremdkonto gedrosselt", { benutzer: userId });
    const e = new GraphError(429, "TooManyRequests", "mail.externalTooManyChecks");
    (e as GraphError & { retryAfter?: number }).retryAfter = Math.max(1, Math.ceil((CHECK_WINDOW_MS - (now - list[0])) / 1000));
    throw e;
  }
  list.push(now);
  checks.set(userId, list);
  if (checks.size > 10_000) for (const [k, v] of checks) if (!v.some((t) => now - t < CHECK_WINDOW_MS)) checks.delete(k);
}

/** Je Benutzer nacheinander (Doppelklick: keine doppelten Konten, Grenze hält) */
const locks = new Map<string, Promise<unknown>>();
async function serial<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(userId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(userId, tail);
  try { return await run; } finally { if (locks.get(userId) === tail) locks.delete(userId); }
}

// ---------------------------------------------------------------- Ablage
export async function listAccounts(userId: string): Promise<ExternalAccount[]> {
  const rows = await kv().list<ExternalAccount>(ACCOUNTS_NS, `${userId}/`);
  return rows.map((r) => r.value).sort((a, b) => a.createdDateTime.localeCompare(b.createdDateTime));
}

/** Konto des Benutzers; fremde Konten anderer Benutzer sind nicht unterscheidbar von fehlenden (404). */
export async function getAccount(userId: string, id: string): Promise<ExternalAccount> {
  const a = /^[A-Za-z0-9-]{1,64}$/.test(id) ? await kv().get<ExternalAccount>(ACCOUNTS_NS, keyOf(userId, id)) : undefined;
  if (!a) throw NotFound("mail.externalAccountNotFound");
  return a;
}

async function saveAccount(userId: string, a: ExternalAccount) {
  await kv().put(ACCOUNTS_NS, keyOf(userId, a.id), a);
}

/** Änderung auf den aktuellen Stand anwenden (frisch gelesen); fehlt das Konto inzwischen, 404 statt Wiederanlegen. */
async function patchStored(userId: string, id: string, fn: (cur: ExternalAccount) => ExternalAccount): Promise<ExternalAccount> {
  const cur = await kv().get<ExternalAccount>(ACCOUNTS_NS, keyOf(userId, id));
  if (!cur) throw NotFound("mail.externalAccountNotFound");
  const next = fn(cur);
  await saveAccount(userId, next);
  return next;
}

const PasswordUnreadable = (a: ExternalAccount) => new GraphError(409, "ErrorExternalPasswordUnreadable", "mail.externalPasswordUnreadable", { host: a.imap.host });

/** Passwort aus dem Tresor; fehlt oder ist unlesbar (anderer Schlüssel) → "Passwort neu eingeben", nicht 404. */
async function password(userId: string, a: ExternalAccount): Promise<string> {
  const p = await hooks.vault().get<{ pass: string }>(keyOf(userId, a.id));
  if (!p?.pass) throw PasswordUnreadable(a);
  return p.pass;
}

// ---------------------------------------------------------------- Zugang
export type AccessMode = "probe" | "runtime";

/**
 * MailAccess für ImapBackend: IMAP-Host jetzt auflösen und prüfen, SMTP erst beim Senden. Ports/Verschlüsselung werden
 * hier noch einmal geprüft (letzte Sperre, falls ein Datensatz an der Eingabeprüfung vorbei entstand).
 * mode "probe" (Anlegen/Prüfen): Netzfehler 400; "runtime": 502.
 */
export async function accessFor(userId: string, a: ExternalAccount, pass?: string, mode: AccessMode = pass === undefined ? "runtime" : "probe"): Promise<MailAccess> {
  const status = mode === "probe" ? 400 : 502;
  const im = checkPortSecurity("imap", a.imap.port, a.imap.security);
  const sm = checkPortSecurity("smtp", a.smtp.port, a.smtp.security);
  const log = (msg: string, extra?: Record<string, unknown>) => hooks.log(msg, { benutzer: userId, konto: a.id, ...extra });
  const imap = await resolveEndpoint(a.imap.host, { status, log });
  const p = pass ?? (await password(userId, a));
  return {
    host: imap.address,
    imapPort: im.port,
    smtpPort: sm.port,
    user: a.userName,
    pass: p,
    secure: im.security === "tls",
    address: a.emailAddress,
    external: {
      label: imap.servername,
      servername: imap.servername,
      starttls: im.security === "starttls",
      poolTag: scopeOf(userId, a.id),
      poolMax: POOL_MAX(),
      smtp: async () => {
        const s = await resolveEndpoint(a.smtp.host, { status, log });
        return { host: s.address, servername: s.servername, port: sm.port, secure: sm.security === "tls", label: s.servername };
      },
    },
  };
}

/** Verbindungsfehler eines fremden Kontos? (Codes aus mailerror.ts und netguard.ts) */
export const isExternalConnError = (e: unknown): e is GraphError =>
  e instanceof GraphError && /^ErrorExternal/.test(e.code) && e.code !== "ErrorExternalAccountExists" && e.code !== "ErrorExternalServerBusy";

/** Gespeicherter Anmeldefehler: solange er gilt, wird nicht angemeldet (sofort derselbe Fehler, 502). */
export function loginBlocked(a: ExternalAccount): GraphError | undefined {
  const le = a.lastError;
  if (a.status !== "error" || !le || !AUTH_CODES.has(le.code)) return undefined;
  return new GraphError(502, le.code, le.key, { host: le.host, port: le.port ?? "" });
}

function errorRecord(e: GraphError, a: ExternalAccount, now: string): NonNullable<ExternalAccount["lastError"]> {
  const port = e.parameter.port === undefined || e.parameter.port === "" ? undefined : Number(e.parameter.port);
  return { code: e.code, key: e.schluessel, host: String(e.parameter.host ?? a.imap.host), ...(port !== undefined ? { port } : {}), dateTime: now };
}

/** Status nach einer Anfrage nachführen (nur bei Änderung schreiben). */
export async function noteStatus(userId: string, a: ExternalAccount, err?: GraphError) {
  const now = new Date().toISOString();
  if (!err && a.status === "ok") return;
  if (err && a.status === "error" && a.lastError?.code === err.code) return;
  const next = await patchStored(userId, a.id, (cur) => (err
    ? { ...cur, status: "error", lastError: errorRecord(err, cur, now), lastCheckedDateTime: now }
    : { ...cur, status: "ok", lastError: undefined, lastCheckedDateTime: now })).catch(() => undefined);
  if (next) hooks.log(err ? "fremdkonto fehler" : "fremdkonto wieder erreichbar", { benutzer: userId, konto: a.id, ...(err ? { code: err.code } : {}) });
}

// ---------------------------------------------------------------- Eingaben prüfen
const EMAIL = /^[^@\s"<>()\\,;:]{1,64}@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

export function checkEmail(v: unknown, name = "emailAddress"): string {
  if (typeof v !== "string" || v.length > 254 || !EMAIL.test(v.trim())) throw BadRequest("request.missingOrInvalid", { name });
  return v.trim().toLowerCase();
}

export function checkPassword(v: unknown): string {
  if (typeof v !== "string" || !v || v.length > 1024 || /[\r\n\0]/.test(v)) throw BadRequest("request.missingOrInvalid", { name: "password" });
  return v;
}

/** Server aus Eingabe oder Erkennung: Host gültig, nur erlaubte Paare (993/tls, 143/starttls, 465/tls, 587/starttls). */
export function checkServer(v: unknown, protocol: "imap" | "smtp"): ServerSettings {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw BadRequest("request.missing", { name: protocol });
  const s = v as Record<string, unknown>;
  const host = normalizeHost(s.host);
  if (!host) throw BadRequest("request.missingOrInvalid", { name: `${protocol}.host` });
  if (s.security !== "tls" && s.security !== "starttls") throw BadRequest("mail.externalSecurity", { name: `${protocol}.security` });
  const { port, security } = checkPortSecurity(protocol, s.port, s.security);
  return { host, port, security };
}

const sameServer = (a: ServerSettings, b: ServerSettings) => a.host === b.host && a.port === b.port && a.security === b.security;

// ---------------------------------------------------------------- Vorgänge
export interface CreateInput {
  emailAddress: string;
  password: string;
  displayName?: string;
  senderName?: string;
  userName?: string;
  imap: ServerSettings;
  smtp: ServerSettings;
  saveToSentItems: boolean;
}

async function probe(userId: string, a: ExternalAccount, pass: string) {
  const acc = await accessFor(userId, a, pass, "probe");
  await hooks.probe(acc);
}

function checkRoom(all: ExternalAccount[], emailAddress: string) {
  if (all.length >= MAX_ACCOUNTS()) throw BadRequest("mail.externalAccountLimit", { max: MAX_ACCOUNTS() });
  if (all.some((x) => x.emailAddress === emailAddress)) throw new GraphError(409, "ErrorExternalAccountExists", "mail.externalAccountExists", { address: emailAddress });
}

export async function createAccount(userId: string, input: CreateInput): Promise<ExternalAccount> {
  return serial(userId, async () => {
    checkRoom(await listAccounts(userId), input.emailAddress);
    countCheck(userId);
    const now = new Date().toISOString();
    const a: ExternalAccount = {
      id: randomUUID(),
      displayName: input.displayName ?? input.emailAddress,
      senderName: input.senderName,
      emailAddress: input.emailAddress,
      userName: input.userName ?? input.emailAddress,
      imap: input.imap,
      smtp: input.smtp,
      saveToSentItems: input.saveToSentItems,
      status: "ok",
      lastCheckedDateTime: now,
      createdDateTime: now,
    };
    try {
      await probe(userId, a, input.password);
    } catch (e) {
      hooks.log("fremdkonto abgelehnt", { benutzer: userId, host: a.imap.host, grund: e instanceof GraphError ? e.code : classifyMailError(e) });
      throw e;
    }
    // unmittelbar vor dem Speichern noch einmal: Grenze und Dubletten (parallele Anfragen anderer Instanzen)
    checkRoom(await listAccounts(userId), input.emailAddress);
    await hooks.vault().put(keyOf(userId, a.id), { pass: input.password });
    await saveAccount(userId, a);
    hooks.log("fremdkonto angelegt", { benutzer: userId, konto: a.id, imap: a.imap.host, smtp: a.smtp.host });
    return a;
  });
}

export interface PatchInput {
  displayName?: string | null;
  senderName?: string | null;
  userName?: string;
  password?: string;
  imap?: ServerSettings;
  smtp?: ServerSettings;
  saveToSentItems?: boolean;
}

export async function updateAccount(userId: string, id: string, p: PatchInput): Promise<ExternalAccount> {
  const cur = await getAccount(userId, id);
  const changed: Partial<ExternalAccount> = {};
  if (p.displayName !== undefined) changed.displayName = p.displayName ?? cur.emailAddress;
  if (p.senderName !== undefined) changed.senderName = p.senderName ?? undefined;
  if (p.saveToSentItems !== undefined) changed.saveToSentItems = p.saveToSentItems;
  if (p.userName !== undefined) changed.userName = p.userName;
  if (p.imap) changed.imap = p.imap;
  if (p.smtp) changed.smtp = p.smtp;
  const next: ExternalAccount = { ...cur, ...changed };
  const hostChanged = next.imap.host !== cur.imap.host || next.smtp.host !== cur.smtp.host || next.userName !== cur.userName;
  // Schutz des gespeicherten Passworts: wer es an einen anderen Server schicken will, muss es kennen
  if (hostChanged && p.password === undefined) throw BadRequest("mail.externalPasswordForServerChange");
  const access = p.password !== undefined || !sameServer(next.imap, cur.imap) || !sameServer(next.smtp, cur.smtp) || next.userName !== cur.userName;
  if (access) {
    countCheck(userId);
    // ohne neues Passwort das gespeicherte (unlesbar → 409 "Passwort neu eingeben"); mit neuem Passwort ohne alten Eintrag
    const pass = p.password ?? (await password(userId, cur));
    await probe(userId, next, pass);
    const now = new Date().toISOString();
    Object.assign(changed, { status: "ok", lastError: undefined, lastCheckedDateTime: now });
  }
  // frisch lesen und nur die geänderten Felder übernehmen; inzwischen entfernt → 404, kein neuer Tresor-Eintrag
  const saved = await patchStored(userId, id, (fresh) => ({ ...fresh, ...changed }));
  if (access) {
    if (p.password !== undefined) await hooks.vault().put(keyOf(userId, id), { pass: p.password });
    await closeImapPoolTag(scopeOf(userId, id));
  }
  hooks.log("fremdkonto geändert", { benutzer: userId, konto: id, zugang: access });
  return saved;
}

/** Verbindung prüfen und Status speichern; Fehler werden als Status zurückgegeben, nicht geworfen. */
export async function testAccount(userId: string, id: string): Promise<ExternalAccount> {
  const a = await getAccount(userId, id);
  countCheck(userId);
  const now = new Date().toISOString();
  let status: Pick<ExternalAccount, "status" | "lastError" | "lastCheckedDateTime">;
  try {
    await probe(userId, a, await password(userId, a));
    status = { status: "ok", lastError: undefined, lastCheckedDateTime: now };
  } catch (e) {
    if (!isExternalConnError(e)) throw e;
    status = { status: "error", lastError: errorRecord(e, a, now), lastCheckedDateTime: now };
  }
  // nur den Status übernehmen (ein paralleles PATCH bleibt erhalten); inzwischen entfernt → 404
  const next = await patchStored(userId, id, (fresh) => ({ ...fresh, ...status }));
  hooks.log("fremdkonto geprüft", { benutzer: userId, konto: id, status: next.status, ...(next.lastError ? { code: next.lastError.code } : {}) });
  return next;
}

export async function deleteAccount(userId: string, id: string): Promise<void> {
  await getAccount(userId, id);
  await kv().delete(ACCOUNTS_NS, keyOf(userId, id));
  await hooks.vault().delete(keyOf(userId, id));
  // Absender-Regeln (Relevant/Sonstige) und offene Upload-Sitzungen des Kontos
  await kv().delete(OVERRIDES_NS, scopeOf(userId, id));
  const uploads = await dropUploadSessionsWhere((s) => s.external === id && s.caller.id === userId);
  const n = await closeImapPoolTag(scopeOf(userId, id));
  hooks.log("fremdkonto entfernt", { benutzer: userId, konto: id, verbindungen: n, uploads });
}
