// Mail-Bereich im Schema von Microsoft Graph v1.0: mailFolders, messages, attachments, Senden, Delta,
// mailboxSettings, messageRules. Jeder Pfad gilt unter /v1.0/me/... und /v1.0/users/{id}/...
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { PassThrough, type Readable } from "node:stream";
import { MailParser } from "mailparser";
import type { Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound, Unauthorized, sendError } from "../errors.js";
import { sessionEnded } from "../lib/sessions.js";
import { parseOData, pick, type ODataQuery } from "../lib/odata.js";
import { registerSearchProvider, type SearchProvider } from "../lib/search.js";
import { notifyChange } from "../lib/subscriptions.js";
import { signToken, verifyToken } from "../lib/tokensign.js";
import { andCriteria, kqlToCriteria, summarize } from "../mail/kql.js";
import { stripTags } from "../mail/html.js";
import {
  MAX_FRAGMENT, MAX_UPLOAD, MIN_UPLOAD, createUploadSession, dropUploadSession, getUploadSession, readUpload,
  withSessionLock, writeFragment, type MailUploadSession,
} from "../mail/upload.js";
import {
  type ComposeAttachment,
  type GraphMessageInput,
  type ReplyKind,
  allRecipientAddresses,
  attachmentsFromInput,
  buildReply,
  compose,
  inputFromParsed,
} from "../mail/compose.js";
import { mailHooks } from "../mail/context.js";
import { getAccount, isExternalConnError, loginBlocked, noteStatus, ownerOnly, scopeOf, type ExternalAccount } from "../mail/external.js";
import { closeImapPool, externalLimits } from "../mail/imap.js";
import { isSharedMailboxOf, mailSharingCheck, openMailBackend, sharedMailboxesOf } from "../mail/shared.js";
import { AccessDenied, setAreaSharingCheck } from "../lib/permissions.js";
import { lookupUser } from "../lib/identity.js";
import {
  type Parsed,
  categoriesFromFlags,
  graphAttachment,
  graphFolder,
  graphMessage,
  parentPath,
  parseMime,
  parseMimeLight,
  referencesOf,
  folderIndex,
  type FolderIndex,
  wellKnownName,
} from "../mail/convert.js";
import { exactDateFilter, filterToCriteria, preprocessFilter } from "../mail/filter.js";
import { graphToUtc, toIana } from "../dav/tz.js";
import {
  ROOT_FOLDER_ID,
  encodeAttachmentId,
  decodeAttachmentId,
  decodeFolderId,
  decodeMessageId,
  decodeToken,
  decodeUidSet,
  encodeFolderId,
  encodeMessageId,
  encodeToken,
  encodeUidSet,
} from "../mail/ids.js";
import { type AutomaticRepliesSetting, type MessageRule, type SieveState, foreignNameOfRule, readOnlyRuleName } from "../mail/sieve.js";
import { gewuenschtesLocale, sprachName, vollesLocale } from "../i18n/index.js";
import { kv } from "../lib/store.js";
import type { FolderInfo, MailBackend, RawMessage, SearchCriteria } from "../mail/types.js";
import {
  KW_FOCUSED, KW_OTHER, SENT_WINDOW, cachedKnown, classify, featuresFor, featuresFromLines, loadOverrides, noteRecipients,
  saveOverrides, storeKnown, type Inference, type InferenceCtx, type Known, type Override,
} from "../mail/inference.js";
import type { FilterNode } from "../lib/odata.js";

// ---------------------------------------------------------------- Grundlagen
interface Change { type: "created" | "updated" | "deleted"; resources: string[]; id: string; odataType: string }
interface Ctx {
  req: FastifyRequest;
  caller: Caller;
  mb: MailBackend;
  mailbox?: string;
  owner: string;
  /** Weiteres E-Mail-Konto (/me/externalMailAccounts/{id}/…); dann gibt es kein Sieve und keine Webhooks */
  external?: ExternalAccount;
  /**
   * Freigegebenes Postfach (/users/{postfach}/… eines delegierten Aufrufers, mail/shared.ts): Adresse des Postfachs;
   * bedient über die eigene IMAP-Anmeldung, kein Sieve (mailboxSettings/messageRules sind 403 wie bei Graph)
   */
  shared?: string;
  /** Ablage-Schlüssel je Postfach (Relevant/Sonstige): Adresse des Postfachs bzw. Benutzer + Konto bei fremden Konten */
  scope: string;
  folderCache?: FolderInfo[];
  /** Elternordner/Unterordner-Zahl zur aktuellen folderCache (einmal je Liste gebaut) */
  folderIdx?: { of: FolderInfo[]; idx: FolderIndex };
  /** wird nach der Anfrage geschlossen (z. B. ManageSieve-Verbindung) */
  cleanup: (() => Promise<void>)[];
  /** Änderungen für /subscriptions, werden nach erfolgreicher Anfrage gemeldet */
  changes: Change[];
  /** Sprache des Postfachs (mailboxSettings.language.locale), einmal je Anfrage ermittelt */
  sprache?: string;
  /** Grundlage der Einordnung Relevant/Sonstige, einmal je Anfrage */
  inference?: InferenceCtx;
}

type Body = Record<string, unknown>;
const params = (req: FastifyRequest) => req.params as Record<string, string>;
const body = (req: FastifyRequest): Body => {
  const b = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== "object" || Array.isArray(b)) throw BadRequest("request.bodyNotObject");
  return b as Body;
};

const apiBase = () => config.publicUrl.replace(/\/$/, "");
const ctxUrl = (x: Ctx, frag: string) =>
  `${apiBase()}/v1.0/$metadata#users('${x.owner}')/${x.external ? `externalMailAccounts('${x.external.id}')/` : ""}${frag}`;

function makeCtx(req: FastifyRequest, caller: Caller, mb: MailBackend, mailbox: string | undefined, owner: string, external?: ExternalAccount, shared?: string): Ctx {
  // Ablage-Schlüssel eines freigegebenen Postfachs ist seine Adresse: Relevant/Sonstige gilt dort für alle Berechtigten
  const scope = external ? scopeOf(caller.id, external.id) : mb.address.toLowerCase();
  return { req, caller, mb, mailbox, owner, external, shared, scope, cleanup: [], changes: [] };
}

/**
 * Schlüssel für den Zwischenspeicher "bekannte Personen" (mail/inference.ts). Im freigegebenen Postfach je Aufrufer:
 * sonst erführe ein Berechtigter über die Einordnung, wen ein anderer kennt, und könnte dessen Einordnung verstellen.
 */
const knownKey = (x: Ctx) => (x.shared ? `${x.scope}\0${x.caller.id}` : x.scope);

/** Fremdes Konto des Aufrufers laden; nur die Person selbst (ownerOnly), ein fremdes/fehlendes Konto ist 404. */
async function externalAccountOf(caller: Caller, accountId: string): Promise<ExternalAccount> {
  ownerOnly(caller);
  return getAccount(caller.id, accountId);
}

async function withMail<T>(req: FastifyRequest, fn: (x: Ctx) => Promise<T>): Promise<T> {
  const h = mailHooks();
  const caller = await h.auth(req);
  const accountId = params(req).accountId;
  if (accountId !== undefined) return withExternal(req, caller, await externalAccountOf(caller, accountId), fn);
  const mailbox = params(req).userId;
  // delegiert auf /users/{fremd}: freigegebenes Postfach über die eigene Anmeldung (ohne Freigabe 403)
  const { mb, shared } = await openMailBackend(h, caller, mailbox);
  const x = makeCtx(req, caller, mb, mailbox, mailbox ?? caller.id, undefined, shared);
  try {
    const out = await fn(x);
    publish(x.owner, x.changes);
    return out;
  } finally {
    for (const c of x.cleanup) await c().catch(() => undefined);
    await mb.close();
  }
}

/** Anfrage auf einem fremden Konto: gleicher Mail-Code, anderes Postfach; Verbindungsfehler setzen den Kontostatus. */
async function withExternal<T>(req: FastifyRequest, caller: Caller, acc: ExternalAccount, fn: (x: Ctx) => Promise<T>): Promise<T> {
  // nach einer abgelehnten Anmeldung nicht immer wieder anmelden (Sperren beim Anbieter): bis PATCH oder /test
  const blocked = loginBlocked(acc);
  if (blocked) throw blocked;
  let mb: MailBackend | undefined;
  let x: Ctx | undefined;
  try {
    mb = await mailHooks().external(caller, acc);
    x = makeCtx(req, caller, mb, undefined, caller.id, acc);
    const out = await fn(x);
    // "wieder erreichbar" nur, wenn in dieser Anfrage wirklich eine Anmeldung gelang (nicht bei reinen Ablage-Routen)
    if (mb.connected) await noteStatus(caller.id, acc).catch(() => undefined);
    return out;
  } catch (e) {
    if (isExternalConnError(e)) await noteStatus(caller.id, acc, e).catch(() => undefined);
    throw e;
  } finally {
    for (const c of x?.cleanup ?? []) await c().catch(() => undefined);
    await mb?.close();
  }
}

/** Änderungen an passende Webhook-Abos melden (nach der Antwort, Zustellung best effort). */
function publish(owner: string, changes: Change[]) {
  if (!changes.length) return;
  setImmediate(() => {
    for (const c of changes)
      for (const r of c.resources) notifyChange(owner, r, c.type, c.id, c.odataType).catch(() => undefined);
  });
}

/** Nachricht geändert: gemeldet unter /messages und /mailFolders('{id}' bzw. wellKnownName)/messages. */
function messageChanged(x: Ctx, type: Change["type"], path: string, uidValidity: number, uid: number) {
  const id = encodeMessageId(path, uidValidity, uid);
  const base = `users/${x.owner}`;
  const f = x.folderCache?.find((y) => y.path === path);
  const wk = f ? wellKnownName(f) : null;
  const resources = [`${base}/messages/${id}`, `${base}/mailFolders('${encodeFolderId(path)}')/messages/${id}`];
  if (wk) resources.push(`${base}/mailFolders('${wk}')/messages/${id}`);
  x.changes.push({ type, resources, id, odataType: "#Microsoft.Graph.Message" });
}

function folderChanged(x: Ctx, type: Change["type"], path: string) {
  const id = encodeFolderId(path);
  x.changes.push({ type, resources: [`users/${x.owner}/mailFolders/${id}`], id, odataType: "#Microsoft.Graph.MailFolder" });
}

function odata(req: FastifyRequest): ODataQuery {
  const q = { ...(req.query as Record<string, unknown>) };
  if (typeof q.$filter === "string") q.$filter = preprocessFilter(q.$filter);
  return parseOData(q);
}

function prefer(req: FastifyRequest): { text: boolean; maxPageSize?: number } {
  const h = String(req.headers.prefer ?? "");
  const m = /odata\.maxpagesize=(\d{1,9})/i.exec(h);
  // gedeckelt wie $top (lib/odata.ts): "Prefer: odata.maxpagesize=100000000" lüde sonst das ganze Postfach in eine Antwort
  return { text: /outlook\.body-content-type\s*=\s*"?text"?/i.test(h), maxPageSize: m ? Math.min(Math.max(Number(m[1]), 1), MAX_PAGE_SIZE) : undefined };
}
/** Höchste Seitengrösse (wie die Obergrenze von $top) */
const MAX_PAGE_SIZE = 1000;
/** So viele Treffer werden für ein $orderby auf einem Nicht-Datumsfeld höchstens geladen und im Speicher sortiert. */
const MAX_SORT_HITS = 1000;

function linkWith(req: FastifyRequest, set: Record<string, string | undefined>): string {
  const u = new URL(req.url, "http://x");
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) u.searchParams.delete(k);
    else u.searchParams.set(k, v);
  }
  return apiBase() + u.pathname + u.search;
}

function selectOut(o: Record<string, unknown>, q: ODataQuery) {
  return q.select ? pick(o, q.select) : o;
}

