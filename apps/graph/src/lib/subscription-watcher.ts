// Hintergrund-Abgleich für Webhook-Abos: erkennt Änderungen von außen (SOGo-Oberfläche, Thunderbird, Handy, IMAP-Programme)
// über die vorhandenen Delta-Mechanismen und meldet sie wie Graph.
// - Kalender, Kontakte, Aufgaben: CalDAV/CardDAV sync-collection (sync-token) + ETag-Merker je Objekt
//   (SOGo liefert Änderungen derselben Sekunde erneut; der Merker verhindert doppelte Meldungen und trennt created/updated)
// - Mail: IMAP STATUS (UIDVALIDITY, HIGHESTMODSEQ) + UID-Menge + CHANGEDSINCE (CONDSTORE); nur lesend
// - Dateien (me/drive/root, users/{id}/drive/root, drives/{id}/root): Delta-Merker ist der ETag der Laufwerkswurzel –
//   OpenCloud gibt jede Änderung im Baum bis zur Wurzel weiter. Wie Graph nur changeType "updated" für die Wurzel; der
//   Abonnent holt die Einzelheiten über delta. Token: laufende Anmeldung des Benutzers (userAccessToken, lib/sessions.ts); ohne sie reauthorizationRequired.
// Der Abgleich nutzt einen synthetischen Aufrufer aus den Abo-Daten (ownerId, Benutzername, Adresse, Postfach).
// Nur ein Abgleich gleichzeitig je Prozess; mehrere Instanzen sperren sich über den KvStore (Lease mit Prüfung).
import { randomUUID } from "node:crypto";
import type { Caller } from "../auth.js";
import { GraphError } from "../errors.js";
import { isDefaultCollection, isEventCollection, isTaskCollection, type DavBackend } from "../dav/backend.js";
import { davBackendFor } from "../dav/context.js";
import { collectionId, objectId, parseCollectionId } from "../dav/ids.js";
import { mailHooks } from "../mail/context.js";
import { openMailBackend } from "../mail/shared.js";
import { wellKnownName } from "../mail/convert.js";
import { decodeFolderId, decodeUidSet, encodeMessageId, encodeUidSet } from "../mail/ids.js";
import type { MailBackend } from "../mail/types.js";
import { resolveDriveId, type DriveSelector } from "../files/drive.js";
import { OpenCloud, spacePath } from "../files/opencloud.js";
import { InvalidUser, lookupUser } from "./identity.js";
import { authorize } from "./permissions.js";
import { services } from "./services.js";
import { kv } from "./store.js";
import {
  changeNotification, normResource, removeSubscription, retryPending, deliver, sendLifecycle, subscriptionStore, wants,
  type ChangeNotification, type Subscription,
} from "./subscriptions.js";

export const STATE_NS = "subscription-state";
const LOCK_NS = "subscription-lock";

// ---------------------------------------------------------------- Ressourcen der Abos
export type Target =
  | { kind: "events"; calendar?: string } // ohne calendar: alle Terminkalender; "default" = Standardkalender
  | { kind: "contacts"; folder?: string }
  | { kind: "tasks"; list: string }
  | { kind: "messages"; folder?: string }
  | { kind: "drive"; drive?: string }; // ohne drive: persönliches Laufwerk des Benutzers

