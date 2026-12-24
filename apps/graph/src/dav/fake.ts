// Attrappe des DAV-Adapters: alles im Speicher, mit Sync-Token-Protokoll und Frei/Gebucht-Tabelle.
import { randomUUID } from "node:crypto";
import { GraphError, NotFound } from "../errors.js";
import type { BusyPeriod, CollectionKind, DavBackend, DavCollection, DavObject, FreeBusyResult, ListOptions, SyncResult } from "./backend.js";

interface Coll extends DavCollection {
  objects: Map<string, DavObject>;
  log: { rev: number; name: string; deleted: boolean }[];
  rev: number;
}

export class FakeDavBackend implements DavBackend {
  private colls = new Map<string, Coll>();
  private seq = 0;
  /** Frei/Gebucht je Adresse (für getSchedule/findMeetingTimes) */
  busy: Record<string, BusyPeriod[]> = {};

  constructor(public readonly owner = "alex@wolke.example", public readonly ownerName = "Alex") {
    this.add({ path: "Calendar/personal", kind: "calendar", displayName: "Persönlicher Kalender", color: "#4a90e2", components: ["VEVENT", "VTODO"] });
    this.add({ path: "Contacts/personal", kind: "addressbook", displayName: "Persönliches Adressbuch" });
  }

  private add(c: DavCollection) {
    const k: Coll = { ...c, objects: new Map(), log: [], rev: 0 };
    this.colls.set(c.path, k);
    return k;
  }
  private coll(path: string) {
    const c = this.colls.get(path);
    if (!c) throw NotFound("dav.collectionNotFound");
    return c;
  }
  private pub(c: Coll): DavCollection {
    return { path: c.path, kind: c.kind, displayName: c.displayName, color: c.color, components: c.components, ctag: String(c.rev) };
  }

  async listCollections(kind: CollectionKind) {
    return [...this.colls.values()].filter((c) => c.kind === kind).map((c) => this.pub(c));
  }
  async createCollection(kind: CollectionKind, displayName: string, opts: { color?: string; components?: string[] } = {}) {
    const base = kind === "calendar" ? "Calendar" : "Contacts";
    // wie SOGo: Sammlungen melden immer VEVENT+VTODO, reine Aufgabenlisten tragen "todo-" im Pfad
    const todo = kind === "calendar" && !!opts.components?.length && opts.components.every((c) => c === "VTODO");
    return this.pub(this.add({ path: `${base}/${todo ? "todo-" : ""}${randomUUID()}`, kind, displayName, color: opts.color, components: kind === "calendar" ? ["VEVENT", "VTODO"] : undefined }));
  }
  async updateCollection(path: string, patch: { displayName?: string; color?: string }) {
    const c = this.coll(path);
    if (patch.displayName !== undefined) c.displayName = patch.displayName;
    if (patch.color !== undefined) c.color = patch.color;
    return this.pub(c);
  }
  async deleteCollection(path: string) {
    this.coll(path);
    this.colls.delete(path);
  }
  async listObjects(path: string, opts: ListOptions = {}) {
    const all = [...this.coll(path).objects.values()];
    return opts.comp ? all.filter((o) => o.data.includes(`BEGIN:${opts.comp}`)) : all;
  }
  async getObject(path: string, name: string) {
    return this.coll(path).objects.get(name);
  }
  async putObject(path: string, name: string, data: string, etag?: string | null) {
    const c = this.coll(path);
    const cur = c.objects.get(name);
    if (etag === null && cur) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.alreadyExists");
    if (typeof etag === "string" && cur && cur.etag !== etag) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.changedMeanwhile");
    const o: DavObject = { name, etag: `"${++this.seq}"`, data };
    c.objects.set(name, o);
    c.log.push({ rev: ++c.rev, name, deleted: false });
    return o;
  }
  async deleteObject(path: string, name: string) {
    const c = this.coll(path);
    if (!c.objects.delete(name)) throw NotFound();
    c.log.push({ rev: ++c.rev, name, deleted: true });
  }
  async sync(path: string, token?: string): Promise<SyncResult> {
    const c = this.coll(path);
    const since = token ? Number(token.replace(/^fake-/, "")) : 0;
    const changed = new Map<string, boolean>();
    for (const e of c.log) if (e.rev > since) changed.set(e.name, e.deleted);
    const res: SyncResult = { changed: [], deleted: [], token: `fake-${c.rev}` };
    for (const [name, deleted] of changed) {
      const o = c.objects.get(name);
      if (deleted || !o) { if (since > 0) res.deleted.push(name); }
      else res.changed.push(o);
    }
    return res;
  }
  async freeBusy(emails: string[], start: number, end: number) {
    const out: Record<string, FreeBusyResult> = {};
    for (const e of emails) {
      const b = this.busy[e.toLowerCase()];
      out[e] = b ? { busy: b.filter((p) => p.start < end && p.end > start) } : { error: "Postfach unbekannt" };
    }
    return out;
  }
}