const ATOM = /^[^\s(){%*"\\\]]+$/;
function checkCategories(c: unknown): string[] {
  if (!Array.isArray(c) || c.some((x) => typeof x !== "string" || !ATOM.test(x)))
    throw BadRequest("mail.categoriesInvalid");
  return c as string[];
}

// ---------------------------------------------------------------- Ordner
async function folders(x: Ctx): Promise<FolderInfo[]> {
  x.folderCache ??= await x.mb.listFolders();
  return x.folderCache;
}

function findFolder(all: FolderInfo[], idOrName: string): FolderInfo | undefined {
  const wk = idOrName.toLowerCase();
  const byName = all.find((f) => wellKnownName(f) === wk);
  if (byName) return byName;
  const p = decodeFolderId(idOrName);
  return p === undefined ? undefined : all.find((f) => f.path === p);
}

async function resolveFolder(x: Ctx, idOrName: string): Promise<FolderInfo> {
  const f = findFolder(await folders(x), idOrName);
  if (!f) throw NotFound("mail.folderNotFound");
  return f;
}

const isRoot = (id: string) => id === ROOT_FOLDER_ID || id.toLowerCase() === "msgfolderroot";

async function specialPath(x: Ctx, wk: string, fallback: string): Promise<string> {
  const all = await folders(x);
  const f = all.find((y) => wellKnownName(y) === wk);
  if (f) return f.path;
  // Server mit Präfix des persönlichen Namensraums (z. B. "INBOX.") legen Ordner nur darunter an
  const prefix = x.mb.namespacePrefix ?? "";
  const path = prefix && !fallback.startsWith(prefix) ? `${prefix}${fallback}` : fallback;
  if (!all.some((y) => y.path === path)) await x.mb.createFolder(path);
  x.folderCache = undefined;
  return path;
}

/** Ordner-Index zur aktuellen Ordnerliste (Elternordner, Unterordner-Zahl), einmal je Liste */
async function folderIdx(x: Ctx): Promise<FolderIndex> {
  const all = await folders(x);
  if (x.folderIdx?.of !== all) x.folderIdx = { of: all, idx: folderIndex(all) };
  return x.folderIdx.idx;
}

async function renderFolder(x: Ctx, f: FolderInfo) {
  return graphFolder(f, await x.mb.status(f.path), await folderIdx(x), await mailboxLanguage(x));
}

async function folderList(x: Ctx, parent: string) {
  const q = odata(x.req);
  const all = await folders(x);
  const idx = await folderIdx(x);
  const kids = all.filter((f) => idx.parent.get(f.path) === parent);
  const top = q.top ?? 10;
  const slice = kids.slice(q.skip, q.skip + top);
  const items = [];
  for (const f of slice) items.push(await renderFolder(x, f));
  const out: Record<string, unknown> = {
    "@odata.context": ctxUrl(x, parent ? `mailFolders('${encodeFolderId(parent)}')/childFolders` : "mailFolders"),
  };
  if (q.count) out["@odata.count"] = kids.length;
  out.value = items.map((i) => selectOut(i, q));
  if (q.skip + top < kids.length) out["@odata.nextLink"] = linkWith(x.req, { $skip: String(q.skip + top), $top: String(top) });
  return out;
}

function checkName(name: unknown, delimiter: string): string {
  if (typeof name !== "string" || !name.trim()) throw BadRequest("request.missing", { name: "displayName" });
  if (delimiter && name.includes(delimiter)) throw BadRequest("mail.folderNameDelimiter", { delimiter });
  return name.trim();
}

const delimiterOf = (all: FolderInfo[]) => all.find((f) => f.delimiter)?.delimiter ?? "/";

async function createFolder(x: Ctx, parent: string, reply: FastifyReply) {
  const all = await folders(x);
  const d = delimiterOf(all);
  const name = checkName(body(x.req).displayName, d);
  const path = parent ? `${parent}${d}${name}` : name;
  if (all.some((f) => f.path === path)) throw new GraphError(409, "ErrorFolderExists", "mail.folderExists");
  await x.mb.createFolder(path);
  x.folderCache = undefined;
  const f = await resolveFolder(x, encodeFolderId(path));
  folderChanged(x, "created", path);
  reply.status(201);
  return { "@odata.context": ctxUrl(x, "mailFolders/$entity"), ...(await renderFolder(x, f)) };
}

function guardDistinguished(f: FolderInfo) {
  if (wellKnownName(f)) throw new GraphError(400, "ErrorDeleteDistinguishedFolder", "mail.distinguishedFolder");
}

// ---------------------------------------------------------------- Nachrichten
interface Loc { path: string; uidValidity: number; uid: number }
interface Loaded { loc: Loc; raw: RawMessage; parsed: Parsed }

// Was welcher Pfad von einer Nachricht lädt (nur so viel wie nötig, auch bei 150-MB-Mails):
// - locate:      nur Ort/UIDVALIDITY (Datenströme, Löschen, Verschieben)
// - loadMeta:    Flags, Datum, Grösse ohne Quelltext (Markieren, Fähnchen, Kategorien, Grössenprüfung)
// - loadLight:   Kopf, Text, Anhang-Metadaten; grosse Nachrichten als Datenstrom zerlegt (Anhänge, Antworten)
// - loadMessage: ganze Rohmail – nur für eigene, kleine Daten (Entwürfe umschreiben/senden, Anhang an Entwurf)
//                und fürs Weiterleiten bis zur Grenze (forwardLimit)

/**
 * Ort einer Nachricht prüfen, ohne die Rohmail zu laden. Alte ID eines umgeschriebenen Entwurfs: X-Graph-Alias über
 * die Kopfzeilen (IMAP HEADER sucht Teilzeichenketten, daher genau vergleichen).
 */
async function locate(x: Ctx, id: string): Promise<Loc> {
  const loc = decodeMessageId(id);
  if (!(await folders(x)).some((f) => f.path === loc.path)) throw NotFound("mail.messageNotFound");
  const st = await x.mb.status(loc.path);
  if (st.uidValidity !== loc.uidValidity) throw NotFound("mail.messageNotFound");
  if ((await x.mb.search(loc.path, { uid: String(loc.uid) })).length) return loc;
  const hits = await x.mb.search(loc.path, { header: { "X-Graph-Alias": id } });
  for (const h of await x.mb.headerFields(loc.path, hits.map((y) => y.uid), ["X-Graph-Alias"])) {
    const head = h.headers.toString("latin1").replace(/\r?\n[ \t]+/g, " ");
    const v = /^x-graph-alias:\s*(.*)$/im.exec(head)?.[1] ?? "";
    if (v.split(/\s+/).includes(id)) return { ...loc, uid: h.uid };
  }
  throw NotFound("mail.messageNotFound");
}

/** Ganze Rohmail laden und zerlegen (siehe oben: nur Entwürfe und Weiterleiten). */
async function loadMessage(x: Ctx, id: string): Promise<Loaded> {
  const loc = await locate(x, id);
  const [raw] = await x.mb.fetch(loc.path, [loc.uid]);
  if (!raw) throw NotFound("mail.messageNotFound");
  return { loc, raw, parsed: await parseMime(raw.source) };
}

/** Flags, Datum und Grösse ohne Quelltext. */
async function loadMeta(x: Ctx, id: string): Promise<{ loc: Loc; raw: RawMessage }> {
  const loc = await locate(x, id);
  const [raw] = await x.mb.fetch(loc.path, [loc.uid], { source: false });
  if (!raw) throw NotFound("mail.messageNotFound");
  return { loc, raw };
}

/**
 * Bis LIGHT_LIMIT ganz, darüber als Datenstrom leicht zerlegt (Anhänge nur gezählt, gleiche Zählung wie parseMime).
 * light = true: Anhangsinhalte fehlen in parsed.
 */
async function parsedAt(x: Ctx, path: string, uid: number): Promise<{ raw: RawMessage; parsed: Parsed; light: boolean }> {
  const [raw] = await x.mb.fetch(path, [uid], { maxSourceBytes: LIGHT_LIMIT });
  if (!raw) throw NotFound("mail.messageNotFound");
  if (raw.size > raw.source.length) {
    const src = await x.mb.openSource(path, uid);
    if (!src) throw NotFound("mail.messageNotFound");
    return { raw, parsed: await parseMimeLight(src), light: true };
  }
  return { raw, parsed: await parseMime(raw.source), light: false };
}

async function loadLight(x: Ctx, id: string): Promise<Loaded & { light: boolean }> {
  const loc = await locate(x, id);
  return { loc, ...(await parsedAt(x, loc.path, loc.uid)) };
}

/** Grösste Nachricht, die weitergeleitet werden kann (ganz im Speicher: MIME bauen, APPEND, SMTP brauchen Puffer). */
function forwardLimit(x: Ctx): number {
  return x.external ? Math.min(MAX_UPLOAD, externalLimits().maxLiteralSize) : MAX_UPLOAD;
}

/** Inhalt eines Anhangs als Puffer, nur wenn er höchstens max Bytes hat (sonst undefined); Rohmail als Datenstrom. */
function attachmentBuffer(src: Readable, index: number, max: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const parser = new MailParser();
    let i = -1;
    let done = false;
    const finish = (v: Buffer | undefined) => { if (!done) { done = true; resolve(v); src.destroy(); } };
    parser.on("data", (d: { type: string } & StreamedAttachment) => {
      if (d.type !== "attachment") return;
      i++;
      if (i !== index) { d.content.once("end", () => d.release()); d.content.resume(); return; }
      const chunks: Buffer[] = [];
      let n = 0;
      d.content.on("data", (c: Buffer) => { n += c.length; if (n > max) { d.release(); finish(undefined); } else chunks.push(c); });
      d.content.once("end", () => { d.release(); finish(Buffer.concat(chunks)); });
    });
    parser.once("end", () => finish(undefined));
    parser.once("error", (e: Error) => (done ? undefined : reject(e)));
    src.once("error", (e: Error) => parser.destroy(e));
    src.pipe(parser as unknown as NodeJS.WritableStream);
  });
}

/** Datenstrom an die Antwort hängen; erfüllt, wenn er zu Ende ist oder der Client abbricht. */
function pipeToReply(reply: FastifyReply, src: Readable, contentType: string): Promise<FastifyReply> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(reply); } };
    src.once("end", finish);
    src.once("error", finish);
    src.once("close", finish);
    reply.raw.once("close", () => { if (!src.readableEnded) src.destroy(); finish(); });
    reply.type(contentType).send(src);
  });
}

interface StreamedAttachment { content: Readable; contentType?: string; filename?: string; release(): void }

