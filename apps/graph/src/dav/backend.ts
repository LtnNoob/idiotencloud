// Adapter-Schnittstelle zu CalDAV/CardDAV (SOGo). Routen kennen nur diese Schnittstelle;
// Tests setzen eine Attrappe (FakeDavBackend), der Betrieb die echte CalDavBackend.
import type { Caller } from "../auth.js";

export type CollectionKind = "calendar" | "addressbook";

export interface DavCollection {
  /** Pfad relativ zur DAV-Wurzel des Benutzers, z. B. "Calendar/personal" */
  path: string;
  kind: CollectionKind;
  displayName: string;
  color?: string;
  /** Unterstützte Komponenten bei Kalendern (VEVENT, VTODO) */
  components?: string[];
  ctag?: string;
}

export interface DavObject {
  /** Ressourcenname in der Sammlung, z. B. "abc.ics" */
  name: string;
  etag: string;
  data: string;
}

export interface SyncResult {
  changed: DavObject[];
  deleted: string[];
  token: string;
}

export type BusyStatus = "free" | "tentative" | "busy" | "oof" | "workingElsewhere";
export interface BusyPeriod { start: number; end: number; status: BusyStatus }
export type FreeBusyResult = { busy: BusyPeriod[] } | { error: string };

/**
 * Einschränkung beim Auflisten einer Kalender-Sammlung.
 * comp: nur Objekte mit dieser Komponente (SOGo liefert bei reinem VCALENDAR-Filter nichts, darum immer gesetzt).
 * from/to: nur Objekte, die den Bereich berühren könnten (Serien eingeschlossen); die Routen filtern danach selbst genau.
 */
export interface ListOptions { comp?: "VEVENT" | "VTODO"; from?: number; to?: number }

export interface DavBackend {
  /** E-Mail-Adresse des Postfachinhabers (für Organisator/Teilnehmer-Abgleich) */
  readonly owner: string;
  readonly ownerName?: string;
  listCollections(kind: CollectionKind): Promise<DavCollection[]>;
  createCollection(kind: CollectionKind, displayName: string, opts?: { color?: string; components?: string[] }): Promise<DavCollection>;
  updateCollection(path: string, patch: { displayName?: string; color?: string }): Promise<DavCollection>;
  deleteCollection(path: string): Promise<void>;
  listObjects(path: string, opts?: ListOptions): Promise<DavObject[]>;
  getObject(path: string, name: string): Promise<DavObject | undefined>;
  /** etag: null = nur anlegen (If-None-Match: *), string = If-Match, undefined = ohne Bedingung */
  putObject(path: string, name: string, data: string, etag?: string | null): Promise<DavObject>;
  deleteObject(path: string, name: string, etag?: string): Promise<void>;
  /** RFC 6578 sync-collection */
  sync(path: string, token?: string): Promise<SyncResult>;
  freeBusy(emails: string[], start: number, end: number): Promise<Record<string, FreeBusyResult>>;
}

/**
 * SOGo meldet für jede Kalender-Sammlung VEVENT+VTODO. Aufgabenlisten der Graph liegen darum unter "Calendar/todo-…";
 * der Standardkalender (personal) ist zugleich Standard-Aufgabenliste (wie in SOGo/Thunderbird).
 */
export const isDefaultCollection = (c: { path: string }) => /\/personal$/.test(c.path);
export const isTodoPath = (path: string) => /^Calendar\/todo-/.test(path);
export function isEventCollection(c: DavCollection) {
  return !isTodoPath(c.path) && (!c.components?.length || c.components.includes("VEVENT"));
}
export function isTaskCollection(c: DavCollection) {
  const vtodo = !c.components?.length || c.components.includes("VTODO");
  return vtodo && (isDefaultCollection(c) || isTodoPath(c.path) || !!(c.components?.length && !c.components.includes("VEVENT")));
}

export type DavBackendFactory =(caller: Caller, mailbox?: string) => Promise<DavBackend>;