/** Graph-Ressourcenpfad -> Postfach bzw. Benutzer (users/{x}) und beobachtetes Ziel; undefined = kein Abgleich möglich. */
export function parseResource(resource: string): { mailbox?: string; target: Target } | undefined {
  const r = normResource(resource);
  const d = /^drives\/([^/]+)\/root$/i.exec(r);
  if (d) return { target: { kind: "drive", drive: decodeURIComponent(d[1]) } };
  const m = /^(?:me|users\/([^/]+))\/(.+)$/i.exec(r);
  if (!m) return undefined;
  const mailbox = m[1] && !/^me$/i.test(m[1]) ? decodeURIComponent(m[1]) : undefined;
  const rest = m[2];
  let x: RegExpExecArray | null;
  if (/^events$/i.test(rest)) return { mailbox, target: { kind: "events" } };
  if (/^calendar\/events$/i.test(rest)) return { mailbox, target: { kind: "events", calendar: "default" } };
  if ((x = /^calendars\/([^/]+)\/events$/i.exec(rest))) return { mailbox, target: { kind: "events", calendar: x[1] } };
  if (/^contacts$/i.test(rest)) return { mailbox, target: { kind: "contacts" } };
  if ((x = /^contactFolders\/([^/]+)\/contacts$/i.exec(rest))) return { mailbox, target: { kind: "contacts", folder: x[1] } };
  if ((x = /^todo\/lists\/([^/]+)\/tasks$/i.exec(rest))) return { mailbox, target: { kind: "tasks", list: x[1] } };
  if (/^messages$/i.test(rest)) return { mailbox, target: { kind: "messages" } };
  if ((x = /^mailFolders\/([^/]+)\/messages$/i.exec(rest))) return { mailbox, target: { kind: "messages", folder: x[1] } };
  if (/^drive\/root$/i.test(rest)) return { mailbox, target: { kind: "drive" } };
  return undefined;
}

/**
 * Graph-Pfad der beobachteten Ressource in der Schreibweise der Routen ("/v1.0/users/{x}/messages" …). Darauf wird ein
 * Abo berechtigt (lib/permissions.ts) – abgeleitet aus genau der Zerlegung, mit der der Abgleich später arbeitet, nicht
 * aus der Zeichenkette des Aufrufers (users('x')/…, V1.0/…, Gross-/Kleinschreibung).
 */
export function resourcePath(p: { mailbox?: string; target: Target }): string {
  const t = p.target;
  const seg = encodeURIComponent;
  if (t.kind === "drive" && t.drive !== undefined) return `/v1.0/drives/${seg(t.drive)}/root`;
  const base = p.mailbox === undefined ? "/v1.0/me" : `/v1.0/users/${seg(p.mailbox)}`;
  if (t.kind === "events") return base + (t.calendar === undefined ? "/events" : t.calendar === "default" ? "/calendar/events" : `/calendars/${seg(t.calendar)}/events`);
  if (t.kind === "contacts") return base + (t.folder === undefined ? "/contacts" : `/contactFolders/${seg(t.folder)}/contacts`);
  if (t.kind === "tasks") return `${base}/todo/lists/${seg(t.list)}/tasks`;
  if (t.kind === "messages") return base + (t.folder === undefined ? "/messages" : `/mailFolders/${seg(t.folder)}/messages`);
  return `${base}/drive/root`;
}

/** Laufwerks-Abo? (Graph erlaubt dort nur changeType "updated") */
export const isDriveResource = (resource: string) => parseResource(resource)?.target.kind === "drive";

/** Postfach für den synthetischen Aufrufer (users/{x}/… beim Anlegen merken). */
export const mailboxOf = (resource: string) => parseResource(resource)?.mailbox;

export function syntheticCaller(s: Subscription): Caller {
  return {
    id: s.ownerId,
    username: s.owner?.username ?? s.ownerId,
    email: s.owner?.email,
    name: s.owner?.name,
    groups: [],
    scopes: [],
    token: "",
    claims: { sub: s.ownerId, synthetic: "subscription-watcher" },
    // Abo einer Anwendung: mit deren Rollen vom Anlegen (sonst hielte die echte Anbindung es für ein fremdes Postfach)
    ...(s.owner?.app ? { app: s.owner.app } : {}),
  };
}

// ---------------------------------------------------------------- Zustand je Abo
interface DavState { kind: "dav"; path: string; token: string; etags: Record<string, string> }
interface MailState { kind: "mail"; path: string; uidValidity: number; modseq?: number; messages: number; uids: string }
interface DriveState { kind: "drive"; driveId: string; etag: string }
interface SubState { resources: Record<string, DavState | MailState | DriveState>; at: string }