/** Content-Disposition: attachment mit sauber kodiertem Dateinamen (ASCII-Ersatz + RFC 5987 für alles andere). */
export function attachmentDisposition(name: string | undefined): string {
  const n = (name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) || "attachment";
  const ascii = n.replace(/[^\x20-\x7e]|["\\/;%]/g, "_");
  const star = encodeURIComponent(n).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${star}`;
}

/**
 * Anhang Nr. index als Datenstrom: die Rohmail läuft stückweise durch den MIME-Zerleger, nur der gesuchte
 * Anhang geht an den Client (gleiche Zählung wie simpleParser, also wie graphAttachment()).
 */
function streamAttachment(reply: FastifyReply, src: Readable, index: number): Promise<FastifyReply> {
  return new Promise((resolve, reject) => {
    const parser = new MailParser();
    let i = -1;
    let sent = false;
    let settled = false;
    const settle = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
    parser.on("data", (d: { type: string } & StreamedAttachment) => {
      if (d.type !== "attachment") return;
      i++;
      d.content.once("end", () => d.release());
      if (i !== index) {
        d.content.resume();
        return;
      }
      sent = true;
      const out = new PassThrough();
      d.content.pipe(out);
      reply.raw.once("close", () => { if (!src.readableEnded) src.destroy(); settle(() => resolve(reply)); });
      // Typ und Inhalt stammen vom Absender der Mail: nie im Ursprung der Graph darstellen, immer als Download
      // (nosniff setzt app.ts für alle Antworten)
      reply.header("content-disposition", attachmentDisposition(d.filename)).type(d.contentType || "application/octet-stream").send(out);
    });
    parser.once("end", () => settle(() => (sent ? resolve(reply) : reject(NotFound("mail.attachmentNotFound")))));
    parser.once("error", (e: Error) => settle(() => (sent ? resolve(reply) : reject(e))));
    src.once("error", (e: Error) => parser.destroy(e));
    src.pipe(parser as unknown as NodeJS.WritableStream);
  });
}

function render(x: Ctx, m: Loaded, q?: ODataQuery, hdr = false): Record<string, unknown> {
  const msg = graphMessage(m.raw, m.parsed, {
    path: m.loc.path,
    uidValidity: m.loc.uidValidity,
    preferText: prefer(x.req).text,
    withHeaders: hdr || !!q?.select?.includes("internetMessageHeaders"),
  });
  if (x.inference) {
    const v = classify(featuresFromLines(m.parsed.headerLines), m.raw.flags, m.raw.internalDate, x.inference);
    msg.inferenceClassification = v.value;
    // nachvollziehbar: welche Regel gegriffen hat (siehe mail/inference.ts)
    msg["@idiotencloud.inferenceReason"] = v.reason;
  }
  return q ? selectOut(msg, q) : msg;
}

// ---------------------------------------------------------------- Relevant/Sonstige
/** Bekannte Personen des Postfachs: Kontakte, Empfänger der neuesten gesendeten Nachrichten, das Postfach selbst. */
async function buildKnown(x: Ctx, owner: string): Promise<Map<string, Known>> {
  const known = new Map<string, Known>();
  let ok = true;
  try {
    const sent = (await folders(x)).find((f) => wellKnownName(f) === "sentitems");
    if (sent) {
      const st = await x.mb.status(sent.path);
      const hits = (await x.mb.search(sent.path, { all: true })).sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, SENT_WINDOW);
      for (const f of (await featuresFor(x.mb, sent.path, st.uidValidity, hits.map((h) => h.uid), x.scope)).values())
        for (const r of f.rcpt) if (!known.has(r.address)) known.set(r.address, { reason: "replied", name: r.name || undefined });
    }
  } catch (e) {
    ok = false;
    x.req.log.warn({ err: (e as Error).message, postfach: owner }, "Relevant: Gesendete Elemente nicht lesbar");
  }
  try {
    // freigegebenes Postfach: die Kontakte des Aufrufers (das Adressbuch des Postfachs ist nicht seins)
    for (const c of await mailHooks().contacts(x.caller, x.shared ? undefined : x.mailbox)) known.set(c.address.toLowerCase(), { reason: "contact", name: c.name || undefined });
  } catch (e) {
    ok = false;
    x.req.log.warn({ err: (e as Error).message, postfach: owner }, "Relevant: Kontakte nicht lesbar");
  }
  known.set(owner, { reason: "self" });
  storeKnown(knownKey(x), known, ok);
  x.req.log.info({ postfach: owner, bekannte: known.size, vollstaendig: ok }, "Relevant: bekannte Personen geladen");
  return known;
}

async function ensureInference(x: Ctx): Promise<InferenceCtx> {
  if (x.inference) return x.inference;
  const owner = x.mb.address.toLowerCase();
  // Ablage je Postfach (x.scope): ein fremdes Konto mit derselben Adresse teilt nichts mit einem anderen Postfach
  const overrides = await loadOverrides(x.scope);
  const known = cachedKnown(knownKey(x)) ?? (await buildKnown(x, owner));
  return (x.inference = { owner, overrides, known });
}

/** inferenceClassification eq/ne 'focused'|'other' aus der obersten UND-Kette lösen (IMAP kennt es nicht). */
function splitInference(n: FilterNode | undefined): { rest?: FilterNode; want?: { value: Inference; neg: boolean } } {
  let want: { value: Inference; neg: boolean } | undefined;
  const strip = (x: FilterNode): FilterNode | undefined => {
    if (x.op === "and") {
      const l = strip(x.left), r = strip(x.right);
      return l && r ? { op: "and", left: l, right: r } : (l ?? r);
    }
    if ("field" in x && x.field.toLowerCase() === "inferenceclassification") {
      if ((x.op !== "eq" && x.op !== "ne") || (x.value !== "focused" && x.value !== "other"))
        throw BadRequest("odata.filterFieldOpUnsupported", { field: x.field, op: x.op });
      want = { value: x.value, neg: x.op === "ne" };
      return undefined;
    }
    return x;
  };
  const rest = n ? strip(n) : undefined;
  return { rest, want };
}

/** Treffer eines Ordners nach Relevant/Sonstige filtern (Kopfzeilen je UID einmal, Umstellungen per IMAP-Schlüsselwort). */
async function filterInference<T extends { uid: number; date: Date }>(x: Ctx, path: string, uidValidity: number, hits: T[], want: { value: Inference; neg: boolean }): Promise<T[]> {
  if (!hits.length) return hits;
  const c = await ensureInference(x);
  const feats = await featuresFor(x.mb, path, uidValidity, hits.map((h) => h.uid), x.scope);
  const kwOther = new Set((await x.mb.search(path, { keyword: KW_OTHER })).map((h) => h.uid));
  const kwFocused = new Set((await x.mb.search(path, { keyword: KW_FOCUSED })).map((h) => h.uid));
  return hits.filter((h) => {
    const flags = kwOther.has(h.uid) ? [KW_OTHER] : kwFocused.has(h.uid) ? [KW_FOCUSED] : [];
    const v = classify(feats.get(h.uid) ?? { rcpt: [] }, flags, h.date, c);
    return (v.value === want.value) !== want.neg;
  });
}

const overrideOut = (x: Ctx, o: Override) => ({
  "@odata.context": ctxUrl(x, "inferenceClassification/overrides/$entity"),
  id: o.id,
  classifyAs: o.classifyAs,
  senderEmailAddress: o.senderEmailAddress,
  "@idiotencloud.appliesFrom": o.since,
});

function checkClassifyAs(v: unknown): Inference {
  if (v !== "focused" && v !== "other") throw BadRequest("mail.inferenceClassifyAs");
  return v;
}

/** Bis zu dieser Grösse wird eine Nachricht für die Anzeige ganz geholt, darüber als Datenstrom leicht zerlegt. */
const LIGHT_LIMIT = 1024 * 1024;

async function renderAt(x: Ctx, path: string, uidValidity: number, uid: number, q?: ODataQuery, hdr = false) {
  // grosse Nachricht: Anhänge nicht in den Speicher laden, nur zählen
  const { raw, parsed } = await parsedAt(x, path, uid);
  await ensureInference(x);
  return render(x, { loc: { path, uidValidity, uid }, raw, parsed }, q, hdr);
}

/** Message-ID aus den ersten 64 KB (für den seltenen Fall eines MOVE ohne UIDPLUS-Antwort). */
async function messageIdOf(x: Ctx, loc: Loc): Promise<string | undefined> {
  const [raw] = await x.mb.fetch(loc.path, [loc.uid], { maxSourceBytes: 64 * 1024 });
  const head = raw?.source.toString("latin1").split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ") ?? "";
  return /^message-id:\s*(<[^>\s]+>)/im.exec(head)?.[1];
}

const DATE_FIELDS = new Set(["receiveddatetime", "createddatetime", "sentdatetime", "lastmodifieddatetime"]);

function getPath(o: Record<string, unknown>, path: string): unknown {
  let v: unknown = o;
  for (const k of path.split("/")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return v;
}

async function listMessages(x: Ctx, folderId?: string) {
  const q = odata(x.req);
  const pf = prefer(x.req);
  // Relevant/Sonstige kann IMAP nicht suchen: aus dem Filter lösen und danach je Treffer einordnen
  const inf = splitInference(q.filter);
  let criteria: SearchCriteria = inf.rest ? filterToCriteria(inf.rest) : {};
  // $search: KQL wie Outlook (freie Wörter, from:, subject:, received>= …), Dovecot-Volltextindex
  if (q.search) criteria = andCriteria(criteria, kqlToCriteria(q.search).criteria);
  if (Object.keys(criteria).length === 0) criteria = { all: true };
  const exact = exactDateFilter(q.filter);
  const boxes = folderId ? [await resolveFolder(x, folderId)] : await folders(x);

  type Hit = { path: string; uidValidity: number; uid: number; date: Date };
  let hits: Hit[] = [];
  for (const b of boxes) {
    const st = await x.mb.status(b.path);
    let found = (await x.mb.search(b.path, criteria)).filter((h) => exact(h.date));
    if (inf.want) found = await filterInference(x, b.path, st.uidValidity, found, inf.want);
    for (const h of found) hits.push({ path: b.path, uidValidity: st.uidValidity, uid: h.uid, date: h.date });
  }

  const order = q.orderby?.[0] ?? { field: "receivedDateTime", desc: true };
  const total = hits.length;
  const top = q.top ?? pf.maxPageSize ?? 10;
  let pageItems: Record<string, unknown>[];
  const withHeaders = !!q.select?.includes("internetMessageHeaders");
  const fetchHits = async (list: Hit[]) => {
    const out: Record<string, unknown>[] = [];
    for (const h of list) out.push(await renderAt(x, h.path, h.uidValidity, h.uid, undefined, withHeaders));
    return out;
  };
  if (DATE_FIELDS.has(order.field.toLowerCase())) {
    hits.sort((a, b) => (a.date.getTime() - b.date.getTime() || a.uid - b.uid) * (order.desc ? -1 : 1));
    hits = hits.slice(q.skip, q.skip + top);
    pageItems = await fetchHits(hits);
  } else {
    // anderes Sortierfeld: alle Treffer laden und im Speicher sortieren – nur bis zu einer Obergrenze, sonst lädt eine
    // einzige Anfrage jede Nachricht des Postfachs
    if (hits.length > MAX_SORT_HITS) throw new GraphError(400, "InefficientFilter", "mail.orderByTooMany", { field: order.field, max: MAX_SORT_HITS });
    const all = await fetchHits(hits);
    const val = (o: Record<string, unknown>): string => { const v = getPath(o, order.field); return typeof v === "number" ? v.toFixed(6).padStart(30, "0") : String(v ?? "").toLowerCase(); };
    all.sort((a, b) => { const va = val(a), vb = val(b); return (va < vb ? -1 : va > vb ? 1 : 0) * (order.desc ? -1 : 1); });
    pageItems = all.slice(q.skip, q.skip + top);
  }
  const out: Record<string, unknown> = {
    "@odata.context": ctxUrl(x, folderId ? `mailFolders('${folderId}')/messages` : "messages"),
  };
  if (q.count) out["@odata.count"] = total;
  out.value = pageItems.map((m) => selectOut(m, q));
  if (q.skip + top < total) out["@odata.nextLink"] = linkWith(x.req, { $skip: String(q.skip + top), $top: String(top) });
  return out;
}

async function getMessage(x: Ctx) {
  const q = odata(x.req);
  const loc = await locate(x, params(x.req).messageId);
  return { "@odata.context": ctxUrl(x, "messages/$entity"), ...(await renderAt(x, loc.path, loc.uidValidity, loc.uid, q)) };
}

function domainOf(addr: string) {
  return addr.split("@")[1] ?? "wolke.example";
}
const newMessageId = (addr: string) => `<${randomUUID()}@${domainOf(addr)}>`;

/**
 * Absender: die Adresse des Postfachs bzw. des fremden Kontos (dort immer, ein "from" wird nicht beachtet – der
 * Anbieter kennt keine Freigaben). Im eigenen oder einem freigegebenen Postfach darf "from" (Senden als) das Postfach
 * selbst oder ein freigegebenes Postfach des delegierten Aufrufers sein (mail/shared.ts), sonst 403 ErrorSendAsDenied
 * wie bei Graph – Mailcow prüft den Absender beim Versand ohnehin noch einmal (sender_acl).
 */
async function fromOf(x: Ctx, input?: GraphMessageInput): Promise<{ name: string; address: string }> {
  if (x.external) return { name: x.external.senderName ?? x.caller.name ?? "", address: x.mb.address };
  const own = { name: x.mailbox ? "" : (x.caller.name ?? ""), address: x.mb.address };
  const want = input?.from?.emailAddress?.address?.trim();
  if (!want) return own;
  const name = input?.from?.emailAddress?.name ?? "";
  if (want.toLowerCase() === x.mb.address.toLowerCase()) return { name: name || own.name, address: x.mb.address };
  if (!(await isSharedMailboxOf(x.caller, want))) throw new GraphError(403, "ErrorSendAsDenied", "mail.sendAsDenied", { address: want });
  return { name, address: want.toLowerCase() };
}

/** Nachricht neu aufbauen (Inhalt geändert / Anhang dazu) und ersetzen. Die alte ID bleibt als Alias gültig. */
async function rewrite(x: Ctx, m: Loaded, patch: GraphMessageInput, extra: ComposeAttachment[] = [], dropAttachment?: number): Promise<{ uid: number; uidValidity: number }> {
  const base = inputFromParsed(m.parsed);
  const atts = base.attachments.filter((_, i) => i !== dropAttachment);
  const oldId = encodeMessageId(m.loc.path, m.loc.uidValidity, m.loc.uid);
  const aliases = [String(m.parsed.headers.get("x-graph-alias") ?? ""), oldId].join(" ").trim();
  const raw = await compose(
    { ...base.input, ...patch, internetMessageHeaders: [{ name: "X-Graph-Alias", value: aliases }] },
    {
      from: { name: m.parsed.from?.value[0]?.name, address: m.parsed.from?.value[0]?.address ?? x.mb.address },
      keepBcc: true,
      messageId: m.parsed.messageId,
      date: m.parsed.date,
      inReplyTo: m.parsed.inReplyTo,
      references: referencesOf(m.parsed),
      extraAttachments: [...atts, ...extra],
    },
  );
  const r = await x.mb.append(m.loc.path, raw, m.raw.flags, m.raw.internalDate);
  await x.mb.expunge(m.loc.path, [m.loc.uid]);
  return r;
}

const CONTENT_FIELDS = ["subject", "body", "toRecipients", "ccRecipients", "bccRecipients", "replyTo", "importance"] as const;

/** PATCH; mit "Prefer: return=minimal" wie Graph 204 ohne Körper (dann wird bei Flags gar kein Quelltext gelesen). */
async function patchMessage(x: Ctx, reply: FastifyReply) {
  const b = body(x.req);
  const contentPatch: Body = {};
  for (const k of CONTENT_FIELDS) if (b[k] !== undefined) contentPatch[k] = b[k];
  const rewriting = Object.keys(contentPatch).length > 0;
  // nur umschreiben (Entwurf: Betreff, Text, Empfänger) braucht die ganze Rohmail; Flags/Kategorien/Relevant nicht
  const full = rewriting ? await loadMessage(x, params(x.req).messageId) : undefined;
  const m = full ?? (await loadMeta(x, params(x.req).messageId));
  const { path, uid } = m.loc;
  const add: string[] = [];
  const del: string[] = [];
  if (b.isRead !== undefined) {
    if (typeof b.isRead !== "boolean") throw BadRequest("mail.isReadBoolean");
    (b.isRead ? add : del).push("\\Seen");
  }
  if (b.flag !== undefined) {
    const s = (b.flag as { flagStatus?: string } | null)?.flagStatus;
    if (s === "flagged") { add.push("\\Flagged"); del.push("$Completed"); }
    else if (s === "complete") { add.push("$Completed"); del.push("\\Flagged"); }
    else if (s === "notFlagged") del.push("\\Flagged", "$Completed");
    else throw BadRequest("mail.flagStatus");
  }
  if (b.inferenceClassification !== undefined) {
    // wie Graph: eine Nachricht nach Relevant/Sonstige verschieben (gilt nur für diese, Absender-Regeln über overrides)
    const v = checkClassifyAs(b.inferenceClassification);
    add.push(v === "other" ? KW_OTHER : KW_FOCUSED);
    del.push(v === "other" ? KW_FOCUSED : KW_OTHER);
  }
  if (b.categories !== undefined) {
    const want = checkCategories(b.categories);
    const have = categoriesFromFlags(m.raw.flags);
    add.push(...want.filter((c) => !have.includes(c)));
    del.push(...have.filter((c) => !want.includes(c)));
  }
  if (add.length) await x.mb.addFlags(path, [uid], add);
  if (del.length) await x.mb.removeFlags(path, [uid], del);
  if (full) {
    const flags = new Set(full.raw.flags);
    add.forEach((f) => flags.add(f));
    del.forEach((f) => flags.delete(f));
    full.raw = { ...full.raw, flags: [...flags] };
    const r = await rewrite(x, full, contentPatch as GraphMessageInput);
    messageChanged(x, "updated", path, r.uidValidity, r.uid);
    return { "@odata.context": ctxUrl(x, "messages/$entity"), ...(await renderAt(x, path, r.uidValidity, r.uid)) };
  }
  if (add.length || del.length) messageChanged(x, "updated", path, m.loc.uidValidity, uid);
  if (/return=minimal/i.test(String(x.req.headers.prefer ?? ""))) return reply.status(204).send();
  return { "@odata.context": ctxUrl(x, "messages/$entity"), ...(await renderAt(x, path, m.loc.uidValidity, uid)) };
}

async function moveOrCopy(x: Ctx, reply: FastifyReply, copy: boolean) {
  const destId = body(x.req).destinationId;
  if (typeof destId !== "string") throw BadRequest("request.missing", { name: "destinationId" });
  const loc = await locate(x, params(x.req).messageId);
  const dest = await resolveFolder(x, destId);
  // für Server ohne UIDPLUS-Antwort: Message-ID vorher merken (Kopfzeilen, nicht die ganze Nachricht)
  const mid = await messageIdOf(x, loc);
  const map = copy ? await x.mb.copy(loc.path, [loc.uid], dest.path) : await x.mb.move(loc.path, [loc.uid], dest.path);
  let newUid = map.get(loc.uid);
  if (newUid === undefined) {
    const hits = mid ? await x.mb.search(dest.path, { header: { "Message-ID": mid } }) : [];
    newUid = hits.map((h) => h.uid).sort((a, b) => b - a)[0];
  }
  if (newUid === undefined) throw NotFound("mail.messageNotInDestination");
  const st = await x.mb.status(dest.path);
  if (!copy) messageChanged(x, "deleted", loc.path, loc.uidValidity, loc.uid);
  messageChanged(x, "created", dest.path, st.uidValidity, newUid);
  reply.status(201);
  return { "@odata.context": ctxUrl(x, "messages/$entity"), ...(await renderAt(x, dest.path, st.uidValidity, newUid)) };
}

// ---------------------------------------------------------------- Senden / Entwürfe
async function saveSent(x: Ctx, raw: Buffer, categories: string[] = []) {
  const sent = await specialPath(x, "sentitems", "Sent");
  const r = await x.mb.append(sent, raw, ["\\Seen", ...categories]);
  await folders(x);
  messageChanged(x, "created", sent, r.uidValidity, r.uid);
}

async function sendComposed(x: Ctx, input: GraphMessageInput, opts: { messageId: string; inReplyTo?: string; references?: string[]; extra?: ComposeAttachment[]; save: boolean }) {
  const to = allRecipientAddresses(input);
  if (!to.length) throw new GraphError(400, "ErrorInvalidRecipients", "mail.noRecipients");
  const date = new Date();
  const from = await fromOf(x, input);
  const common = { from, messageId: opts.messageId, date, inReplyTo: opts.inReplyTo, references: opts.references, extraAttachments: opts.extra };
  const wire = await compose(input, { ...common, keepBcc: false });
  await x.mb.send(wire, { from: from.address, to });
  noteRecipients(knownKey(x), to); // gilt sofort als "schon geschrieben" (Relevant)
  // fremde Konten, deren Anbieter per SMTP Gesendetes selbst ablegt (Gmail): keine zweite Kopie
  if (opts.save && x.external?.saveToSentItems !== false) {
    // die Mail ist raus: ein Fehler beim Ablegen darf nicht zu 502 und damit zu einem zweiten Versand führen
    try {
      await saveSent(x, await compose(input, { ...common, keepBcc: true }), input.categories);
    } catch (e) {
      x.req.log.warn({ err: (e as Error).message, postfach: x.scope }, "gesendet, Kopie in Gesendet nicht abgelegt");
    }
  }
}

/** Nach erfolgreichem Versand: Nacharbeiten (Entwurf löschen, Kennzeichen) nur protokollieren, nie scheitern lassen. */
async function afterSend(x: Ctx, what: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    x.req.log.warn({ err: (e as Error).message, postfach: x.scope }, `gesendet, ${what} fehlgeschlagen`);
  }
}

async function createDraft(x: Ctx, input: GraphMessageInput, folderPath: string | undefined, opts: { inReplyTo?: string; references?: string[]; extra?: ComposeAttachment[] } = {}) {
  if (input.categories) checkCategories(input.categories);
  const path = folderPath ?? (await specialPath(x, "drafts", "Drafts"));
  const raw = await compose(input, { from: await fromOf(x, input), keepBcc: true, messageId: newMessageId(x.mb.address), inReplyTo: opts.inReplyTo, references: opts.references, extraAttachments: opts.extra });
  const r = await x.mb.append(path, raw, ["\\Draft", "\\Seen", ...(input.categories ?? [])]);
  await folders(x);
  messageChanged(x, "created", path, r.uidValidity, r.uid);
  return { "@odata.context": ctxUrl(x, "messages/$entity"), ...(await renderAt(x, path, r.uidValidity, r.uid)) };
}

function messageInput(v: unknown): GraphMessageInput {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw BadRequest("request.missing", { name: "message" });
  return v as GraphMessageInput;
}

async function sendDraft(x: Ctx) {
  const m = await loadMessage(x, params(x.req).messageId);
  const { input, attachments } = inputFromParsed(m.parsed);
  // Absender des Entwurfs bleibt (Name, Senden als); fromOf prüft ihn wie bei einer neuen Nachricht
  const f = m.parsed.from?.value[0];
  const from = f?.address ? { emailAddress: { name: f.name ?? "", address: f.address } } : undefined;
  await sendComposed(x, { ...input, from, categories: categoriesFromFlags(m.raw.flags) }, {
    messageId: m.parsed.messageId ?? newMessageId(x.mb.address),
    inReplyTo: m.parsed.inReplyTo,
    references: referencesOf(m.parsed),
    extra: attachments,
    save: true,
  });
  await afterSend(x, "Entwurf löschen", async () => {
    await x.mb.expunge(m.loc.path, [m.loc.uid]);
    messageChanged(x, "deleted", m.loc.path, m.loc.uidValidity, m.loc.uid);
  });
}

async function replyAction(x: Ctx, kind: ReplyKind, asDraft: boolean, reply: FastifyReply) {
  const b = body(x.req);
  const id = params(x.req).messageId;
  let m: Loaded;
  if (kind === "forward") {
    // Weiterleiten übernimmt die Anhänge: die neue Mail entsteht ganz im Speicher (MIME, APPEND, SMTP brauchen
    // Puffer), daher vorher die Grösse prüfen statt an einer Grenze mit 502 zu scheitern
    const meta = await loadMeta(x, id);
    const max = forwardLimit(x);
    if (meta.raw.size > max) throw new GraphError(413, "ErrorMessageSizeExceeded", "mail.forwardTooLarge", { max: Math.floor(max / (1024 * 1024)) });
    m = await loadMessage(x, id);
  } else {
    // Antworten brauchen nur Kopf und Text: grosse Nachrichten leicht zerlegt, Anhänge nicht im Speicher
    m = await loadLight(x, id);
  }
  const message: GraphMessageInput = b.message ? messageInput(b.message) : {};
  if (Array.isArray(b.toRecipients)) message.toRecipients = b.toRecipients as GraphMessageInput["toRecipients"];
  const plan = buildReply(m.parsed, kind, x.mb.address, typeof b.comment === "string" ? b.comment : "", message, await mailboxLanguage(x), await mailboxTimeZone(x));
  const extra = [...plan.attachments, ...attachmentsFromInput(message.attachments)];
  plan.input.attachments = undefined;
  if (asDraft) {
    reply.status(201);
    return createDraft(x, plan.input, undefined, { inReplyTo: plan.inReplyTo, references: plan.references, extra });
  }
  if (kind === "forward" && !(plan.input.toRecipients ?? []).length) throw BadRequest("request.missing", { name: "toRecipients" });
  await sendComposed(x, plan.input, { messageId: newMessageId(x.mb.address), inReplyTo: plan.inReplyTo, references: plan.references, extra, save: true });
  await afterSend(x, "Kennzeichen setzen", async () => {
    await x.mb.addFlags(m.loc.path, [m.loc.uid], [kind === "forward" ? "$Forwarded" : "\\Answered"]);
    messageChanged(x, "updated", m.loc.path, m.loc.uidValidity, m.loc.uid);
  });
  reply.status(202);
  return reply.send();
}

// ---------------------------------------------------------------- Anhänge
const MAX_ATTACHMENT = 3 * 1024 * 1024;

/**
 * Anhänge auflisten: grosse Nachrichten (über LIGHT_LIMIT) leicht zerlegt, dann ohne contentBytes (Inhalt über …/$value,
 * der streamt); die Nummerierung ist dieselbe wie beim vollständigen Zerlegen.
 */
async function listAttachments(x: Ctx) {
  const q = odata(x.req);
  const m = await loadLight(x, params(x.req).messageId);
  return {
    "@odata.context": ctxUrl(x, `messages('${params(x.req).messageId}')/attachments`),
    value: m.parsed.attachments.map((_, i) => selectOut(graphAttachment(m.parsed, i, m.raw.internalDate, !m.light), q)),
  };
}

/** Ein Anhang: Metadaten leicht; contentBytes bei grossen Nachrichten nur für Anhänge bis 3 MB (einzeln als Datenstrom gelesen). */
async function oneAttachment(x: Ctx) {
  const m = await loadLight(x, params(x.req).messageId);
  const i = decodeAttachmentId(params(x.req).attachmentId);
  if (!m.parsed.attachments[i]) throw NotFound("mail.attachmentNotFound");
  if (!m.light) return graphAttachment(m.parsed, i, m.raw.internalDate, true);
  const meta = graphAttachment(m.parsed, i, m.raw.internalDate, false);
  if (m.parsed.attachments[i].size > MAX_ATTACHMENT) return meta;
  const src = await x.mb.openSource(m.loc.path, m.loc.uid);
  const bytes = src ? await attachmentBuffer(src, i, MAX_ATTACHMENT) : undefined;
  return bytes ? { ...meta, contentBytes: bytes.toString("base64") } : meta;
}

async function addAttachment(x: Ctx, reply: FastifyReply) {
  const b = body(x.req);
  const [att] = attachmentsFromInput([b as never]);
  if (att.content.length > MAX_ATTACHMENT)
    throw new GraphError(413, "ErrorAttachmentSizeLimitExceeded", "mail.attachmentUseUploadSession");
  const m = await loadMessage(x, params(x.req).messageId);
  const r = await rewrite(x, m, {}, [att]);
  const [raw] = await x.mb.fetch(m.loc.path, [r.uid]);
  const parsed = await parseMime(raw.source);
  messageChanged(x, "updated", m.loc.path, r.uidValidity, r.uid);
  reply.status(201);
  return {
    "@odata.context": ctxUrl(x, `messages('${encodeMessageId(m.loc.path, r.uidValidity, r.uid)}')/attachments/$entity`),
    ...graphAttachment(parsed, parsed.attachments.length - 1, raw.internalDate, true),
  };
}

// ---------------------------------------------------------------- Upload-Sitzung für grosse Anhänge
interface AttachmentItem { attachmentType?: string; name?: string; size?: number; contentType?: string; isInline?: boolean; contentId?: string }

async function startUploadSession(x: Ctx, reply: FastifyReply) {
  const b = body(x.req);
  const item = (b.AttachmentItem ?? b.attachmentItem) as AttachmentItem | undefined;
  if (!item || typeof item !== "object") throw BadRequest("request.missing", { name: "AttachmentItem" });
  if ((item.attachmentType ?? "file").toLowerCase() !== "file") throw BadRequest("mail.attachmentTypeFile");
  if (typeof item.name !== "string" || !item.name.trim()) throw BadRequest("request.missing", { name: "AttachmentItem.name" });
  if (typeof item.size !== "number" || !Number.isInteger(item.size) || item.size < 0) throw BadRequest("request.missingOrInvalid", { name: "AttachmentItem.size" });
  if (item.size < MIN_UPLOAD)
    throw new GraphError(400, "ErrorAttachmentSizeShouldNotBeLessThanMinimumSize", "mail.attachmentTooSmall");
  if (item.size > MAX_UPLOAD) throw new GraphError(400, "ErrorAttachmentSizeLimitExceeded", "mail.attachmentTooLarge");
  const id = params(x.req).messageId;
  const loc = await locate(x, id);
  const { token: _t, claims, ...caller } = x.caller;
  const s = await createUploadSession({
    caller,
    sid: typeof claims.sid === "string" && claims.sid ? claims.sid : undefined,
    iat: typeof claims.iat === "number" ? claims.iat : undefined,
    mailbox: x.mailbox,
    owner: x.owner,
    external: x.external?.id,
    messageId: encodeMessageId(loc.path, loc.uidValidity, loc.uid),
    name: item.name.trim(),
    size: item.size,
    contentType: item.contentType || "application/octet-stream",
    isInline: !!item.isInline,
    contentId: item.contentId || undefined,
  });
  reply.status(201);
  return {
    "@odata.context": `${apiBase()}/v1.0/$metadata#microsoft.graph.uploadSession`,
    uploadUrl: `${apiBase()}/v1.0/attachmentSessions/${s.id}`,
    expirationDateTime: new Date(s.session.expires).toISOString(),
    nextExpectedRanges: ["0-"],
  };
}

function sessionStatus(s: MailUploadSession) {
  return {
    "@odata.context": `${apiBase()}/v1.0/$metadata#microsoft.graph.uploadSession`,
    expirationDateTime: new Date(s.expires).toISOString(),
    nextExpectedRanges: [`${s.offset}-`],
  };
}

/** PUT/GET/DELETE auf die vorab berechtigte uploadUrl (ohne Token; die Sitzungs-ID ist das Geheimnis). */
async function uploadFragment(req: FastifyRequest, reply: FastifyReply) {
  const sid = params(req).sid;
  if (req.method === "GET") return sessionStatus(await getUploadSession(sid));
  if (req.method === "DELETE") {
    await getUploadSession(sid);
    await dropUploadSession(sid);
    return reply.status(204).send();
  }
  return withSessionLock(sid, async () => {
    const s = await getUploadSession(sid);
    // Die vorab berechtigte URL gilt bis zu 24 h – aber nicht über das Ende der Anmeldung hinaus, mit der sie entstand
    // (abgemeldet, Back-Channel-Logout, überall abgemeldet): dann ist die Sitzung weg wie ein abgelaufenes Token.
    if (!s.caller.app && (await sessionEnded({ sub: s.caller.id, sid: s.sid, iat: s.iat }))) {
      await dropUploadSession(sid);
      req.log.info({ benutzer: s.caller.id, grund: "anmeldung beendet" }, "Anhang-Upload-Sitzung verworfen");
      throw Unauthorized("auth.sessionEnded");
    }
    const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers["content-range"] ?? "").trim());
    if (!cr) throw BadRequest("upload.contentRangeInvalid");
    const [start, end, total] = [Number(cr[1]), Number(cr[2]), Number(cr[3])];
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (total !== s.size) throw BadRequest("upload.totalMismatch", { total, expected: s.size });
    if (end < start || end >= total) throw BadRequest("request.invalidValue", { name: "Content-Range" });
    if (data.length !== end - start + 1) throw BadRequest("upload.contentLengthMismatch", { actual: data.length, expected: end - start + 1 });
    if (data.length > MAX_FRAGMENT) throw new GraphError(413, "RequestEntityTooLarge", "upload.fragmentTooLarge");
    if (end < s.offset) return sessionStatus(s); // Wiederholung eines schon angenommenen Teils
    if (start !== s.offset) throw new GraphError(416, "InvalidRange", "upload.expectedOffset", { offset: s.offset });
    const next = await writeFragment(sid, s, start, data);
    if (next.offset < next.size) return sessionStatus(next);
    // letztes Teilstück: Anhang an den Entwurf hängen (Nachricht neu bauen und ersetzen)
    const content = await readUpload(sid);
    const h = mailHooks();
    // Die Anmeldung des Anlegers (oben geprüft: nicht beendet) gehört zum Aufrufer: ohne sie gibt es keinen Zugang zum
    // Postfach, solange der Dauer-Zugang aus ist (backend/mailzugang.ts).
    const caller: Caller = { ...next.caller, token: "", claims: next.sid ? { sub: next.caller.id, sid: next.sid, ...(next.iat !== undefined ? { iat: next.iat } : {}) } : {} };
    // fremdes Konto: beim Abschluss erneut geladen (inzwischen entfernt -> 404); freigegebenes Postfach wie in withMail
    const ext = next.external ? await getAccount(caller.id, next.external) : undefined;
    const opened = ext ? { mb: await h.external(caller, ext) } : await openMailBackend(h, caller, next.mailbox);
    const mb = opened.mb;
    const x = makeCtx(req, caller, mb, next.mailbox, next.owner, ext, opened.shared);
    try {
      const m = await loadMessage(x, next.messageId);
      const r = await rewrite(x, m, {}, [{ filename: next.name, content, contentType: next.contentType, cid: next.contentId, inline: next.isInline }]);
      // ein normaler Anhang landet zuletzt im multipart/mixed (gleiche Zählung wie beim Zerlegen);
      // nur Inline-Anhänge (multipart/related) erfordern ein erneutes Zerlegen
      let index = m.parsed.attachments.length;
      if (next.isInline) {
        const [raw] = await x.mb.fetch(m.loc.path, [r.uid]);
        const parsed = await parseMime(raw.source);
        index = Math.max(0, parsed.attachments.findIndex((a) => a.filename === next.name && a.size === next.size));
      }
      const newId = encodeMessageId(m.loc.path, r.uidValidity, r.uid);
      const attId = encodeAttachmentId(index);
      await dropUploadSession(sid);
      messageChanged(x, "updated", m.loc.path, r.uidValidity, r.uid);
      if (!ext) publish(x.owner, x.changes);
      const owner = `${apiBase()}/v1.0/users('${encodeURIComponent(next.owner)}')${ext ? `/externalMailAccounts('${ext.id}')` : ""}`;
      return reply
        .status(201)
        .header("location", `${owner}/messages('${newId}')/attachments('${attId}')`)
        .send();
    } finally {
      await mb.close();
    }
  });
}

