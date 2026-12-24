// Echte Anbindung an SOGo über CalDAV/CardDAV (fetch + PROPFIND/REPORT/MKCALENDAR), ohne Fremdbibliothek.
// SOGo-Struktur: <base>/Calendar/<id>/, <base>/Contacts/<id>/, Frei/Gebucht über die Schedule-Outbox (RFC 6638).
//
// Gegen SOGo 5.12 geprüfte Eigenheiten (src/test-real/dav-*.test.ts):
// - calendar-query mit reinem VCALENDAR-Filter liefert nichts; es braucht einen VEVENT-/VTODO-Filter.
// - text-match in calendar-query wird ignoriert (alles kommt zurück) – Suchen filtern selbst.
// - If-None-Match: * beim PUT wird ignoriert (überschreibt), If-Match beim DELETE ebenso – beides prüfen wir selbst.
//   If-Match beim PUT wirkt (412).
// - ETags zählen je Objekt hoch ("gcs00000000", "gcs00000001" …) und sind nur je Objekt eindeutig.
// - sync-token = Unix-Sekunden; Änderungen derselben Sekunde kommen beim nächsten Abgleich erneut (>=).
//   Ungültige Token liefern die ganze Sammlung statt eines Fehlers.
// - freebusy.ifb kennt keinen Zeitraum (fest −7/+7 Tage); die Outbox-Abfrage (POST VFREEBUSY) schon.
// - Ein ATTENDEE gleich dem ORGANIZER wird beim Speichern entfernt; CN des Organisators wird durch den Kontonamen ersetzt.
// - Unter Contacts/ liegt zusätzlich das globale Adressbuch (resourcetype directory) – kein Kontaktordner.
// - vCards werden als VERSION:3.0 gespeichert (auch 4.0-Eingänge; deren Eigenschaften bleiben im 4.0-Stil).
// - MKCALENDAR übernimmt den Pfadnamen; supported-calendar-component-set wird ignoriert (immer VEVENT+VTODO).
// - Antworten als Teilnehmer verschickt SOGo selbst als iTIP-Mail an den Organisator; eine Unterdrückung
//   (sendResponse=false) ließ sich weder über Schedule-Reply: F noch über SCHEDULE-AGENT=CLIENT nachweisen.
import { randomUUID } from "node:crypto";
import { GraphError, NotFound, Upstream } from "../errors.js";
import type { DavAccess } from "../lib/services.js";
import type { BusyPeriod, BusyStatus, CollectionKind, DavBackend, DavCollection, DavObject, FreeBusyResult, ListOptions, SyncResult } from "./backend.js";
import { isMailAddress, parse, props, type Comp } from "./ical.js";
import { parseIcalTime } from "./recurrence.js";
import { icalUtc } from "./tz.js";

const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:a="http://apple.com/ns/ical/"';

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// SOGo kodiert in sync-collection-Antworten Nicht-ASCII als numerische Entitäten (&#228; = ä, gemessen 02.11.2026)
const xmlUnesc = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");

