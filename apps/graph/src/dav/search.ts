// Suchanbieter für POST /v1.0/search/query: entityTypes "event" (Termine aller Kalender) und "person" (persönliche Kontakte).
// SOGo wertet text-match in calendar-query/addressbook-query nicht aus (liefert alles) – darum holen wir die
// Sammlungen und filtern selbst. Abfragesprache: Teilmenge von KQL (Wörter, "Wortgruppen", Präfix*, OR, AND,
// Feld:Wert für subject/body/location/organizer/attendees bzw. name/email/company/jobtitle/phone).
import type { Caller } from "../auth.js";
import { config } from "../config.js";
import type { SearchHit, SearchProvider, SearchResult } from "../lib/search.js";
import { isEventCollection } from "./backend.js";
import { graphContact, parseCard, type GraphContact } from "./contact.js";
import { davBackendFor } from "./context.js";
import { masterEvent, parseCal, type GraphEvent } from "./event.js";
import { stripHtmlTags } from "./html.js";
import { collectionId } from "./ids.js";

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

interface Term { field?: string; text: string; prefix: boolean }
type Query = Term[][]; // ODER über UND-Gruppen

export function parseKql(q: string): Query {
  const toks = [...q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)];
  const groups: Term[][] = [[]];
  for (const m of toks) {
    const raw = m[2] ?? m[3] ?? "";
    if (!m[1] && m[2] === undefined && /^(AND|OR|NOT)$/.test(raw)) {
      if (raw === "OR" && groups[groups.length - 1].length) groups.push([]);
      continue;
    }
    const prefix = raw.endsWith("*");
    const text = norm(prefix ? raw.slice(0, -1) : raw).trim();
    if (text) groups[groups.length - 1].push({ field: m[1]?.toLowerCase(), text, prefix });
  }
  return groups.filter((g) => g.length);
}