// ---------------------------------------------------------------- Delta
interface DeltaState { v: number; m: number | null; s: string }
interface SkipState { p: DeltaState | null; o: number; t: DeltaState }

const isDeltaState = (v: unknown): v is DeltaState => {
  const d = v as DeltaState | null;
  return !!d && typeof d === "object" && Number.isSafeInteger(d.v) && (d.m === null || (typeof d.m === "number" && Number.isFinite(d.m))) && typeof d.s === "string";
};

async function delta(x: Ctx) {
  const q = odata(x.req);
  const pf = prefer(x.req);
  const fid = params(x.req).folderId;
  const f = await resolveFolder(x, fid);
  const qs = x.req.query as Record<string, string | undefined>;
  let prev: DeltaState | null = null;
  let offset = 0;
  let target: DeltaState | undefined;
  // Token sind signiert und an Postfach + Ordner gebunden (lib/tokensign.ts): der Zustand darin stammt von hier.
  // Unsignierte (aus der Zeit davor), fremde oder veränderte Token gelten als abgelaufener Stand – der Client gleicht neu ab.
  const zweck = `mail.delta\0${x.scope}\0${f.path}`;
  const expired = () => new GraphError(410, "SyncStateNotFound", "mail.syncStateExpired");
  const open = <T>(token: unknown): T => {
    const payload = typeof token === "string" ? verifyToken(zweck, token) : undefined;
    const v = payload === undefined ? undefined : decodeToken<T>(payload);
    if (v === undefined || v === null || typeof v !== "object") throw expired();
    return v;
  };
  if (qs.$deltatoken) {
    prev = open<DeltaState>(qs.$deltatoken);
    if (!isDeltaState(prev)) throw expired();
  } else if (qs.$skiptoken) {
    const s = open<SkipState>(qs.$skiptoken);
    if ((s.p !== null && !isDeltaState(s.p)) || !isDeltaState(s.t) || !Number.isSafeInteger(s.o) || s.o < 0) throw expired();
    prev = s.p;
    offset = s.o;
    target = s.t;
  }
  const st = await x.mb.status(f.path);
  if (prev && prev.v !== st.uidValidity) throw expired();
  const present = (await x.mb.search(f.path, { all: true })).map((h) => h.uid).sort((a, b) => a - b);
  target ??= { v: st.uidValidity, m: st.highestModseq ?? null, s: encodeUidSet(present) };

  let changed: number[];
  let vanished: number[] = [];
  if (!prev) changed = present;
  else {
    let knownUids: number[];
    try {
      knownUids = decodeUidSet(prev.s);
    } catch {
      throw expired();
    }
    const known = new Set(knownUids);
    const presentSet = new Set(present);
    const fresh = present.filter((u) => !known.has(u));
    const mod = prev.m !== null && st.highestModseq !== undefined ? await x.mb.changedSince(f.path, prev.m) : present;
    changed = [...new Set([...fresh, ...mod.filter((u) => presentSet.has(u))])].sort((a, b) => a - b);
    vanished = [...known].filter((u) => !presentSet.has(u)).sort((a, b) => a - b);
  }
  const size = pf.maxPageSize ?? q.top ?? 10;
  const slice = changed.slice(offset, offset + size);
  const value: Record<string, unknown>[] = [];
  for (const uid of slice) {
    try {
      value.push(selectOut(await renderAt(x, f.path, st.uidValidity, uid), q));
    } catch (e) {
      if (!(e instanceof GraphError && e.status === 404)) throw e; // zwischendurch gelöscht
    }
  }
  const out: Record<string, unknown> = { "@odata.context": ctxUrl(x, `mailFolders('${fid}')/messages/$delta`) };
  if (offset + size < changed.length) {
    out.value = value;
    out["@odata.nextLink"] = linkWith(x.req, { $deltatoken: undefined, $skiptoken: signToken(zweck, encodeToken({ p: prev, o: offset + size, t: target } satisfies SkipState)) });
  } else {
    for (const uid of vanished)
      value.push({ "@odata.type": "#microsoft.graph.message", id: encodeMessageId(f.path, st.uidValidity, uid), "@removed": { reason: "deleted" } });
    out.value = value;
    out["@odata.deltaLink"] = linkWith(x.req, { $skiptoken: undefined, $deltatoken: signToken(zweck, encodeToken(target)) });
  }
  return out;
}