const userSeg = (s: Subscription, mailbox?: string) => `Users/${mailbox ?? s.ownerId}`;

type Emit = (n: ChangeNotification) => void;

// --- Kalender/Kontakte/Aufgaben
async function davPaths(b: DavBackend, t: Target): Promise<string[]> {
  if (t.kind === "events") {
    const cals = (await b.listCollections("calendar")).filter(isEventCollection);
    if (!t.calendar) return cals.map((c) => c.path);
    if (t.calendar === "default") { const d = cals.find(isDefaultCollection) ?? cals[0]; return d ? [d.path] : []; }
    const p = parseCollectionId(t.calendar);
    if (!cals.some((c) => c.path === p)) throw new GraphError(404, "itemNotFound", "cal.calendarNotFound");
    return [p];
  }
  if (t.kind === "contacts") {
    const books = await b.listCollections("addressbook");
    if (!t.folder) return books.map((c) => c.path);
    const p = parseCollectionId(t.folder);
    if (!books.some((c) => c.path === p)) throw new GraphError(404, "itemNotFound", "contacts.folderNotFound");
    return [p];
  }
  if (t.kind === "tasks") {
    const p = parseCollectionId(t.list);
    if (!(await b.listCollections("calendar")).filter(isTaskCollection).some((c) => c.path === p)) throw new GraphError(404, "itemNotFound", "todo.listNotFound");
    return [p];
  }
  return [];
}

async function scanDav(s: Subscription, t: Target, prev: SubState | undefined, next: SubState, emit?: Emit) {
  const caller = syntheticCaller(s);
  const b = await davBackendFor(caller, s.owner?.mailbox);
  const comp = t.kind === "events" ? "BEGIN:VEVENT" : t.kind === "tasks" ? "BEGIN:VTODO" : "BEGIN:VCARD";
  const user = userSeg(s, s.owner?.mailbox);
  for (const path of await davPaths(b, t)) {
    const key = `dav:${path}`;
    const old = prev?.resources[key] as DavState | undefined;
    const res = await b.sync(path, old?.token || undefined);
    const etags: Record<string, string> = { ...(old?.etags ?? {}) };
    const resOf = (name: string) => {
      const id = objectId(path, name);
      if (t.kind === "events") return { r: `${user}/Events/${id}`, type: "#Microsoft.Graph.Event", id };
      if (t.kind === "contacts") return { r: `${user}/Contacts/${id}`, type: "#Microsoft.Graph.Contact", id };
      return { r: `${user}/todo/lists/${collectionId(path)}/tasks/${id}`, type: "#microsoft.graph.todoTask", id };
    };
    for (const o of res.changed) {
      if (!o.data.includes(comp)) continue;
      const before = etags[o.name];
      etags[o.name] = o.etag;
      if (!old || before === o.etag) continue; // Grundstand bzw. schon gemeldet (SOGo: gleiche Sekunde)
      const x = resOf(o.name);
      emit?.(changeNotification(s, before === undefined ? "created" : "updated", x.r, x.type, x.id, `W/"${o.etag.replace(/^W\//, "").replace(/"/g, "")}"`));
    }
    for (const name of res.deleted) {
      if (!(name in etags)) continue;
      delete etags[name];
      if (!old) continue;
      const x = resOf(name);
      emit?.(changeNotification(s, "deleted", x.r, x.type, x.id));
    }
    next.resources[key] = { kind: "dav", path, token: res.token, etags };
  }
}

// --- Mail (nur lesend über den Mail-Adapter)
async function mailFolders(mb: MailBackend, t: Extract<Target, { kind: "messages" }>) {
  const all = await mb.listFolders();
  if (!t.folder) return all.map((f) => f.path);
  const wk = t.folder.toLowerCase();
  const f = all.find((x) => wellKnownName(x) === wk) ?? all.find((x) => x.path === decodeFolderId(t.folder!));
  if (!f) throw new GraphError(404, "itemNotFound", "mail.folderNotFound");
  return [f.path];
}