/** Namensraum-Präfixe entfernen, damit einfache Regex-Auswertung reicht. */
const stripNs = (x: string) => x.replace(/<(\/?)[A-Za-z0-9_-]+:/g, "<$1").replace(/\sxmlns(:[A-Za-z0-9_-]+)?="[^"]*"/g, "");
const tag = (x: string, name: string) => new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(x)?.[1];
const tags = (x: string, name: string) => [...x.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
const has = (x: string, name: string) => new RegExp(`<${name}[\\s/>]`).test(x);

export class CalDavBackend implements DavBackend {
  private auth: string;
  constructor(private access: DavAccess, public readonly owner: string, public readonly ownerName?: string) {
    this.auth = "Basic " + Buffer.from(`${access.user}:${access.pass}`).toString("base64");
  }

  private base() {
    return new URL(this.access.baseUrl.endsWith("/") ? this.access.baseUrl : this.access.baseUrl + "/");
  }

  /**
   * Adresse unterhalb der DAV-Wurzel des Postfachs. Jede Anfrage trägt das App-Passwort, darum letzte Schicht für
   * jeden Aufrufer: nur relative Pfade, kein Schema, kein führendes "/", kein Backslash, keine Steuerzeichen, kein
   * "?"/"#", kein "." oder ".." (auch kodiert), kein kodierter Schrägstrich – und das Ergebnis muss Herkunft UND
   * Pfad-Präfix der Basis haben. Sonst 404, ohne dass eine Anfrage das Haus verlässt.
   */
  private url(path: string) {
    const base = this.base();
    const bad =
      typeof path !== "string" ||
      /[\u0000-\u001f\u007f\\?#]/.test(path) ||
      path.startsWith("/") ||
      /^[a-z][a-z0-9+.\-]*:/i.test(path.trim()) ||
      /%(2f|5c)/i.test(path) ||
      path.split("/").some((seg) => /^(\.|%2e){1,2}$/i.test(seg));
    if (bad) throw NotFound();
    const u = new URL(path, base);
    if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname) || u.username || u.password) throw NotFound();
    return u.toString();
  }
  private objectUrl(path: string, name: string) {
    if (!name || name === "." || name === "..") throw NotFound();
    return `${path}/${encodeURIComponent(name)}`;
  }

  /** Alle Abrufe ohne Folgen von Umleitungen: eine Umleitung trüge das App-Passwort zu einem fremden Ziel. */
  private async req(method: string, path: string, opts: { body?: string; headers?: Record<string, string>; ok?: number[] } = {}) {
    const url = this.url(path);
    let r: Response;
    try {
      r = await fetch(url, {
        method,
        headers: { authorization: this.auth, ...(opts.body ? { "content-type": 'application/xml; charset="utf-8"' } : {}), ...opts.headers },
        body: opts.body,
        redirect: "manual",
      });
    } catch (e) {
      throw Upstream("SOGo", (e as Error).message);
    }
    if (r.status === 404) throw NotFound();
    if (r.status === 412) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.changedMeanwhile");
    if (!(opts.ok ?? [200, 201, 204, 207]).includes(r.status)) throw Upstream("SOGo", `${method} ${path}: HTTP ${r.status}`);
    return r;
  }

  private responses(xml: string) {
    return tags(stripNs(xml), "response").map((r) => ({
      href: decodeURIComponent(xmlUnesc(tag(r, "href") ?? "").trim()),
      ok: tags(r, "propstat").filter((p) => /\s200\s/.test(tag(p, "status") ?? "")).map((p) => tag(p, "prop") ?? "").join(""),
      status: tag(r, "status") ?? "",
    }));
  }

  async listCollections(kind: CollectionKind): Promise<DavCollection[]> {
    const home = kind === "calendar" ? "Calendar/" : "Contacts/";
    const body = `<?xml version="1.0"?><d:propfind ${NS}><d:prop><d:displayname/><d:resourcetype/><cs:getctag/><a:calendar-color/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
    const r = await this.req("PROPFIND", home, { body, headers: { depth: "1" } });
    const out: DavCollection[] = [];
    for (const x of this.responses(await r.text())) {
      const isColl = kind === "calendar" ? has(x.ok, "calendar") : has(x.ok, "addressbook") && !has(x.ok, "directory");
      if (!isColl) continue;
      const seg = x.href.replace(/\/$/, "").split("/").pop()!;
      out.push({
        path: `${home}${seg}`,
        kind,
        displayName: xmlUnesc(tag(x.ok, "displayname") ?? seg),
        color: tag(x.ok, "calendar-color")?.trim().slice(0, 7).toLowerCase(),
        components: kind === "calendar" ? [...x.ok.matchAll(/<comp\s+name="([A-Z]+)"/g)].map((m) => m[1]) : undefined,
        ctag: tag(x.ok, "getctag"),
      });
    }
    return out;
  }

  async createCollection(kind: CollectionKind, displayName: string, opts: { color?: string; components?: string[] } = {}) {
    // SOGo ignoriert supported-calendar-component-set (jede Sammlung meldet VEVENT+VTODO); reine Aufgabenlisten
    // erkennt man darum am Pfad "Calendar/todo-…".
    const id = (kind === "calendar" && isTodoOnly(opts.components) ? "todo-" : "") + randomUUID();
    const path = `${kind === "calendar" ? "Calendar" : "Contacts"}/${id}`;
    if (kind === "calendar") {
      const comps = (opts.components ?? ["VEVENT"]).map((c) => `<c:comp name="${c}"/>`).join("");
      const color = opts.color ? `<a:calendar-color>${xmlEsc(opts.color)}</a:calendar-color>` : "";
      await this.req("MKCALENDAR", `${path}/`, {
        body: `<?xml version="1.0"?><c:mkcalendar ${NS}><d:set><d:prop><d:displayname>${xmlEsc(displayName)}</d:displayname>${color}<c:supported-calendar-component-set>${comps}</c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`,
      });
    } else {
      await this.req("MKCOL", `${path}/`, {
        body: `<?xml version="1.0"?><d:mkcol ${NS}><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>${xmlEsc(displayName)}</d:displayname></d:prop></d:set></d:mkcol>`,
      });
    }
    return { path, kind, displayName, color: opts.color, components: kind === "calendar" ? opts.components ?? ["VEVENT"] : undefined };
  }

  async updateCollection(path: string, patch: { displayName?: string; color?: string }) {
    const set = [
      patch.displayName !== undefined ? `<d:displayname>${xmlEsc(patch.displayName)}</d:displayname>` : "",
      patch.color !== undefined ? `<a:calendar-color>${xmlEsc(patch.color)}</a:calendar-color>` : "",
    ].join("");
    await this.req("PROPPATCH", `${path}/`, { body: `<?xml version="1.0"?><d:propertyupdate ${NS}><d:set><d:prop>${set}</d:prop></d:set></d:propertyupdate>` });
    const kind: CollectionKind = path.startsWith("Contacts/") ? "addressbook" : "calendar";
    const c = (await this.listCollections(kind)).find((x) => x.path === path);
    if (!c) throw NotFound();
    return c;
  }

  async deleteCollection(path: string) {
    await this.req("DELETE", `${path}/`);
  }

  private dataProp(path: string) {
    return path.startsWith("Contacts/") ? "<card:address-data/>" : "<c:calendar-data/>";
  }
  private objectsFrom(xml: string): DavObject[] {
    return this.responses(xml)
      .filter((x) => x.ok && !x.href.endsWith("/"))
      .map((x) => ({
        name: x.href.split("/").pop()!,
        etag: xmlUnesc(tag(x.ok, "getetag") ?? "").trim(),
        data: xmlUnesc(tag(x.ok, "calendar-data") ?? tag(x.ok, "address-data") ?? ""),
      }));
  }

  async listObjects(path: string, opts: ListOptions = {}) {
    if (path.startsWith("Contacts/")) {
      const body = `<?xml version="1.0"?><card:addressbook-query ${NS}><d:prop><d:getetag/><card:address-data/></d:prop></card:addressbook-query>`;
      const r = await this.req("REPORT", `${path}/`, { body, headers: { depth: "1" } });
      return this.objectsFrom(await r.text());
    }
    // SOGo braucht einen Komponenten-Filter; ohne Angabe beide Arten holen.
    const comps = opts.comp ? [opts.comp] : (["VEVENT", "VTODO"] as const);
    const range = opts.from !== undefined || opts.to !== undefined
      ? `<c:time-range${opts.from !== undefined ? ` start="${icalUtc(opts.from)}"` : ""}${opts.to !== undefined ? ` end="${icalUtc(opts.to)}"` : ""}/>`
      : "";
    const lists = await Promise.all(comps.map(async (comp) => {
      const body = `<?xml version="1.0"?><c:calendar-query ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${comp}">${range}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
      const r = await this.req("REPORT", `${path}/`, { body, headers: { depth: "1" } });
      return this.objectsFrom(await r.text());
    }));
    const seen = new Set<string>();
    return lists.flat().filter((o) => !seen.has(o.name) && seen.add(o.name));
  }

  async getObject(path: string, name: string) {
    try {
      const r = await this.req("GET", this.objectUrl(path, name), { ok: [200] });
      return { name, etag: r.headers.get("etag") ?? "", data: await r.text() };
    } catch (e) {
      if (e instanceof GraphError && e.status === 404) return undefined;
      throw e;
    }
  }

  async putObject(path: string, name: string, data: string, etag?: string | null) {
    const headers: Record<string, string> = {
      "content-type": path.startsWith("Contacts/") ? "text/vcard; charset=utf-8" : "text/calendar; charset=utf-8",
    };
    if (etag === null) {
      headers["if-none-match"] = "*";
      // SOGo überschreibt trotz If-None-Match – darum vorher selbst prüfen
      if (await this.getObject(path, name)) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.alreadyExists");
    } else if (etag) headers["if-match"] = etag;
    const r = await fetch(this.url(this.objectUrl(path, name)), { method: "PUT", headers: { authorization: this.auth, ...headers }, body: data, redirect: "manual" }).catch((e: Error) => {
      throw Upstream("SOGo", e.message);
    });
    if (r.status === 412) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.changedMeanwhile");
    if (r.status >= 300) throw Upstream("SOGo", `PUT ${path}/${name}: HTTP ${r.status}`);
    const et = r.headers.get("etag") ?? (await this.getObject(path, name))?.etag ?? "";
    return { name, etag: et, data };
  }

  async deleteObject(path: string, name: string, etag?: string) {
    if (etag) {
      // SOGo wertet If-Match beim DELETE nicht aus – Stand selbst vergleichen
      const cur = await this.getObject(path, name);
      if (!cur) throw NotFound();
      if (normEtag(cur.etag) !== normEtag(etag)) throw new GraphError(412, "ErrorIrresolvableConflict", "dav.changedMeanwhile");
    }
    await this.req("DELETE", this.objectUrl(path, name), { headers: etag ? { "if-match": etag } : {} });
  }

  async sync(path: string, token?: string): Promise<SyncResult> {
    const body = `<?xml version="1.0"?><d:sync-collection ${NS}><d:sync-token>${token ? xmlEsc(token) : ""}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/>${this.dataProp(path)}</d:prop></d:sync-collection>`;
    const r = await this.req("REPORT", `${path}/`, { body });
    const xml = await r.text();
    const changed = this.objectsFrom(xml);
    const deleted = this.responses(xml).filter((x) => /\s404\s/.test(x.status)).map((x) => x.href.split("/").pop()!);
    return { changed, deleted, token: xmlUnesc(tag(stripNs(xml), "sync-token") ?? "").trim() };
  }

  private outbox?: string;
  /** schedule-outbox-URL des angemeldeten Kontos (SOGo: <base>/Calendar/personal/). */
  private async outboxPath(): Promise<string> {
    if (this.outbox) return this.outbox;
    const body = `<?xml version="1.0"?><d:propfind ${NS}><d:prop><c:schedule-outbox-URL/></d:prop></d:propfind>`;
    const r = await this.req("PROPFIND", "", { body, headers: { depth: "0" } });
    const href = tag(tag(stripNs(await r.text()), "schedule-outbox-URL") ?? "", "href");
    this.outbox = (href ? this.relativeToBase(xmlUnesc(href.trim())) : undefined) ?? "Calendar/personal/";
    return this.outbox;
  }

  /**
   * href aus einer Server-Antwort als Pfad relativ zur DAV-Wurzel; undefined, wenn er nicht darunter liegt (andere
   * Herkunft, anderer Pfad). Vergleich dekodiert und ohne Groß-/Kleinschreibung ("%40" gegen "@" im Postfachnamen).
   */
  private relativeToBase(href: string): string | undefined {
    try {
      const base = this.base();
      const u = new URL(href, base);
      if (u.origin !== base.origin) return undefined;
      const b = decodeURIComponent(base.pathname), p = decodeURIComponent(u.pathname);
      return p.toLowerCase().startsWith(b.toLowerCase()) ? p.slice(b.length) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Frei/Gebucht über die Schedule-Outbox (RFC 6638, POST VFREEBUSY): beliebiger Zeitraum, mehrere Postfächer
   * in einer Anfrage, unbekannte Postfächer melden "3.7 Invalid Calendar User". Fällt auf freebusy.ifb zurück,
   * wenn die Outbox nicht erreichbar ist (dann nur −7/+7 Tage um heute).
   */
  async freeBusy(all: string[], start: number, end: number) {
    const out: Record<string, FreeBusyResult> = {};
    // Adressen landen roh in iCalendar-Zeilen, Köpfen und (Rückfall) im Pfad: nur echte Adressen durchlassen
    const emails = all.filter((e) => isMailAddress(e));
    for (const e of all) if (!isMailAddress(e)) out[String(e)] = { error: "ungültige Adresse" };
    if (!emails.length) return out;
    const owner = this.owner.replace(/[\u0000-\u001f\u007f]/g, "");
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//IdiotenCloud//Graph//DE", "METHOD:REQUEST", "BEGIN:VFREEBUSY",
      `UID:${randomUUID()}`, `DTSTAMP:${icalUtc(Date.now())}`, `DTSTART:${icalUtc(start)}`, `DTEND:${icalUtc(end)}`,
      `ORGANIZER:mailto:${owner}`, ...emails.map((e) => `ATTENDEE:mailto:${e}`), "END:VFREEBUSY", "END:VCALENDAR", "",
    ].join("\r\n");
    let xml: string | undefined;
    try {
      const r = await this.req("POST", await this.outboxPath(), {
        body: ics,
        headers: { "content-type": "text/calendar; charset=utf-8", originator: `mailto:${owner}`, recipient: emails.map((e) => `mailto:${e}`).join(", ") },
        ok: [200],
      });
      xml = await r.text();
    } catch {
      xml = undefined;
    }
    if (xml !== undefined) {
      const byAddr = new Map(emails.map((e) => [e.toLowerCase(), e]));
      for (const resp of tags(stripNs(xml), "response")) {
        const rcpt = xmlUnesc(tag(resp, "recipient") ?? "").replace(/<[^>]+>/g, "").trim().replace(/^mailto:/i, "").toLowerCase();
        const e = byAddr.get(rcpt);
        if (!e) continue;
        const status = xmlUnesc(tag(resp, "request-status") ?? "").trim();
        const data = tag(resp, "calendar-data");
        if (!status.startsWith("2.") || !data) { out[e] = { error: status || "keine Antwort" }; continue; }
        try { out[e] = { busy: busyFrom(parse(xmlUnesc(data)), start, end) }; } catch (err) { out[e] = { error: (err as Error).message }; }
      }
      for (const e of emails) out[e] ??= { error: "keine Antwort" };
      return out;
    }
    const root = new URL("../", this.url(""));
    await Promise.all(
      emails.map(async (e) => {
        try {
          const r = await fetch(new URL(`${encodeURIComponent(e)}/freebusy.ifb`, root), { headers: { authorization: this.auth }, redirect: "manual" });
          if (!r.ok) { out[e] = { error: `HTTP ${r.status}` }; return; }
          out[e] = { busy: busyFrom(parse(await r.text()), start, end) };
        } catch (err) {
          out[e] = { error: (err as Error).message };
        }
      }),
    );
    return out;
  }
}