// ---------------------------------------------------------------- mailboxSettings / messageRules
async function folderResolver(x: Ctx) {
  const all = await folders(x);
  return (id: string) => findFolder(all, id)?.path;
}

// Sprache des Postfachs wie Exchange: mailboxSettings.language bestimmt Ordnernamen, AW:/WG: bzw. RE:/FW:, den Kopf
// zitierter Nachrichten und den Betreff der Abwesenheitsnotiz. Gespeichert im Sieve-Skript (# prefs); bis dahin gilt
// die Voreinstellung vom ersten Zugriff (Accept-Language, sonst de-DE), gemerkt im KvStore – dort liegt auch die
// gespeicherte Sprache als Zwischenablage, damit nicht jede Ordnerliste eine ManageSieve-Verbindung braucht.
const LANGUAGE_NS = "mail.mailboxLanguage";
const languageKey = (x: Ctx) => x.mb.address.toLowerCase();
const defaultLanguage = (x: Ctx) => gewuenschtesLocale(x.req.headers["accept-language"]) ?? "de-DE";

/**
 * Fremdes Konto und freigegebenes Postfach: Sprache/Zeitzone des eigenen Postfachs (nur gemerkt, nie aus Sieve
 * gelesen – das Sieve-Skript des freigegebenen Postfachs gehört nicht dem Aufrufer), sonst Voreinstellung.
 */