async function scanMail(s: Subscription, t: Extract<Target, { kind: "messages" }>, prev: SubState | undefined, next: SubState, emit?: Emit) {
  // wie routes/mail.ts: delegiertes Abo auf ein freigegebenes Postfach läuft über die eigene Anmeldung (mail/shared.ts)
  const { mb } = await openMailBackend(mailHooks(), syntheticCaller(s), s.owner?.mailbox);
  const user = userSeg(s, s.owner?.mailbox);
  try {
    for (const path of await mailFolders(mb, t)) {
      const key = `mail:${path}`;
      const old = prev?.resources[key] as MailState | undefined;
      const st = await mb.status(path);
      if (old && old.uidValidity === st.uidValidity && old.messages === st.messages && st.highestModseq !== undefined && old.modseq === st.highestModseq) {
        next.resources[key] = old;
        continue;
      }
      const uids = (await mb.search(path, { all: true })).map((h) => h.uid);
      const cur: MailState = { kind: "mail", path, uidValidity: st.uidValidity, modseq: st.highestModseq, messages: st.messages, uids: encodeUidSet(uids) };
      next.resources[key] = cur;
      if (!old) continue;
      const res = (uid: number, v = st.uidValidity) => {
        const id = encodeMessageId(path, v, uid);
        return { r: `${user}/Messages/${id}`, id };
      };
      if (old.uidValidity !== st.uidValidity) {
        // Ordner neu aufgebaut: alte Kennungen ungültig -> wie Graph "missed", Abonnent gleicht über delta ab
        await sendLifecycle(s, "missed");
        continue;
      }
      const before = new Set(decodeUidSet(old.uids));
      const now = new Set(uids);
      for (const u of uids) if (!before.has(u)) { const x = res(u); emit?.(changeNotification(s, "created", x.r, "#Microsoft.Graph.Message", x.id)); }
      for (const u of before) if (!now.has(u)) { const x = res(u); emit?.(changeNotification(s, "deleted", x.r, "#Microsoft.Graph.Message", x.id)); }
      if (old.modseq !== undefined && st.highestModseq !== undefined && st.highestModseq !== old.modseq) {
        for (const u of await mb.changedSince(path, old.modseq)) {
          if (before.has(u) && now.has(u)) { const x = res(u); emit?.(changeNotification(s, "updated", x.r, "#Microsoft.Graph.Message", x.id)); }
        }
      }
    }
  } finally {
    await mb.close().catch(() => undefined);
  }
}

// --- Dateien (delegiert: Token aus der Anmeldung des Benutzers, nur solange er angemeldet ist; Anwendung: App-Token)
async function scanDrive(s: Subscription, t: Extract<Target, { kind: "drive" }>, prev: SubState | undefined, next: SubState, emit?: Emit) {
  // Delegiert: immer die Sitzung des Abo-Eigentümers (ein fremdes Laufwerk nur, soweit OpenCloud es ihm freigibt).
  // Anwendung: App-Token des Benutzers aus users/{x}/drive/root – dessen Laufwerk ist für OpenCloud "me".
  let userId = s.ownerId;
  let sel: DriveSelector = t.drive ? { kind: "drive", id: t.drive } : s.owner?.mailbox ? { kind: "user", id: s.owner.mailbox } : { kind: "me" };
  if (s.owner?.app) {
    if (!s.owner.mailbox) throw new GraphError(403, "accessDenied", "subs.driveAppNeedsUser");
    const u = await lookupUser(s.owner.mailbox);
    if (!u) throw InvalidUser(s.owner.mailbox);
    userId = u.id;
    if (!t.drive) sel = { kind: "me" };
  }
  const oc = new OpenCloud(await services().opencloudFor(userId, s.owner?.app ? { app: s.owner.app.clientId } : undefined));
  const driveId = await resolveDriveId(syntheticCaller(s), oc, sel);
  const root = await oc.stat(spacePath(driveId));
  if (!root) throw new GraphError(404, "itemNotFound", "files.driveNotFound");
  const key = `drive:${driveId}`;
  const old = prev?.resources[key] as DriveState | undefined;
  const cur: DriveState = { kind: "drive", driveId, etag: root.etag ?? root.lastModified ?? "" };
  next.resources[key] = cur;
  if (old && old.etag !== cur.etag) emit?.(changeNotification(s, "updated", normResource(s.resource), "#Microsoft.Graph.DriveItem", root.id ?? driveId));
}

