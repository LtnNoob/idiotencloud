// /me/people wie Microsoft: relevante Personen des Benutzers, nachvollziehbar berechnet aus
//   - gesendeten Mails (Empfänger To/Cc der neuesten Nachrichten in "Gesendete Elemente"),
//   - Terminen der letzten 90 und nächsten 30 Tage (Teilnehmer und Organisator),
//   - persönlichen Kontakten.
// Gewicht: Mail 1, Termin 2 je Vorkommen, jeweils mit Halbwertszeit 30 Tage; Kontakt +2. Je Postfach 5 min gemerkt.
// $top (Standard 10), $skip, $search (Name/Adresse), $select. Grund je Person in @idiotencloud.sources.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Caller } from "../auth.js";
import { config } from "../config.js";
import { Forbidden } from "../errors.js";
import { isSelf } from "../lib/identity.js";
import { parseOData, pick } from "../lib/odata.js";
import { AccessDenied, MeNeedsUser } from "../lib/permissions.js";
import { mailHooks } from "../mail/context.js";
import { wellKnownName } from "../mail/convert.js";
import { featuresOf, parseHeaderBlock } from "../mail/inference.js";
import { davBackendFor } from "../dav/context.js";
import { isEventCollection } from "../dav/backend.js";
import { parse, props, type Comp } from "../dav/ical.js";

type Obj = Record<string, unknown>;
const DAY = 86_400_000;
const HALF_LIFE = 30 * DAY;
const SENT_WINDOW = Number(process.env.PEOPLE_SENT_WINDOW ?? 1000);

interface Acc { address: string; name: string; score: number; mail: number; meetings: number; contact: boolean; last: number }
const cache = new Map<string, { at: number; list: Acc[] }>();
const TTL = 5 * 60_000;

/** Für Tests. */
export function forgetPeople() { cache.clear(); }

function weight(when: number, now: number) {
  return Math.pow(0.5, Math.abs(now - when) / HALF_LIFE);
}

async function collect(req: FastifyRequest, caller: Caller, mailbox: string | undefined): Promise<{ list: Acc[]; failed: number }> {
  const now = Date.now();
  const acc = new Map<string, Acc>();
  let failed = 0;
  let owner = (mailbox ?? caller.email ?? caller.username).toLowerCase();
  const hit = (address: string | undefined, name: string | undefined, f: (a: Acc) => void) => {
    const a = (address ?? "").trim().toLowerCase();
    if (!a || !a.includes("@") || a === owner) return;
    const x = acc.get(a) ?? { address: a, name: "", score: 0, mail: 0, meetings: 0, contact: false, last: 0 };
    if (name && (!x.name || x.name === a) && name !== a) x.name = name;
    f(x);
    acc.set(a, x);
  };

  // gesendete Mails
  try {
    const mb = await mailHooks().backend(caller, mailbox);
    owner = mb.address.toLowerCase();
    try {
      const sent = (await mb.listFolders()).find((f) => wellKnownName(f) === "sentitems");
      if (sent) {
        const hits = (await mb.search(sent.path, { all: true })).sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, SENT_WINDOW);
        for (const r of await mb.headerFields(sent.path, hits.map((h) => h.uid), ["to", "cc"])) {
          const t = r.date.getTime();
          for (const p of featuresOf(parseHeaderBlock(r.headers)).rcpt) hit(p.address, p.name, (x) => { x.mail++; x.score += weight(t, now); x.last = Math.max(x.last, t); });
        }
      }
    } finally {
      await mb.close();
    }
  } catch (e) {
    failed++;
    req.log.warn({ err: (e as Error).message }, "Personen: Gesendete Elemente nicht lesbar");
  }

  // Termine (Teilnehmer, Organisator)
  try {
    const dav = await davBackendFor(caller, mailbox);
    const from = now - 90 * DAY, to = now + 30 * DAY;
    for (const c of (await dav.listCollections("calendar")).filter(isEventCollection)) {
      for (const obj of await dav.listObjects(c.path, { comp: "VEVENT", from, to })) {
        let cal: Comp;
        try { cal = parse(obj.data); } catch { continue; }
        for (const ve of cal.comps.filter((x) => x.name === "VEVENT")) {
          const st = props(ve, "DTSTART")[0]?.value ?? "";
          const m = /^(\d{4})(\d{2})(\d{2})/.exec(st);
          const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : now;
          if (t < from || t > to) continue;
          for (const p of [...props(ve, "ATTENDEE"), ...props(ve, "ORGANIZER")]) {
            const addr = p.value.replace(/^mailto:/i, "");
            hit(addr, p.params.CN?.replace(/^"|"$/g, ""), (x) => { x.meetings++; x.score += 2 * weight(t, now); x.last = Math.max(x.last, t); });
          }
        }
      }
    }
  } catch (e) {
    failed++;
    req.log.warn({ err: (e as Error).message }, "Personen: Kalender nicht lesbar");
  }

  // Kontakte
  try {
    for (const c of await mailHooks().contacts(caller, mailbox)) hit(c.address, c.name, (x) => { if (!x.contact) { x.contact = true; x.score += 2; } });
  } catch (e) {
    failed++;
    req.log.warn({ err: (e as Error).message }, "Personen: Kontakte nicht lesbar");
  }

  const list = [...acc.values()].sort((a, b) => b.score - a.score || b.last - a.last || a.address.localeCompare(b.address));
  req.log.info({ postfach: owner, personen: list.length }, "Personen: Relevanz berechnet");
  return { list, failed };
}