async function ownMailboxPref(x: Ctx, ns: string): Promise<string | undefined> {
  return x.caller.email ? kv().get<string>(ns, x.caller.email.toLowerCase()) : undefined;
}

async function mailboxLanguage(x: Ctx): Promise<string> {
  if (x.sprache) return x.sprache;
  if (x.external || x.shared) return (x.sprache = (await ownMailboxPref(x, LANGUAGE_NS)) ?? defaultLanguage(x));
  const known = await kv().get<string>(LANGUAGE_NS, languageKey(x));
  if (known) return (x.sprache = known);
  try {
    return (await loadSettings(x, false)).st.prefs.language.locale;
  } catch (e) {
    // ohne ManageSieve: Voreinstellung verwenden, aber nicht merken (beim nächsten Zugriff erneut versuchen)
    x.req.log.warn({ err: (e as Error).message, postfach: x.mb.address }, "Postfachsprache nicht lesbar, nehme Voreinstellung");
    return (x.sprache = defaultLanguage(x));
  }
}

// Zeitzone des Postfachs (mailboxSettings.timeZone, Windows- oder IANA-Name) für das Datum im Zitatkopf; gemerkt
// wie die Sprache, damit Antworten keine ManageSieve-Verbindung brauchen.
const TIMEZONE_NS = "mail.mailboxTimeZone";
const DEFAULT_TIMEZONE = "W. Europe Standard Time";

const safeIana = (tz: string) => { try { return toIana(tz); } catch { return toIana(DEFAULT_TIMEZONE); } };

async function mailboxTimeZone(x: Ctx): Promise<string> {
  if (x.external || x.shared) return safeIana((await ownMailboxPref(x, TIMEZONE_NS)) ?? DEFAULT_TIMEZONE);
  const known = await kv().get<string>(TIMEZONE_NS, languageKey(x));
  if (known) return safeIana(known);
  try {
    return safeIana((await loadSettings(x, false)).st.prefs.timeZone || DEFAULT_TIMEZONE);
  } catch (e) {
    x.req.log.warn({ err: (e as Error).message, postfach: x.mb.address }, "Postfachzeitzone nicht lesbar, nehme Voreinstellung");
    return toIana(DEFAULT_TIMEZONE);
  }
}

/** Datums- und Zeitmuster wie Exchange (dd.MM.yyyy / HH:mm, MM/dd/yyyy / h:mm tt) aus dem Gebietsschema. */
export function localeFormats(locale: string): { dateFormat: string; timeFormat: string } {
  try {
    const d = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(Date.UTC(2026, 10, 2, 12)));
    const dateFormat = d.map((p) => (p.type === "year" ? "yyyy" : p.type === "month" ? "MM" : p.type === "day" ? "dd" : p.type === "literal" ? p.value : "")).join("");
    const t = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).resolvedOptions();
    const h12 = t.hourCycle === "h12" || t.hourCycle === "h11";
    return { dateFormat, timeFormat: h12 ? "h:mm tt" : "HH:mm" };
  } catch {
    return { dateFormat: "dd.MM.yyyy", timeFormat: "HH:mm" };
  }
}

/** heal=false: nur lesen, ohne die Einbindung des Graph-Skripts zu erneuern (z. B. für die Ordnerliste) */
async function loadSettings(x: Ctx, heal = true) {
  // Sieve gibt es nur bei Mailcow; die Routen lehnen fremde Konten vorher ab, das hier ist die letzte Sperre.
  // Freigegebenes Postfach: Einstellungen/Regeln gehören dem Postfach, nicht dem Berechtigten (Graph: 403)
  if (x.external) throw externalUnsupported("mailboxSettings");
  if (x.shared) throw AccessDenied();
  const store = await mailHooks().settings(x.caller, x.mailbox);
  x.cleanup.push(() => store.close());
  const view = await store.load(heal ? await folderResolver(x) : undefined);
  const st = view.state;
  const known = await kv().get<string>(LANGUAGE_NS, languageKey(x));
  if (!st.languageStored) {
    const locale = known ?? defaultLanguage(x);
    st.prefs.language = { locale, displayName: sprachName(locale) };
    // Namen der schreibgeschützten Regeln folgen der Sprache
    for (const r of view.readOnlyRules) {
      const name = foreignNameOfRule(r.id);
      if (name !== undefined) r.displayName = readOnlyRuleName(name, locale);
    }
  }
  if (known !== st.prefs.language.locale) await kv().put(LANGUAGE_NS, languageKey(x), st.prefs.language.locale);
  if (st.prefs.timeZone && (await kv().get<string>(TIMEZONE_NS, languageKey(x))) !== st.prefs.timeZone) await kv().put(TIMEZONE_NS, languageKey(x), st.prefs.timeZone);
  x.sprache = st.prefs.language.locale;
  return { store, view, st };
}

function settingsOut(x: Ctx, st: SieveState, vacation: AutomaticRepliesSetting, archiveId: string | null) {
  return {
    "@odata.context": ctxUrl(x, "mailboxSettings"),
    archiveFolder: archiveId,
    timeZone: st.prefs.timeZone,
    automaticRepliesSetting: vacation,
    language: st.prefs.language,
    ...localeFormats(st.prefs.language.locale),
    delegateMeetingMessageDeliveryOptions: "sendToDelegateOnly",
    userPurpose: "user",
  };
}

const VAC_STATUS = ["disabled", "alwaysEnabled", "scheduled"];
const AUDIENCE = ["none", "contactsOnly", "all"];

function checkVacation(v: AutomaticRepliesSetting) {
  if (!AUDIENCE.includes(v.externalAudience)) throw BadRequest("mail.vacationAudience");
  for (const k of ["internalReplyMessage", "externalReplyMessage"] as const)
    if (typeof v[k] !== "string") throw BadRequest("request.mustBeString", { name: `automaticRepliesSetting.${k}` });
  if (v.status !== "scheduled") return;
  const s = v.scheduledStartDateTime, e = v.scheduledEndDateTime;
  if (!s?.dateTime || !e?.dateTime) throw BadRequest("mail.vacationScheduleRequired");
  if (graphToUtc(e) <= graphToUtc(s)) throw BadRequest("mail.vacationEndAfterStart");
}

async function patchSettings(x: Ctx, b: Body = body(x.req)) {
  const { store, st, view } = await loadSettings(x);
  const out: Record<string, unknown> = { "@odata.context": ctxUrl(x, "mailboxSettings") };
  if (b.timeZone !== undefined) {
    if (typeof b.timeZone !== "string") throw BadRequest("request.mustBeString", { name: "timeZone" });
    toIana(b.timeZone); // unbekannte Zone -> 400 wie Exchange
    st.prefs.timeZone = b.timeZone;
    out.timeZone = b.timeZone;
  }
  if (b.language !== undefined) {
    const l = b.language as { locale?: string; displayName?: string };
    if (!l || typeof l.locale !== "string") throw BadRequest("request.missing", { name: "language.locale" });
    if (!vollesLocale(l.locale)) throw BadRequest("request.invalidValue", { name: "language.locale" });
    st.prefs.language = { locale: l.locale, displayName: l.displayName ?? sprachName(l.locale) };
    st.languageStored = true;
    out.language = st.prefs.language;
  }
  if (b.automaticRepliesSetting !== undefined) {
    const a = b.automaticRepliesSetting as Partial<AutomaticRepliesSetting>;
    if (!a || typeof a !== "object") throw BadRequest("request.invalidValue", { name: "automaticRepliesSetting" });
    if (a.status !== undefined && !VAC_STATUS.includes(a.status)) throw BadRequest("mail.vacationStatus");
    // Grundlage ist die angezeigte Abwesenheit (ggf. die aus SOGo); ab jetzt gilt die von Graph
    st.vacation = { ...view.vacation, ...a };
    checkVacation(st.vacation);
    st.vacationByGraph = true;
    out.automaticRepliesSetting = st.vacation;
  }
  for (const k of Object.keys(b)) if (!["timeZone", "language", "automaticRepliesSetting", "@odata.context"].includes(k)) throw BadRequest("mail.settingNotChangeable", { name: `mailboxSettings.${k}` });
  await store.save(st, await folderResolver(x));
  if (out.language) {
    await kv().put(LANGUAGE_NS, languageKey(x), st.prefs.language.locale);
    x.sprache = st.prefs.language.locale;
  }
  if (out.timeZone) await kv().put(TIMEZONE_NS, languageKey(x), st.prefs.timeZone);
  return out;
}

async function inboxGuard(x: Ctx) {
  const f = await resolveFolder(x, params(x.req).folderId);
  if (wellKnownName(f) !== "inbox") throw BadRequest("mail.rulesOnlyInbox");
}

function ruleOut(x: Ctx, r: MessageRule) {
  return { "@odata.context": ctxUrl(x, "mailFolders('inbox')/messageRules/$entity"), ...r };
}

function validateRule(r: Partial<MessageRule>) {
  const okCond = ["fromAddresses", "senderContains", "subjectContains"];
  const okAct = ["moveToFolder", "markAsRead", "stopProcessingRules"];
  for (const k of Object.keys(r.conditions ?? {})) if (!okCond.includes(k)) throw BadRequest("mail.ruleConditionUnsupported", { name: k });
  for (const k of Object.keys(r.actions ?? {})) if (!okAct.includes(k)) throw BadRequest("mail.ruleActionUnsupported", { name: k });
}

// ---------------------------------------------------------------- Registrierung
type H = (x: Ctx, reply: FastifyReply) => Promise<unknown>;

/** Präfix der weiteren E-Mail-Konten (IdiotenCloud-Erweiterung, Microsoft Graph kennt das nicht) */
const EXTERNAL_PREFIX = "/v1.0/me/externalMailAccounts/:accountId";