/** Fehler, die auf fehlende Berechtigung/Zugangsdaten deuten -> reauthorizationRequired. */
const isAuthError = (e: unknown) => {
  const st = (e as { status?: number; statusCode?: number }).status ?? (e as { statusCode?: number }).statusCode;
  // Rohtext der Gegenstelle steht seit F-19 nur noch in intern, nicht in der Meldung
  const msg = `${String((e as Error)?.message ?? "")} ${String((e as { intern?: string })?.intern ?? "")}`;
  return st === 401 || st === 403 || /HTTP 40[13]\b|authenti|Zugangsdaten|credentials|AUTHENTICATIONFAILED/i.test(msg);
};
const isGone = (e: unknown) => (e as { status?: number }).status === 404;

/** Einen Abgleich für ein Abo: ohne vorherigen Stand nur Grundstand merken (nichts melden). */
export async function scanSubscription(s: Subscription, opts: { baseline?: boolean } = {}): Promise<number> {
  const parsed = parseResource(s.resource);
  if (!parsed) return 0;
  // Abo einer Anwendung: ihre Rollen gelten für die Ressource (erneut geprüft – auch für Abos, die vor der Prüfung beim
  // Anlegen entstanden sind). Delegierte Abos prüft die Anbindung bei jedem Zugriff selbst (Freigabe, backend/real.ts).
  if (s.owner?.app) await authorize(syntheticCaller(s), "GET", resourcePath(parsed));
  const prev = opts.baseline ? undefined : await kv().get<SubState>(STATE_NS, s.id);
  const next: SubState = { resources: {}, at: new Date().toISOString() };
  const out: ChangeNotification[] = [];
  const emit: Emit = (n) => { if (wants(s, n.changeType)) out.push(n); };
  if (parsed.target.kind === "messages") await scanMail(s, parsed.target, prev, next, emit);
  else if (parsed.target.kind === "drive") await scanDrive(s, parsed.target, prev, next, emit);
  else await scanDav(s, parsed.target, prev, next, emit);
  const ttl = Math.max(60, Math.ceil((Date.parse(s.expirationDateTime) - Date.now()) / 1000) + 86400);
  await kv().put(STATE_NS, s.id, next, ttl);
  // Graph bündelt mehrere Meldungen in einem POST
  for (let i = 0; i < out.length; i += 100) await deliver(s, s.notificationUrl, out.slice(i, i + 100));
  return out.length;
}

/** Grundstand direkt beim Anlegen (damit Änderungen bis zum ersten Abgleich nicht verloren gehen). Fehler werden verschluckt. */
export async function baselineSubscription(s: Subscription) {
  try { await scanSubscription(s, { baseline: true }); } catch { /* erster Abgleich holt den Grundstand nach */ }
}

// ---------------------------------------------------------------- Sperre über den KvStore
const me = randomUUID();
type Lease = { holder: string; until: number };

/**
 * Lease im KvStore über putIfAbsent (atomar: MemoryKv im Prozess, SQL Server per MERGE WITH (HOLDLOCK)).
 * Die Ablaufzeit des Eintrags entspricht der Lease: stirbt eine Instanz, wird die Sperre danach von selbst frei.
 */