const domain = (a: string) => a.slice(a.lastIndexOf("@") + 1);

function person(a: Acc, owner: string): Obj {
  const sources = [...(a.mail ? [`mail:${a.mail}`] : []), ...(a.meetings ? [`meetings:${a.meetings}`] : []), ...(a.contact ? ["contact"] : [])];
  const name = a.name || a.address;
  const [given, ...rest] = name.includes("@") ? [null] : name.split(/\s+/);
  return {
    id: Buffer.from(a.address).toString("base64url"),
    displayName: name,
    givenName: given ?? null,
    surname: rest.length ? rest.join(" ") : null,
    birthday: "",
    personNotes: "",
    isFavorite: false,
    jobTitle: null,
    companyName: null,
    yomiCompany: "",
    department: null,
    officeLocation: null,
    profession: "",
    userPrincipalName: a.address,
    imAddress: null,
    scoredEmailAddresses: [{ address: a.address, relevanceScore: Math.round(a.score * 100) / 100, selectionLikelihood: "notSpecified" }],
    phones: [],
    personType: { class: "Person", subclass: a.contact ? "PersonalContact" : domain(a.address) === domain(owner) ? "OrganizationUser" : "ImplicitContact" },
    "@idiotencloud.sources": sources,
  };
}

export async function peopleRoutes(app: FastifyInstance) {
  for (const prefix of ["/v1.0/me", "/v1.0/users/:userId"]) {
    app.get(`${prefix}/people`, { schema: { summary: "List people relevant to the user (sent mail, meetings, contacts)", tags: ["Users"], security: [{ bearer: [] }] } }, async (req) => {
      const caller = await mailHooks().auth(req);
      const mailbox = (req.params as { userId?: string }).userId;
      // Vor jedem Blick in den Zwischenspeicher: delegiert nur die eigene Personenliste (auch für Freigabe-Inhaber –
      // sie ist aus Gesendetem, Terminen und Kontakten des Inhabers berechnet); Anwendungen nur mit People.Read.All
      // und nur über /users/{id}.
      if (caller.app) {
        if (mailbox === undefined) throw MeNeedsUser();
        if (!caller.app.roles.includes("People.Read.All")) throw Forbidden();
      } else if (!isSelf(caller, mailbox)) throw AccessDenied();
      // Schlüssel mit Aufrufer: niemand liest oder überschreibt den Eintrag eines anderen
      const key = `${caller.id}\u0000${(mailbox ?? caller.email ?? caller.id).trim().toLowerCase()}`;
      let c = cache.get(key);
      if (!c || Date.now() - c.at > TTL) {
        const r = await collect(req, caller, mailbox);
        c = { at: Date.now(), list: r.list };
        // alle Quellen gestört: nichts merken (sonst stünde fünf Minuten lang eine leere Liste da)
        if (r.failed < 3) cache.set(key, c);
        if (cache.size > 5000) for (const [k, e] of cache) if (Date.now() - e.at > TTL) cache.delete(k);
      }
      const q = parseOData(req.query as Obj, 1000);
      const s = q.search?.toLowerCase().trim();
      const all = s ? c.list.filter((a) => a.address.includes(s) || a.name.toLowerCase().includes(s)) : c.list;
      const top = q.top ?? 10;
      const owner = mailbox ?? caller.email ?? "";
      const items = all.slice(q.skip, q.skip + top).map((a) => person(a, owner));
      const out: Obj = { "@odata.context": `${config.publicUrl.replace(/\/$/, "")}/v1.0/$metadata#users('${mailbox ?? caller.id}')/people` };
      out.value = q.select ? items.map((i) => pick(i, q.select!)) : items;
      if (q.skip + top < all.length) {
        const u = new URL(req.url, "http://x");
        u.searchParams.set("$skip", String(q.skip + top));
        u.searchParams.set("$top", String(top));
        out["@odata.nextLink"] = config.publicUrl.replace(/\/$/, "") + u.pathname + u.search;
      }
      return out;
    });
  }
}