/** Routen, die an Mailcow hängen (Sieve: Einstellungen, Abwesenheit, Regeln); Gruppen = Name in der Meldung */
const SIEVE_ONLY = /^\/(?:mailboxSettings(?:\/(automaticRepliesSetting))?|mailFolders\/:folderId\/(messageRules))(?:\/|$)/;

const externalUnsupported = (feature: string) =>
  new GraphError(400, "ErrorNotSupportedForExternalAccount", "mail.externalNotSupported", { feature });

/** Zu grosser Körper mit Hinweis auf Upload-Sitzungen; die übrigen Fastify-Fehler übersetzt sendError. */
function fastifyToGraph(err: unknown): unknown {
  const e = err as FastifyError;
  if (err instanceof GraphError || !e?.code?.startsWith?.("FST_")) return err;
  if (e.statusCode === 413) return new GraphError(413, "RequestEntityTooLarge", "mail.bodyTooLarge");
  return err;
}

export async function mailRoutes(app: FastifyInstance) {
  app.setErrorHandler((err, req, reply) => sendError(req, reply, fastifyToGraph(err)));
  app.addHook("onClose", async () => { await closeImapPool(); });
  // delegiert auf /users/{fremd}/mail…: erlaubt, wenn das Postfach per Dovecot-ACL freigegeben ist (mail/shared.ts)
  setAreaSharingCheck("mail", mailSharingCheck);

  // Freigegebene Postfächer des Aufrufers (IdiotenCloud-Erweiterung; Microsoft Graph hat keine solche Liste, Outlook
  // bekommt sie über Autodiscover). Quelle: IMAP LIST des eigenen Kontos, Namensraum "Shared/"; nur delegiert.
  app.get("/v1.0/me/sharedMailboxes", { schema: { summary: "List shared mailboxes the signed-in user has access to (IdiotenCloud extension)", tags: ["Mail"], security: [{ bearer: [] }] } }, async (req) => {
    const caller = await mailHooks().auth(req);
    if (caller.app) throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
    const value = [];
    for (const m of await sharedMailboxesOf(caller)) {
      // Anzeigename aus dem Verzeichnis, wenn das Postfach dort steht (Funktionspostfächer oft nicht): sonst die Adresse
      const u = await lookupUser(m.address).catch(() => undefined);
      value.push({ id: m.address, emailAddress: m.address, displayName: u?.displayName || m.address, folderCount: m.folders });
    }
    return { "@odata.context": `${apiBase()}/v1.0/$metadata#users('${caller.id}')/sharedMailboxes`, value };
  });

  // Upload-Sitzung: rohe Teilstücke (beliebiger Content-Type), eigener Teilbereich mit eigenem Zerleger
  await app.register(async (sub) => {
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_FRAGMENT + 1024 * 1024 }, (_req, b, done) => done(null, b));
    sub.route({
      method: ["PUT", "GET", "DELETE"],
      url: "/v1.0/attachmentSessions/:sid",
      schema: { summary: "Upload a fragment to an attachment upload session (pre-authorized, no token)", tags: ["Mail"] },
      // unbekannte/abgelaufene Sitzung ablehnen (404), bevor der Körper gelesen wird
      onRequest: async (req) => { await getUploadSession(params(req).sid); },
      handler: (req, reply) => uploadFragment(req, reply),
    });
  });

  // leere JSON-Körper (z. B. POST .../send) zulassen – nur innerhalb dieses Moduls.
  // Graph nimmt bis 4 MB je Anfrage an (3 MB Anhang als base64 + JSON), daher grösser als Fastifys 1 MB.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 5 * 1024 * 1024 }, (_req, b, done) => {
    const s = String(b);
    if (!s.trim()) return done(null, {});
    try {
      done(null, JSON.parse(s));
    } catch {
      done(BadRequest("request.invalidJson"), undefined);
    }
  });

  // Jede Mail-Route gilt für das eigene Postfach (/me), freigegebene (/users/{id}) und weitere E-Mail-Konten des
  // Benutzers (/me/externalMailAccounts/{id}, nur delegiert). Was an Mailcow/Sieve hängt, wird dort abgelehnt.
  const route = (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, summary: string, h: H) => {
    for (const prefix of ["/v1.0/me", "/v1.0/users/:userId", EXTERNAL_PREFIX]) {
      const ext = prefix === EXTERNAL_PREFIX;
      const sieve = ext && SIEVE_ONLY.exec(path);
      app.route({
        method,
        url: prefix + path,
        schema: { summary: ext ? `${summary} (external mail account)` : summary, tags: ["Mail"], security: [{ bearer: [] }] },
        handler: sieve
          ? async (req) => {
              // erst das Konto (fremde Konten anderer Benutzer bleiben 404), dann ablehnen – ohne Verbindung zum Server
              await externalAccountOf(await mailHooks().auth(req), params(req).accountId);
              throw externalUnsupported(sieve[1] ?? sieve[2] ?? "mailboxSettings");
            }
          : (req, reply) => withMail(req, (x) => h(x, reply)),
      });
    }
  };
  const p = (x: Ctx) => params(x.req);
  const noContent = (reply: FastifyReply) => reply.status(204).send();

  // Ordner
  route("GET", "/mailFolders", "List top-level mail folders", (x) => folderList(x, ""));
  route("POST", "/mailFolders", "Create a mail folder", (x, r) => createFolder(x, "", r));
  route("GET", "/mailFolders/:folderId", "Get a mail folder (also by well-known name)", async (x) => {
    const q = odata(x.req);
    const f = await resolveFolder(x, p(x).folderId);
    return { "@odata.context": ctxUrl(x, "mailFolders/$entity"), ...selectOut(await renderFolder(x, f), q) };
  });
  route("GET", "/mailFolders/:folderId/childFolders", "List child folders", async (x) =>
    folderList(x, isRoot(p(x).folderId) ? "" : (await resolveFolder(x, p(x).folderId)).path));
  route("POST", "/mailFolders/:folderId/childFolders", "Create a child folder", async (x, r) =>
    createFolder(x, isRoot(p(x).folderId) ? "" : (await resolveFolder(x, p(x).folderId)).path, r));
  route("PATCH", "/mailFolders/:folderId", "Rename a mail folder", async (x) => {
    const f = await resolveFolder(x, p(x).folderId);
    guardDistinguished(f);
    const name = checkName(body(x.req).displayName, f.delimiter);
    const parent = parentPath(f);
    const np = parent ? `${parent}${f.delimiter}${name}` : name;
    if (np !== f.path) {
      await x.mb.renameFolder(f.path, np);
      folderChanged(x, "deleted", f.path);
      folderChanged(x, "created", np);
    }
    x.folderCache = undefined;
    return { "@odata.context": ctxUrl(x, "mailFolders/$entity"), ...(await renderFolder(x, await resolveFolder(x, encodeFolderId(np)))) };
  });
  route("DELETE", "/mailFolders/:folderId", "Delete a mail folder", async (x, r) => {
    const f = await resolveFolder(x, p(x).folderId);
    guardDistinguished(f);
    await x.mb.deleteFolder(f.path);
    folderChanged(x, "deleted", f.path);
    return noContent(r);
  });
  route("POST", "/mailFolders/:folderId/move", "Move a mail folder", async (x, r) => {
    const f = await resolveFolder(x, p(x).folderId);
    guardDistinguished(f);
    const destId = body(x.req).destinationId;
    if (typeof destId !== "string") throw BadRequest("request.missing", { name: "destinationId" });
    const destPath = isRoot(destId) ? "" : (await resolveFolder(x, destId)).path;
    const np = destPath ? `${destPath}${f.delimiter}${f.name}` : f.name;
    await x.mb.renameFolder(f.path, np);
    folderChanged(x, "deleted", f.path);
    folderChanged(x, "created", np);
    x.folderCache = undefined;
    r.status(201);
    return { "@odata.context": ctxUrl(x, "mailFolders/$entity"), ...(await renderFolder(x, await resolveFolder(x, encodeFolderId(np)))) };
  });

  // Nachrichten
  route("GET", "/messages", "List messages in all folders", (x) => listMessages(x));
  route("GET", "/mailFolders/:folderId/messages", "List messages in a folder", (x) => listMessages(x, p(x).folderId));
  route("GET", "/mailFolders/:folderId/messages/delta", "Get incremental changes to messages (delta)", (x) => delta(x));
  for (const base of ["/messages/:messageId", "/mailFolders/:folderId/messages/:messageId"]) {
    route("GET", base, "Get a message", (x) => getMessage(x));
    route("PATCH", base, "Update a message", (x, r) => patchMessage(x, r));
    // Graph: DELETE verschiebt nach "Gelöschte Elemente" (dort gelöscht = endgültig); permanentDelete löscht sofort
    route("DELETE", base, "Delete a message (moves it to Deleted Items)", async (x, r) => {
      const loc = await locate(x, p(x).messageId);
      const f = (await folders(x)).find((y) => y.path === loc.path);
      if (f && wellKnownName(f) === "deleteditems") await x.mb.expunge(loc.path, [loc.uid]);
      else {
        const trash = await specialPath(x, "deleteditems", "Trash");
        const map = await x.mb.move(loc.path, [loc.uid], trash);
        const nu = map.get(loc.uid);
        if (nu !== undefined) messageChanged(x, "created", trash, (await x.mb.status(trash)).uidValidity, nu);
      }
      messageChanged(x, "deleted", loc.path, loc.uidValidity, loc.uid);
      return noContent(r);
    });
    route("POST", `${base}/permanentDelete`, "Permanently delete a message", async (x, r) => {
      const loc = await locate(x, p(x).messageId);
      await x.mb.expunge(loc.path, [loc.uid]);
      messageChanged(x, "deleted", loc.path, loc.uidValidity, loc.uid);
      return noContent(r);
    });
    route("GET", `${base}/$value`, "Get the MIME content of a message (stream)", async (x, r) => {
      const loc = await locate(x, p(x).messageId);
      const src = await x.mb.openSource(loc.path, loc.uid);
      if (!src) throw NotFound("mail.messageNotFound");
      return pipeToReply(r, src, "text/plain");
    });
    route("POST", `${base}/move`, "Move a message", (x, r) => moveOrCopy(x, r, false));
    route("POST", `${base}/copy`, "Copy a message", (x, r) => moveOrCopy(x, r, true));
    route("POST", `${base}/send`, "Send a draft", async (x, r) => { await sendDraft(x); return r.status(202).send(); });
    route("POST", `${base}/reply`, "Reply", (x, r) => replyAction(x, "reply", false, r));
    route("POST", `${base}/replyAll`, "Reply all", (x, r) => replyAction(x, "replyAll", false, r));
    route("POST", `${base}/forward`, "Forward", (x, r) => replyAction(x, "forward", false, r));
    route("POST", `${base}/createReply`, "Create a reply draft", (x, r) => replyAction(x, "reply", true, r));
    route("POST", `${base}/createReplyAll`, "Create a reply-all draft", (x, r) => replyAction(x, "replyAll", true, r));
    route("POST", `${base}/createForward`, "Create a forward draft", (x, r) => replyAction(x, "forward", true, r));
    route("GET", `${base}/attachments`, "List attachments", (x) => listAttachments(x));
    route("POST", `${base}/attachments`, "Add an attachment (up to 3 MB)", (x, r) => addAttachment(x, r));
    route("POST", `${base}/attachments/createUploadSession`, "Create an upload session for large attachments (3–150 MB)", (x, r) => startUploadSession(x, r));
    route("GET", `${base}/attachments/:attachmentId`, "Get an attachment", async (x) => {
      return {
        "@odata.context": ctxUrl(x, `messages('${p(x).messageId}')/attachments/$entity`),
        ...selectOut(await oneAttachment(x), odata(x.req)),
      };
    });
    route("GET", `${base}/attachments/:attachmentId/$value`, "Get the raw content of an attachment (stream)", async (x, r) => {
      const index = decodeAttachmentId(p(x).attachmentId);
      const loc = await locate(x, p(x).messageId);
      const src = await x.mb.openSource(loc.path, loc.uid);
      if (!src) throw NotFound("mail.messageNotFound");
      return streamAttachment(r, src, index);
    });
    route("DELETE", `${base}/attachments/:attachmentId`, "Delete an attachment", async (x, r) => {
      // Anhang aus einem Entwurf entfernen = umschreiben: ganze Rohmail (eigene, kleine Daten)
      const m = await loadMessage(x, p(x).messageId);
      const i = decodeAttachmentId(p(x).attachmentId);
      if (!m.parsed.attachments[i]) throw NotFound("mail.attachmentNotFound");
      const n = await rewrite(x, m, {}, [], i);
      messageChanged(x, "updated", m.loc.path, n.uidValidity, n.uid);
      return noContent(r);
    });
  }
  route("POST", "/messages", "Create a draft", async (x, r) => {
    r.status(201);
    return createDraft(x, messageInput(body(x.req)), undefined);
  });
  route("POST", "/mailFolders/:folderId/messages", "Create a message in a folder", async (x, r) => {
    const f = await resolveFolder(x, p(x).folderId);
    r.status(201);
    return createDraft(x, messageInput(body(x.req)), f.path);
  });
  route("POST", "/sendMail", "Send mail", async (x, r) => {
    const b = body(x.req);
    const msg = messageInput(b.message);
    if (msg.categories) checkCategories(msg.categories);
    await sendComposed(x, msg, { messageId: newMessageId(x.mb.address), save: b.saveToSentItems !== false && b.saveToSentItems !== "false" });
    return r.status(202).send();
  });

  // Einstellungen
  route("GET", "/mailboxSettings", "Get mailbox settings", async (x) => {
    const { st, view } = await loadSettings(x);
    const archive = (await folders(x)).find((f) => wellKnownName(f) === "archive");
    return settingsOut(x, st, view.vacation, archive ? encodeFolderId(archive.path) : null);
  });
  route("PATCH", "/mailboxSettings", "Update mailbox settings", (x) => patchSettings(x));
  route("GET", "/mailboxSettings/automaticRepliesSetting", "Get automatic replies", async (x) => {
    const { view } = await loadSettings(x);
    return { "@odata.context": ctxUrl(x, "mailboxSettings/automaticRepliesSetting"), ...view.vacation };
  });
  // Unterpfad wie die Eigenschaft: Körper ist das automaticRepliesSetting selbst (gleiche Prüfung wie PATCH /mailboxSettings)
  route("PATCH", "/mailboxSettings/automaticRepliesSetting", "Update automatic replies", async (x) => {
    const { "@odata.context": _ctx, ...a } = body(x.req);
    const out = await patchSettings(x, { automaticRepliesSetting: a });
    return { "@odata.context": ctxUrl(x, "mailboxSettings/automaticRepliesSetting"), ...(out.automaticRepliesSetting as object) };
  });

  // Relevant/Sonstige: Absender-Regeln wie Graph (inferenceClassificationOverride), im KvStore je Postfach
  route("GET", "/inferenceClassification", "Get the Focused Inbox settings (overrides)", async (x) => ({
    "@odata.context": ctxUrl(x, "inferenceClassification/$entity"),
    overrides: (await loadOverrides(x.scope)).map((o) => { const { "@odata.context": _c, ...r } = overrideOut(x, o); return r; }),
  }));
  route("GET", "/inferenceClassification/overrides", "List Focused Inbox overrides", async (x) => ({
    "@odata.context": ctxUrl(x, "inferenceClassification/overrides"),
    value: (await loadOverrides(x.scope)).map((o) => { const { "@odata.context": _c, ...r } = overrideOut(x, o); return r; }),
  }));
  route("POST", "/inferenceClassification/overrides", "Create a Focused Inbox override (applies to future messages of the sender)", async (x, r) => {
    const b = body(x.req) as { classifyAs?: unknown; senderEmailAddress?: { name?: unknown; address?: unknown } };
    const classifyAs = checkClassifyAs(b.classifyAs);
    const address = b.senderEmailAddress?.address;
    if (typeof address !== "string" || !/^[^@\s]+@[^@\s]+$/.test(address.trim())) throw BadRequest("request.missing", { name: "senderEmailAddress.address" });
    const name = typeof b.senderEmailAddress?.name === "string" ? b.senderEmailAddress.name : address.trim();
    const list = await loadOverrides(x.scope);
    const now = new Date().toISOString();
    // wie Graph: gibt es schon eine Regel für die Adresse, wird sie geändert
    let o = list.find((y) => y.senderEmailAddress.address.toLowerCase() === address.trim().toLowerCase());
    if (o) Object.assign(o, { classifyAs, senderEmailAddress: { name, address: address.trim() }, since: now });
    else list.push((o = { id: randomUUID(), classifyAs, senderEmailAddress: { name, address: address.trim() }, since: now }));
    await saveOverrides(x.scope,list);
    x.req.log.info({ postfach: x.mb.address, absender: o.senderEmailAddress.address, einordnung: classifyAs }, "Relevant: Absender-Regel gesetzt");
    r.status(201);
    return overrideOut(x, o);
  });
  route("PATCH", "/inferenceClassification/overrides/:overrideId", "Update a Focused Inbox override", async (x) => {
    const b = body(x.req) as { classifyAs?: unknown; senderEmailAddress?: unknown };
    if (b.senderEmailAddress !== undefined) throw BadRequest("mail.inferenceSenderFixed");
    const list = await loadOverrides(x.scope);
    const o = list.find((y) => y.id === p(x).overrideId);
    if (!o) throw NotFound("mail.inferenceOverrideNotFound");
    if (b.classifyAs !== undefined) {
      const v = checkClassifyAs(b.classifyAs);
      if (v !== o.classifyAs) Object.assign(o, { classifyAs: v, since: new Date().toISOString() });
    }
    await saveOverrides(x.scope,list);
    return overrideOut(x, o);
  });
  route("DELETE", "/inferenceClassification/overrides/:overrideId", "Delete a Focused Inbox override", async (x, r) => {
    const list = await loadOverrides(x.scope);
    const rest = list.filter((y) => y.id !== p(x).overrideId);
    if (rest.length === list.length) throw NotFound("mail.inferenceOverrideNotFound");
    await saveOverrides(x.scope,rest);
    x.req.log.info({ postfach: x.mb.address, regel: p(x).overrideId }, "Relevant: Absender-Regel entfernt");
    return noContent(r);
  });

  // Regeln (Sieve); Filter aus SOGo/anderen Skripten erscheinen schreibgeschützt
  const readOnly = (id: string, ro: MessageRule[]) => {
    if (ro.some((r) => r.id === id)) throw BadRequest("mail.ruleReadOnly");
  };
  route("GET", "/mailFolders/:folderId/messageRules", "List inbox rules", async (x) => {
    await inboxGuard(x);
    const { st, view } = await loadSettings(x);
    return {
      "@odata.context": ctxUrl(x, "mailFolders('inbox')/messageRules"),
      value: [...st.rules.sort((a, b) => a.sequence - b.sequence), ...view.readOnlyRules],
    };
  });
  route("GET", "/mailFolders/:folderId/messageRules/:ruleId", "Get an inbox rule", async (x) => {
    await inboxGuard(x);
    const { st, view } = await loadSettings(x);
    const r = [...st.rules, ...view.readOnlyRules].find((y) => y.id === p(x).ruleId);
    if (!r) throw NotFound("mail.ruleNotFound");
    return ruleOut(x, r);
  });
  route("POST", "/mailFolders/:folderId/messageRules", "Create an inbox rule", async (x, reply) => {
    await inboxGuard(x);
    const b = body(x.req) as Partial<MessageRule>;
    if (typeof b.displayName !== "string" || !b.displayName) throw BadRequest("request.missing", { name: "displayName" });
    validateRule(b);
    const { store, st } = await loadSettings(x);
    const rule: MessageRule = {
      id: randomUUID(),
      displayName: b.displayName,
      sequence: typeof b.sequence === "number" ? b.sequence : Math.max(0, ...st.rules.map((r) => r.sequence)) + 1,
      isEnabled: b.isEnabled !== false,
      hasError: false,
      isReadOnly: false,
      conditions: b.conditions ?? {},
      actions: b.actions ?? {},
    };
    const resolve = await folderResolver(x);
    if (rule.actions.moveToFolder && resolve(rule.actions.moveToFolder) === undefined) throw BadRequest("mail.ruleFolderNotFound");
    st.rules.push(rule);
    await store.save(st, resolve);
    reply.status(201);
    return ruleOut(x, rule);
  });
  route("PATCH", "/mailFolders/:folderId/messageRules/:ruleId", "Update an inbox rule", async (x) => {
    await inboxGuard(x);
    const b = body(x.req) as Partial<MessageRule>;
    validateRule(b);
    const { store, st, view } = await loadSettings(x);
    readOnly(p(x).ruleId, view.readOnlyRules);
    const i = st.rules.findIndex((y) => y.id === p(x).ruleId);
    if (i < 0) throw NotFound("mail.ruleNotFound");
    const r = st.rules[i];
    st.rules[i] = {
      ...r,
      ...(b.displayName !== undefined ? { displayName: b.displayName } : {}),
      ...(b.sequence !== undefined ? { sequence: b.sequence } : {}),
      ...(b.isEnabled !== undefined ? { isEnabled: b.isEnabled } : {}),
      ...(b.conditions !== undefined ? { conditions: b.conditions } : {}),
      ...(b.actions !== undefined ? { actions: b.actions } : {}),
    };
    await store.save(st, await folderResolver(x));
    return ruleOut(x, st.rules[i]);
  });
  route("DELETE", "/mailFolders/:folderId/messageRules/:ruleId", "Delete an inbox rule", async (x, reply) => {
    await inboxGuard(x);
    const { store, st, view } = await loadSettings(x);
    readOnly(p(x).ruleId, view.readOnlyRules);
    const n = st.rules.length;
    st.rules = st.rules.filter((y) => y.id !== p(x).ruleId);
    if (st.rules.length === n) throw NotFound("mail.ruleNotFound");
    await store.save(st, await folderResolver(x));
    return noContent(reply);
  });

  // Mailsuche hängt sich in die gemeinsame Suche (POST /v1.0/search/query) ein
  registerSearchProvider(mailSearch);
}