export async function acquireLock(leaseMs: number): Promise<boolean> {
  const ttl = Math.max(1, Math.ceil(leaseMs / 1000));
  const lease = (): Lease => ({ holder: me, until: Date.now() + leaseMs });
  if (await kv().putIfAbsent(LOCK_NS, "watcher", lease(), ttl)) return true;
  const cur = await kv().get<Lease>(LOCK_NS, "watcher");
  if (!cur) return kv().putIfAbsent(LOCK_NS, "watcher", lease(), ttl); // eben frei geworden
  if (cur.holder === me) {
    await kv().put(LOCK_NS, "watcher", lease(), ttl); // eigene Sperre verlängern
    return true;
  }
  if (cur.until > Date.now()) return false;
  // Alteintrag ohne passende Ablaufzeit (ältere Version): entfernen und erneut atomar bewerben
  await kv().delete(LOCK_NS, "watcher");
  return kv().putIfAbsent(LOCK_NS, "watcher", lease(), ttl);
}
export async function releaseLock() {
  const cur = await kv().get<{ holder: string }>(LOCK_NS, "watcher");
  if (cur?.holder === me) await kv().delete(LOCK_NS, "watcher");
}

// ---------------------------------------------------------------- Abgleich-Runde
let running = false;
export interface TickResult { skipped?: "läuft" | "gesperrt"; scanned: number; notified: number; removed: number; retried: number }

/** Eine Runde: Abgelaufene entfernen, Wiederholungen zustellen, jedes aktive Abo abgleichen. */
export async function runSubscriptionTick(opts: { leaseMs?: number; log?: (msg: string, extra?: unknown) => void } = {}): Promise<TickResult> {
  if (running) return { skipped: "läuft", scanned: 0, notified: 0, removed: 0, retried: 0 };
  running = true;
  const log = opts.log ?? (() => undefined);
  const res: TickResult = { scanned: 0, notified: 0, removed: 0, retried: 0 };
  try {
    if (!(await acquireLock(opts.leaseMs ?? 5 * 60_000))) return { ...res, skipped: "gesperrt" };
    const now = Date.now();
    for (const s of await subscriptionStore().all()) {
      if (Date.parse(s.expirationDateTime) <= now) {
        // wie Graph: abgelaufene Abos verschwinden ohne Meldung
        await removeSubscription(s.id);
        res.removed++;
        continue;
      }
      if (s.needsReauth || !parseResource(s.resource)) continue;
      try {
        res.notified += await scanSubscription(s);
        res.scanned++;
      } catch (e) {
        if (isGone(e)) {
          log("Abo-Ressource verschwunden, Abo entfernt", { id: s.id, resource: s.resource });
          await sendLifecycle(s, "subscriptionRemoved");
          await removeSubscription(s.id);
          res.removed++;
        } else if (isAuthError(e)) {
          log("Abo braucht neue Berechtigung", { id: s.id });
          s.needsReauth = true;
          await subscriptionStore().update(s);
          await sendLifecycle(s, "reauthorizationRequired");
        } else {
          log("Abgleich fehlgeschlagen", { id: s.id, err: (e as Error).message });
        }
      }
    }
    res.retried = await retryPending();
    return res;
  } finally {
    await releaseLock().catch(() => undefined);
    running = false;
  }
}

/**
 * Startet den Hintergrund-Abgleich (von server.ts aufzurufen). Intervall aus SUBSCRIPTION_POLL_SECONDS (Standard 60).
 * Gibt eine Stopp-Funktion zurück.
 */
export function startSubscriptionWatcher(opts: { intervalMs?: number; log?: (msg: string, extra?: unknown) => void } = {}): () => void {
  const sec = Number(process.env.SUBSCRIPTION_POLL_SECONDS);
  const interval = opts.intervalMs ?? (Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
  const lease = Math.max(interval * 3, 60_000);
  const timer = setInterval(() => {
    void runSubscriptionTick({ leaseMs: lease, log: opts.log }).catch((e) => opts.log?.("Abgleich-Runde fehlgeschlagen", { err: (e as Error).message }));
  }, interval);
  timer.unref();
  return () => clearInterval(timer);
}