type Fields = Record<string, { text: string; weight: number }>;
function score(fields: Fields, q: Query): { score: number; hit?: { field: string; term: string } } {
  let best = 0;
  let hit: { field: string; term: string } | undefined;
  for (const group of q) {
    let s = 0;
    let first: { field: string; term: string } | undefined;
    let ok = true;
    for (const t of group) {
      let ts = 0;
      for (const [name, f] of Object.entries(fields)) {
        if (t.field && t.field !== name) continue;
        const n = norm(f.text);
        const found = t.prefix ? new RegExp(`(^|[^\\p{L}\\p{N}])${t.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(n) : n.includes(t.text);
        if (found) { ts = Math.max(ts, f.weight); first ??= { field: name, term: t.text }; }
      }
      if (!ts) { ok = false; break; }
      s += ts;
    }
    if (ok && s > best) { best = s; hit = first; }
  }
  return { score: best, hit };
}

/** Ausschnitt mit Hervorhebung wie Graph: <c0>Treffer</c0>, Kürzung mit <ddd/>. */
export function snippet(text: string, terms: string[], max = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const n = norm(clean);
  let pos = -1;
  for (const t of terms) { const i = n.indexOf(t); if (i >= 0 && (pos < 0 || i < pos)) pos = i; }
  let start = pos < 0 ? 0 : Math.max(0, pos - 40);
  if (start > 0) { const sp = clean.lastIndexOf(" ", start); start = sp > 0 ? sp + 1 : start; }
  let part = clean.slice(start, start + max);
  const cut = start + max < clean.length;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Hervorheben (Längen bleiben bei NFD-Normalisierung gleich, solange keine zusammengesetzten Zeichen wegfallen)
  const np = norm(part);
  const marks: [number, number][] = [];
  for (const t of terms) {
    if (!t) continue;
    for (let i = np.indexOf(t); i >= 0; i = np.indexOf(t, i + t.length)) marks.push([i, i + t.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  if (np.length !== part.length) marks.length = 0;
  let out = "", at = 0;
  for (const [a, b] of marks) {
    if (a < at) continue;
    out += esc(part.slice(at, a)) + "<c0>" + esc(part.slice(a, b)) + "</c0>";
    at = b;
  }
  part = out + esc(part.slice(at));
  return (start > 0 ? "<ddd/>" : "") + part + (cut ? "<ddd/>" : "");
}

const termsOf = (q: Query) => [...new Set(q.flat().map((t) => t.text))];
const pickFields = (o: Record<string, unknown>, fields?: string[]) => {
  if (!fields?.length) return o;
  const r: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (k === "id" || k.startsWith("@odata") || fields.includes(k)) r[k] = v;
  return r;
};

function page(hits: (SearchHit & { score: number; sort: string })[], from: number, size: number): SearchResult {
  hits.sort((a, b) => b.score - a.score || b.sort.localeCompare(a.sort));
  return {
    hits: hits.slice(from, from + size).map(({ score: _s, sort: _o, ...h }, i) => ({ ...h, rank: from + i + 1 })),
    total: hits.length,
    moreResultsAvailable: from + size < hits.length,
  };
}

export const eventSearch: SearchProvider = {
  entityTypes: ["event"],
  async search(caller: Caller, query, opts) {
    const q = parseKql(query);
    if (!q.length) return { hits: [], total: 0, moreResultsAvailable: false };
    const backend = await davBackendFor(caller);
    const cals = (await backend.listCollections("calendar")).filter(isEventCollection);
    const tz = { label: "UTC", iana: "UTC" };
    const hits: (SearchHit & { score: number; sort: string })[] = [];
    await Promise.all(cals.map(async (c) => {
      for (const obj of await backend.listObjects(c.path, { comp: "VEVENT" })) {
        let e: GraphEvent | undefined;
        try { e = masterEvent({ calPath: c.path, obj, owner: backend.owner, tz, webBase: config.publicUrl }, parseCal(obj.data)); } catch { continue; }
        if (!e) continue;
        const fields: Fields = {
          subject: { text: e.subject, weight: 3 },
          location: { text: e.location.displayName, weight: 2 },
          organizer: { text: `${e.organizer.emailAddress.name} ${e.organizer.emailAddress.address}`, weight: 1.5 },
          attendees: { text: e.attendees.map((a) => `${a.emailAddress.name} ${a.emailAddress.address}`).join(" "), weight: 1.5 },
          body: { text: stripHtmlTags(e.body.content, " "), weight: 1 },
          categories: { text: e.categories.join(" "), weight: 1 },
        };
        const s = score(fields, q);
        if (!s.score) continue;
        const terms = termsOf(q);
        const resource = {
          "@odata.type": "#microsoft.graph.event",
          id: e.id, subject: e.subject, bodyPreview: e.bodyPreview, start: e.start, end: e.end, isAllDay: e.isAllDay,
          isCancelled: e.isCancelled, hasAttachments: e.hasAttachments, location: e.location, organizer: e.organizer,
          type: e.type, iCalUId: e.iCalUId, webLink: e.webLink,
        };
        hits.push({
          hitId: e.id,
          summary: snippet(s.hit?.field === "body" ? stripHtmlTags(e.body.content, " ") : `${e.subject} ${e.location.displayName} ${e.bodyPreview}`, terms),
          resource: pickFields(resource, opts.fields) as SearchHit["resource"],
          score: s.score,
          sort: e.start.dateTime,
        });
      }
    }));
    return page(hits, opts.from, opts.size);
  },
};

function personOf(c: GraphContact) {
  const phones = [
    ...c.businessPhones.map((n) => ({ type: "business", number: n })),
    ...c.homePhones.map((n) => ({ type: "home", number: n })),
    ...(c.mobilePhone ? [{ type: "mobile", number: c.mobilePhone }] : []),
  ];
  return {
    "@odata.type": "#microsoft.graph.person",
    id: c.id,
    displayName: c.displayName,
    givenName: c.givenName,
    surname: c.surname,
    birthday: c.birthday ? c.birthday.slice(0, 10) : "",
    personNotes: c.personalNotes,
    isFavorite: false,
    jobTitle: c.jobTitle,
    companyName: c.companyName,
    yomiCompany: "",
    department: c.department,
    officeLocation: c.officeLocation,
    profession: c.profession ?? "",
    userPrincipalName: "",
    imAddress: null,
    scoredEmailAddresses: c.emailAddresses.map((e) => ({ address: e.address, relevanceScore: 1, selectionLikelihood: "notSpecified" })),
    phones,
    postalAddresses: [] as unknown[],
    websites: c.businessHomePage ? [{ type: "work", address: c.businessHomePage }] : [],
    personType: { class: "Person", subclass: "PersonalContact" },
  };
}

export const personSearch: SearchProvider = {
  entityTypes: ["person"],
  async search(caller: Caller, query, opts) {
    const q = parseKql(query);
    if (!q.length) return { hits: [], total: 0, moreResultsAvailable: false };
    const backend = await davBackendFor(caller);
    const books = await backend.listCollections("addressbook");
    const hits: (SearchHit & { score: number; sort: string })[] = [];
    await Promise.all(books.map(async (bk) => {
      for (const obj of await backend.listObjects(bk.path)) {
        let c: GraphContact;
        try {
          const card = parseCard(obj.data);
          if (card.name !== "VCARD") continue;
          c = graphContact(card, { path: bk.path, obj, folderId: collectionId(bk.path) });
        } catch { continue; }
        const fields: Fields = {
          name: { text: `${c.displayName} ${c.givenName ?? ""} ${c.surname ?? ""} ${c.nickName ?? ""}`, weight: 3 },
          email: { text: c.emailAddresses.map((e) => e.address).join(" "), weight: 2.5 },
          company: { text: `${c.companyName ?? ""} ${c.department ?? ""}`, weight: 1.5 },
          jobtitle: { text: c.jobTitle ?? "", weight: 1 },
          phone: { text: [...c.businessPhones, ...c.homePhones, c.mobilePhone ?? ""].join(" "), weight: 1 },
        };
        const s = score(fields, q);
        if (!s.score) continue;
        hits.push({
          hitId: c.id,
          summary: snippet(`${c.displayName} ${c.emailAddresses[0]?.address ?? ""} ${c.companyName ?? ""}`, termsOf(q)),
          resource: pickFields(personOf(c), opts.fields) as SearchHit["resource"],
          score: s.score,
          sort: c.displayName,
        });
      }
    }));
    // Personen alphabetisch bei gleicher Relevanz
    hits.sort((a, b) => b.score - a.score || a.sort.localeCompare(b.sort));
    return { hits: hits.slice(opts.from, opts.from + opts.size).map(({ score: _s, sort: _o, ...h }, i) => ({ ...h, rank: opts.from + i + 1 })), total: hits.length, moreResultsAvailable: opts.from + opts.size < hits.length };
  },
};