const isTodoOnly = (c?: string[]) => !!c?.length && c.every((x) => x === "VTODO");
const normEtag = (e: string) => e.replace(/^W\//, "").replace(/"/g, "");

/** FREEBUSY-Zeilen eines VFREEBUSY (auch eingebettet in VCALENDAR) im Bereich [start, end). */
export function busyFrom(cal: Comp, start: number, end: number): BusyPeriod[] {
  const busy: BusyPeriod[] = [];
  const vfb = cal.name === "VFREEBUSY" ? cal : cal.comps.find((c) => c.name === "VFREEBUSY");
  for (const p of vfb ? props(vfb, "FREEBUSY") : []) {
    const t = (p.params.FBTYPE ?? "BUSY").toUpperCase();
    const status: BusyStatus = t === "FREE" ? "free" : t === "BUSY-TENTATIVE" ? "tentative" : t === "BUSY-UNAVAILABLE" ? "oof" : "busy";
    for (const per of p.value.split(",")) {
      const [a, b] = per.split("/");
      const s = parseIcalTime(a).ms;
      const en = /^P/.test(b) ? s + durationMs(b) : parseIcalTime(b).ms;
      if (s < end && en > start) busy.push({ start: s, end: en, status });
    }
  }
  return busy.sort((x, y) => x.start - y.start);
}

export function durationMs(d: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d.trim());
  if (!m) return 0;
  const v = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return m[1] === "-" ? -v : v;
}