// ---------------------------------------------------------------- Suche (search/query, entityType message)
const SEARCH_DROP = new Set(["body", "toRecipients", "ccRecipients", "bccRecipients", "flag", "categories", "@odata.etag", "changeKey", "isDeliveryReceiptRequested", "isReadReceiptRequested", "internetMessageHeaders"]);

/** So viel vom Körper eines Treffers wird für die Vorschau (summary) betrachtet. */
const SUMMARY_SOURCE_MAX = 200_000;

/** Treffer über alle Ordner, neueste zuerst (wie Graph bei Nachrichten). */
async function searchMail(x: Ctx, query: string, from: number, size: number, fields?: string[]) {
  const { criteria, terms } = kqlToCriteria(query);
  type Hit = { path: string; uidValidity: number; uid: number; date: Date };
  const hits: Hit[] = [];
  for (const f of await folders(x)) {
    const found = await x.mb.search(f.path, criteria);
    if (!found.length) continue;
    const st = await x.mb.status(f.path);
    for (const h of found) hits.push({ path: f.path, uidValidity: st.uidValidity, uid: h.uid, date: h.date });
  }
  hits.sort((a, b) => b.date.getTime() - a.date.getTime() || b.uid - a.uid);
  const page = hits.slice(from, from + size);
  const out = [];
  for (const [i, h] of page.entries()) {
    const msg = await renderAt(x, h.path, h.uidValidity, h.uid, undefined, false);
    const body = (msg.body as { content?: string } | undefined)?.content ?? "";
    // nur für die Vorschau: Anfang des Körpers genügt, Tags linear entfernen (mail/html.ts)
    const text = String(msg.subject ?? "") + " " + stripTags(body.slice(0, SUMMARY_SOURCE_MAX), " ", true).replace(/&nbsp;/g, " ");
    const resource: Record<string, unknown> = { "@odata.type": "#microsoft.graph.message" };
    for (const [k, v] of Object.entries(msg)) if (!SEARCH_DROP.has(k) && (!fields?.length || fields.includes(k) || k === "id")) resource[k] = v;
    out.push({
      hitId: String(msg.id),
      rank: from + i + 1,
      summary: summarize(text, terms),
      resource: resource as Record<string, unknown> & { "@odata.type": string },
    });
  }
  return { hits: out, total: hits.length, moreResultsAvailable: from + size < hits.length };
}

const mailSearch: SearchProvider = {
  entityTypes: ["message"],
  async search(caller, query, opts, req) {
    const h = mailHooks();
    const mb = await h.backend(caller);
    const x = makeCtx(req, caller, mb, undefined, caller.id);
    try {
      return await searchMail(x, query, opts.from, opts.size, opts.fields);
    } finally {
      await mb.close();
    }
  },
};

