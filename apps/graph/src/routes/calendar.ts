// Kalender im Schema von Microsoft Graph (calendar, event, calendarView, Einladungen, Frei/Gebucht, Delta) über SOGo-CalDAV.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BadRequest, NotFound } from "../errors.js";
import { page, parseOData, pick } from "../lib/odata.js";
import { isEventCollection, type BusyStatus, type DavBackend, type DavCollection, type DavObject } from "../dav/backend.js";
import { body, q, route, type DavCtx } from "../dav/context.js";
import {
  applyEventInput, bumpSequence, durationOf, finishCal, graphEvent, instancesOf, isOrganizer, masterEvent, newEvent, parseCal,
  setPartstat, startOf, exdatesOf, type EventCtx, type EventInput, type GraphEvent, type ParsedCal,
} from "../dav/event.js";
import { newComp, prop, props, setProp, setText, val, type Comp } from "../dav/ical.js";
import { collectionId, decodeToken, DeltaTokenInvalid, encodeToken, objectId, parseCollectionId, parseObjectId } from "../dav/ids.js";
import { applyQuery } from "../dav/query.js";
import { eventSearch } from "../dav/search.js";
import { registerSearchProvider } from "../lib/search.js";
import { parseIcalTime, ridKey, timeProp } from "../dav/recurrence.js";
import { durationMs } from "../dav/caldav.js";
import { graphToUtc, icalUtc, parseInstant, toGraphDt, toIana, utcToWall, wallToUtc } from "../dav/tz.js";

const TAG = "Calendar";

// --- Farben (Graph calendarColor <-> Hex)
const COLORS: [string, string][] = [
  ["lightBlue", "#a4c2f4"], ["lightGreen", "#b6d7a8"], ["lightOrange", "#f9cb9c"], ["lightGray", "#cccccc"], ["lightYellow", "#ffe599"],
  ["lightTeal", "#a2c4c9"], ["lightPink", "#ead1dc"], ["lightBrown", "#d5a6bd"], ["lightRed", "#ea9999"],
];
const colorName = (hex?: string) => COLORS.find(([, h]) => h === hex?.toLowerCase())?.[0] ?? "auto";
const colorHex = (name?: string) => COLORS.find(([n]) => n === name)?.[1];

async function eventCalendars(b: DavBackend) {
  return (await b.listCollections("calendar")).filter(isEventCollection);
}
function defaultOf(cals: DavCollection[]) {
  return cals.find((c) => /\/personal$/.test(c.path)) ?? cals[0];
}
function graphCalendar(c: DavCollection, ctx: DavCtx, isDefault: boolean) {
  return {
    "@odata.etag": `W/"${c.ctag ?? ""}"`,
    id: collectionId(c.path),
    name: c.displayName,
    color: colorName(c.color),
    hexColor: c.color ?? "",
    isDefaultCalendar: isDefault,
    changeKey: c.ctag ?? "",
    canShare: true,
    canViewPrivateItems: true,
    canEdit: true,
    isRemovable: !isDefault,
    isTallyingResponses: true,
    allowedOnlineMeetingProviders: [] as string[],
    defaultOnlineMeetingProvider: "none",
    owner: { name: ctx.backend.ownerName ?? ctx.backend.owner, address: ctx.backend.owner },
  };
}

async function calendarPath(req: FastifyRequest, ctx: DavCtx): Promise<string> {
  const id = (req.params as Record<string, string | undefined>).calId;
  const cals = await eventCalendars(ctx.backend);
  if (id) {
    const p = parseCollectionId(id);
    if (!cals.some((c) => c.path === p)) throw NotFound("cal.calendarNotFound");
    return p;
  }
  const d = defaultOf(cals);
  if (!d) throw NotFound("cal.noCalendar");
  return d.path;
}

const evCtx = (ctx: DavCtx, calPath: string, obj: DavObject): EventCtx => ({ calPath, obj, owner: ctx.backend.owner, tz: ctx.tz, webBase: ctx.base });

function parsedEvents(objs: DavObject[]) {
  const out: { obj: DavObject; pc: ParsedCal }[] = [];
  for (const obj of objs) {
    try {
      const pc = parseCal(obj.data);
      if (pc.master || pc.overrides.size) out.push({ obj, pc });
    } catch { /* fremde/kaputte Objekte überspringen */ }
  }
  return out;
}

const byStart = (a: GraphEvent, b: GraphEvent) => a.start.dateTime.localeCompare(b.start.dateTime);

async function loadObject(ctx: DavCtx, id: string) {
  const ref = parseObjectId(id);
  // Der Pfad in der ID kommt vom Aufrufer: nur Kalender dieses Postfachs (nie ein fremder Pfad oder eine URL)
  if (!(await eventCalendars(ctx.backend)).some((c) => c.path === ref.path)) throw NotFound("cal.eventNotFound");
  const obj = await ctx.backend.getObject(ref.path, ref.name);
  if (!obj) throw NotFound("cal.eventNotFound");
  const pc = parseCal(obj.data);
  if (!pc.master && !pc.overrides.size) throw NotFound("cal.eventNotFound");
  return { ref, obj, pc };
}

/** Das VEVENT zu einer (Instanz-)ID; bei Instanzen ohne Ausnahme optional neu als Ausnahme angelegt. */
function targetVevent(pc: ParsedCal, rid: string | undefined, create: boolean): Comp {
  if (!rid) {
    if (!pc.master) throw NotFound();
    return pc.master;
  }
  const ov = pc.overrides.get(rid);
  if (ov) return ov;
  if (!pc.master || !val(pc.master, "RRULE")) throw NotFound();
  const ms = parseIcalTime(rid).ms;
  if (exdatesOf(pc.master).includes(ms)) throw NotFound("cal.occurrenceDeleted");
  if (!create) throw NotFound();
  const m = pc.master;
  const s = startOf(m);
  const dur = durationOf(m);
  const skip = new Set(["RRULE", "RDATE", "EXDATE", "DTSTART", "DTEND", "DURATION", "RECURRENCE-ID"]);
  const ve = newComp("VEVENT", m.props.filter((p) => !skip.has(p.name)).map((p) => ({ ...p, params: { ...p.params } })), m.comps.map((c) => ({ ...c, props: [...c.props] })));
  ve.props.push(timeProp("RECURRENCE-ID", { ...s, ms }), timeProp("DTSTART", { ...s, ms }), timeProp("DTEND", { ...s, ms: ms + dur }));
  pc.cal.comps.push(ve);
  pc.overrides.set(rid, ve);
  return ve;
}

function renderById(ctx: DavCtx, ref: { path: string; rid?: string }, obj: DavObject, pc: ParsedCal): GraphEvent {
  const ec = evCtx(ctx, ref.path, obj);
  if (!ref.rid) {
    const m = masterEvent(ec, pc);
    if (!m) throw NotFound();
    return m;
  }
  const ms = parseIcalTime(ref.rid).ms;
  const ov = pc.overrides.get(ref.rid);
  if (ov) return graphEvent(ec, ov, { type: pc.master ? "exception" : "singleInstance", rid: ms });
  if (!pc.master || !val(pc.master, "RRULE") || exdatesOf(pc.master).includes(ms)) throw NotFound();
  return graphEvent(ec, pc.master, { type: "occurrence", rid: ms, start: ms });
}

async function save(ctx: DavCtx, path: string, obj: DavObject, pc: ParsedCal) {
  return ctx.backend.putObject(path, obj.name, finishCal(pc.cal), obj.etag || undefined);
}

// Obergrenzen: eine einzelne Anfrage darf den Prozess nicht minutenlang rechnen lassen (alles hier läuft synchron).
const DAY_MS = 86400000;
/** calendarView, instances: höchstens 5 Jahre */
const MAX_VIEW_DAYS = 1830;
/** getSchedule (wie Microsoft) und findMeetingTimes: höchstens 62 Tage */
const MAX_SCHEDULE_DAYS = 62;
const MAX_SCHEDULES = 100;
const MAX_ATTENDEES = 100;
const MAX_TIME_SLOTS = 20;
const MAX_CANDIDATES = 100;

function checkSpan(from: number, to: number, days: number) {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw BadRequest("request.invalidValue", { name: "dateTime" });
  if (to - from > days * DAY_MS) throw BadRequest("cal.rangeTooLarge", { days });
}

function rangeOf(req: FastifyRequest) {
  const from = parseInstant(q(req).startDateTime, "startDateTime");
  const to = parseInstant(q(req).endDateTime, "endDateTime");
  if (to <= from) throw BadRequest("cal.endDateTimeAfterStart");
  checkSpan(from, to, MAX_VIEW_DAYS);
  return { from, to };
}

function listUrl(req: FastifyRequest) {
  return req.url.split("?")[0];
}

// --- Frei/Gebucht
const AV: Record<BusyStatus, string> = { free: "0", tentative: "1", busy: "2", oof: "3", workingElsewhere: "4" };
const RANK: Record<BusyStatus, number> = { free: 0, workingElsewhere: 1, tentative: 2, busy: 3, oof: 4 };

export function availabilityView(busy: { start: number; end: number; status: BusyStatus }[], from: number, to: number, intervalMin: number) {
  let s = "";
  const step = intervalMin * 60000;
  for (let t = from; t < to; t += step) {
    let best: BusyStatus = "free";
    for (const b of busy) if (b.start < t + step && b.end > t && RANK[b.status] > RANK[best]) best = b.status;
    s += AV[best];
  }
  return s;
}

const WORK_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];

/** Freie Zeitfenster der Dauer dur in [from, to), innerhalb der Arbeitszeit (08–18, Mo–Fr) in tz. */
export function findSlots(busy: { start: number; end: number }[], from: number, to: number, dur: number, tz: string, max: number, workHours = true) {
  const out: { start: number; end: number }[] = [];
  const step = 30 * 60000;
  let t = Math.ceil(from / step) * step;
  while (t + dur <= to && out.length < max) {
    const w = utcToWall(t, tz);
    const wd = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
    let ok = true;
    if (workHours) {
      const dayStart = wallToUtc({ ...w, h: 8, mi: 0, s: 0 }, tz);
      const dayEnd = wallToUtc({ ...w, h: 18, mi: 0, s: 0 }, tz);
      ok = wd >= 1 && wd <= 5 && t >= dayStart && t + dur <= dayEnd;
    }
    if (ok && !busy.some((b) => b.start < t + dur && b.end > t)) {
      out.push({ start: t, end: t + dur });
      t += dur;
      t = Math.ceil(t / step) * step;
      continue;
    }
    t += step;
  }
  return out;
}

export async function calendarRoutes(app: FastifyInstance) {
  // Terminsuche hängt sich in die gemeinsame Suche (POST /v1.0/search/query) ein
  registerSearchProvider(eventSearch);
  // --- Kalender
  route(app, "GET", "/calendars", TAG, async (req, _r, ctx) => {
    const cals = await eventCalendars(ctx.backend);
    const d = defaultOf(cals);
    const query = parseOData(q(req));
    const all = cals.map((c) => graphCalendar(c, ctx, c === d));
    const { items, nextSkip } = applyQuery(all, query, 100);
    return page({ baseUrl: ctx.base, path: listUrl(req), items, query, nextSkip, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.calendar)` });
  });
  const getCal = async (req: FastifyRequest, ctx: DavCtx) => {
    const path = await calendarPath(req, ctx);
    const cals = await eventCalendars(ctx.backend);
    const c = cals.find((x) => x.path === path)!;
    return graphCalendar(c, ctx, c === defaultOf(cals));
  };
  route(app, "GET", "/calendar", TAG, async (req, _r, ctx) => getCal(req, ctx));
  route(app, "GET", "/calendars/:calId", TAG, async (req, _r, ctx) => getCal(req, ctx));
  route(app, "POST", "/calendars", TAG, async (req, reply, ctx) => {
    const b = body<{ name?: string; color?: string; hexColor?: string }>(req);
    if (!b.name) throw BadRequest("request.required", { name: "name" });
    const c = await ctx.backend.createCollection("calendar", b.name, { color: b.hexColor || colorHex(b.color), components: ["VEVENT"] });
    reply.status(201);
    return graphCalendar(c, ctx, false);
  });
  const patchCal = async (req: FastifyRequest, ctx: DavCtx) => {
    const path = await calendarPath(req, ctx);
    const b = body<{ name?: string; color?: string; hexColor?: string }>(req);
    const color = b.hexColor || (b.color ? colorHex(b.color) ?? "" : undefined);
    const c = await ctx.backend.updateCollection(path, { displayName: b.name, color });
    const cals = await eventCalendars(ctx.backend);
    return graphCalendar(c, ctx, defaultOf(cals)?.path === c.path);
  };
  route(app, "PATCH", "/calendar", TAG, async (req, _r, ctx) => patchCal(req, ctx));
  route(app, "PATCH", "/calendars/:calId", TAG, async (req, _r, ctx) => patchCal(req, ctx));
  route(app, "DELETE", "/calendars/:calId", TAG, async (req, reply, ctx) => {
    const path = await calendarPath(req, ctx);
    if (defaultOf(await eventCalendars(ctx.backend))?.path === path) throw BadRequest("cal.defaultCalendarDelete");
    await ctx.backend.deleteCollection(path);
    return reply.status(204).send();
  });

  // --- Termine
  const listEvents = async (req: FastifyRequest, ctx: DavCtx) => {
    const path = await calendarPath(req, ctx);
    const query = parseOData(q(req));
    const all = parsedEvents(await ctx.backend.listObjects(path, { comp: "VEVENT" }))
      .map(({ obj, pc }) => masterEvent(evCtx(ctx, path, obj), pc))
      .filter((e): e is GraphEvent => !!e);
    const { items, nextSkip, total } = applyQuery(all, query, 10);
    return page({ baseUrl: ctx.base, path: listUrl(req), items, query, nextSkip, total, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.event)` });
  };
  for (const scope of ["", "/calendar", "/calendars/:calId"]) {
    route(app, "GET", `${scope}/events`, TAG, async (req, _r, ctx) => listEvents(req, ctx));
    route(app, "POST", `${scope}/events`, TAG, async (req, reply, ctx) => {
      const path = await calendarPath(req, ctx);
      const { cal, uid } = newEvent(body<EventInput>(req), ctx.backend.owner, ctx.backend.ownerName);
      const obj = await ctx.backend.putObject(path, `${uid}.ics`, finishCal(cal), null);
      reply.status(201);
      return masterEvent(evCtx(ctx, path, obj), parseCal(obj.data));
    });
    route(app, "GET", `${scope}/calendarView`, TAG, async (req, _r, ctx) => {
      const path = await calendarPath(req, ctx);
      const { from, to } = rangeOf(req);
      const query = parseOData(q(req));
      const all = parsedEvents(await ctx.backend.listObjects(path, { comp: "VEVENT", from, to })).flatMap(({ obj, pc }) => instancesOf(evCtx(ctx, path, obj), pc, from, to));
      const { items, nextSkip } = applyQuery(all, query, 10, byStart);
      const res = page({ baseUrl: ctx.base, path: listUrl(req), items, query, nextSkip, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.event)` });
      if (res["@odata.nextLink"]) {
        const u = new URL(String(res["@odata.nextLink"]));
        u.searchParams.set("startDateTime", q(req).startDateTime!);
        u.searchParams.set("endDateTime", q(req).endDateTime!);
        res["@odata.nextLink"] = u.toString();
      }
      return res;
    });
  }

  route(app, "GET", "/events/:id", TAG, async (req, _r, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const e = renderById(ctx, ref, obj, pc);
    const sel = parseOData(q(req)).select;
    return sel ? pick(e as unknown as Record<string, unknown>, sel) : e;
  });

  route(app, "PATCH", "/events/:id", TAG, async (req, _r, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const ve = targetVevent(pc, ref.rid, true);
    const b = body<EventInput>(req);
    if (ref.rid && "recurrence" in b) throw BadRequest("cal.occurrenceNoRecurrence");
    applyEventInput(ve, b, ctx.backend.owner, ctx.backend.ownerName);
    if (isOrganizer(ve, ctx.backend.owner)) bumpSequence(ve);
    const saved = await save(ctx, ref.path, obj, pc);
    return renderById(ctx, ref, saved, parseCal(saved.data));
  });

  route(app, "DELETE", "/events/:id", TAG, async (req, reply, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    if (!ref.rid) {
      await ctx.backend.deleteObject(ref.path, obj.name, obj.etag || undefined);
      return reply.status(204).send();
    }
    if (!pc.master) {
      await ctx.backend.deleteObject(ref.path, obj.name, obj.etag || undefined);
      return reply.status(204).send();
    }
    const ms = parseIcalTime(ref.rid).ms;
    const s = startOf(pc.master);
    pc.master.props.push(timeProp("EXDATE", { ...s, ms }));
    const ov = pc.overrides.get(ref.rid);
    if (ov) pc.cal.comps = pc.cal.comps.filter((c) => c !== ov);
    bumpSequence(pc.master);
    await save(ctx, ref.path, obj, pc);
    return reply.status(204).send();
  });

  route(app, "GET", "/events/:id/instances", TAG, async (req, _r, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    if (ref.rid) throw BadRequest("cal.instancesOnlySeries");
    const { from, to } = rangeOf(req);
    const query = parseOData(q(req));
    const all = instancesOf(evCtx(ctx, ref.path, obj), pc, from, to).filter((e) => e.type === "occurrence" || e.type === "exception");
    const { items, nextSkip } = applyQuery(all, query, 10, byStart);
    return page({ baseUrl: ctx.base, path: listUrl(req), items, query, nextSkip, context: `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.event)` });
  });

  // --- Einladungen beantworten
  const respond = (partstat: string) => async (req: FastifyRequest, reply: import("fastify").FastifyReply, ctx: DavCtx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const ve = targetVevent(pc, ref.rid, true);
    if (isOrganizer(ve, ctx.backend.owner) && val(ve, "ORGANIZER")) throw BadRequest("cal.organizerCannotRespond");
    const b = body<{ comment?: string; sendResponse?: boolean }>(req);
    setPartstat(ve, ctx.backend.owner, partstat, b.comment);
    if (b.sendResponse === false) setProp(ve, "X-IDIOTENCLOUD-NO-REPLY", "TRUE");
    await save(ctx, ref.path, obj, pc);
    return reply.status(202).send();
  };
  route(app, "POST", "/events/:id/accept", TAG, respond("ACCEPTED"));
  route(app, "POST", "/events/:id/decline", TAG, respond("DECLINED"));
  route(app, "POST", "/events/:id/tentativelyAccept", TAG, respond("TENTATIVE"));
  route(app, "POST", "/events/:id/cancel", TAG, async (req, reply, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const ve = targetVevent(pc, ref.rid, true);
    if (!isOrganizer(ve, ctx.backend.owner)) throw BadRequest("cal.onlyOrganizerCancel");
    setProp(ve, "STATUS", "CANCELLED");
    const c = body<{ comment?: string }>(req).comment;
    if (c) setText(ve, "COMMENT", c);
    bumpSequence(ve);
    await save(ctx, ref.path, obj, pc);
    return reply.status(202).send();
  });

  // --- Erinnerungen
  route(app, "POST", "/events/:id/dismissReminder", TAG, async (req, reply, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const ve = targetVevent(pc, ref.rid, true);
    ve.comps = ve.comps.filter((c) => !(c.name === "VALARM" && prop(c, "RELATED-TO")));
    for (const a of ve.comps.filter((c) => c.name === "VALARM")) setProp(a, "ACKNOWLEDGED", icalUtc(Date.now()));
    await save(ctx, ref.path, obj, pc);
    return reply.status(200).send();
  });
  route(app, "POST", "/events/:id/snoozeReminder", TAG, async (req, reply, ctx) => {
    const { ref, obj, pc } = await loadObject(ctx, (req.params as { id: string }).id);
    const ve = targetVevent(pc, ref.rid, true);
    const nt = body<{ newReminderTime?: { dateTime?: string; timeZone?: string } }>(req).newReminderTime;
    const when = graphToUtc(nt);
    const main = ve.comps.find((c) => c.name === "VALARM" && !prop(c, "RELATED-TO"));
    if (!main) throw BadRequest("cal.noReminder");
    let auid = val(main, "UID");
    if (!auid) { auid = `${val(ve, "UID") ?? "alarm"}-alarm`; setProp(main, "UID", auid); }
    setProp(main, "ACKNOWLEDGED", icalUtc(Date.now()));
    ve.comps = ve.comps.filter((c) => !(c.name === "VALARM" && prop(c, "RELATED-TO")));
    ve.comps.push(newComp("VALARM", [
      { name: "ACTION", params: {}, value: "DISPLAY" },
      { name: "DESCRIPTION", params: {}, value: "Erinnerung" },
      { name: "TRIGGER", params: { VALUE: "DATE-TIME" }, value: icalUtc(when) },
      { name: "RELATED-TO", params: { RELTYPE: "SNOOZE" }, value: auid },
    ]));
    await save(ctx, ref.path, obj, pc);
    return reply.status(200).send();
  });

  // --- Delta (RFC 6578 sync-collection)
  type Tok = { p: string; s: string; f?: number; t?: number };
  const delta = (view: boolean) => async (req: FastifyRequest, _r: unknown, ctx: DavCtx) => {
    const qs = q(req);
    const tokStr = qs.$deltatoken ?? qs.$skiptoken;
    let tok: Tok;
    if (tokStr) {
      // signiert (dav/ids.ts) und trotzdem geprüft: nur Kalender dieses Postfachs
      const given = decodeToken<Tok>(tokStr);
      if (!(await eventCalendars(ctx.backend)).some((c) => c.path === given.p)) throw DeltaTokenInvalid();
      if (view && !(Number.isFinite(given.f) && Number.isFinite(given.t))) throw DeltaTokenInvalid();
      tok = given;
    } else {
      const path = await calendarPath(req, ctx);
      tok = { p: path, s: "" };
      if (view) { const r = rangeOf(req); tok.f = r.from; tok.t = r.to; }
    }
    const res = await ctx.backend.sync(tok.p, tok.s || undefined);
    const value: unknown[] = [];
    for (const { obj, pc } of parsedEvents(res.changed)) {
      const ec = evCtx(ctx, tok.p, obj);
      if (view) value.push(...instancesOf(ec, pc, tok.f!, tok.t!));
      else { const m = masterEvent(ec, pc); if (m) value.push(m); }
    }
    for (const name of res.deleted) value.push({ "@odata.type": "#microsoft.graph.event", id: objectId(tok.p, name), "@removed": { reason: "deleted" } });
    const link = new URL(listUrl(req), ctx.base);
    link.searchParams.set("$deltatoken", encodeToken({ ...tok, s: res.token }));
    return { "@odata.context": `${ctx.base}/v1.0/$metadata#Collection(event)`, value, "@odata.deltaLink": link.toString() };
  };
  for (const scope of ["", "/calendar", "/calendars/:calId"]) {
    route(app, "GET", `${scope}/calendarView/delta`, TAG, delta(true));
    route(app, "GET", `${scope}/events/delta`, TAG, delta(false));
  }

  // --- Frei/Gebucht
  route(app, "POST", "/calendar/getSchedule", TAG, async (req, _r, ctx) => {
    const b = body<{ schedules?: string[]; startTime?: { dateTime?: string; timeZone?: string }; endTime?: { dateTime?: string; timeZone?: string }; availabilityViewInterval?: number }>(req);
    if (!Array.isArray(b.schedules) || !b.schedules.length) throw BadRequest("request.required", { name: "schedules" });
    if (b.schedules.length > MAX_SCHEDULES) throw BadRequest("request.tooManyItems", { name: "schedules", max: MAX_SCHEDULES });
    if (b.schedules.some((s) => typeof s !== "string")) throw BadRequest("request.invalidValue", { name: "schedules" });
    const from = graphToUtc(b.startTime), to = graphToUtc(b.endTime);
    if (to <= from) throw BadRequest("cal.endTimeAfterStart");
    checkSpan(from, to, MAX_SCHEDULE_DAYS);
    const interval = b.availabilityViewInterval ?? 30;
    if (typeof interval !== "number" || !(interval >= 5 && interval <= 1440)) throw BadRequest("cal.availabilityInterval", { min: 5, max: 1440 });
    const tz = ctx.tz.label !== "UTC" || !b.startTime?.timeZone ? ctx.tz : { label: b.startTime.timeZone, iana: toIana(b.startTime.timeZone) };
    const fb = await ctx.backend.freeBusy(b.schedules, from, to);
    return {
      "@odata.context": `${ctx.base}/v1.0/$metadata#Collection(microsoft.graph.scheduleInformation)`,
      value: b.schedules.map((id) => {
        const r = fb[id];
        if (!r || "error" in r) return { scheduleId: id, availabilityView: "", scheduleItems: [], error: { message: r && "error" in r ? r.error : "unbekannt", responseCode: "error" } };
        return {
          scheduleId: id,
          availabilityView: availabilityView(r.busy, from, to, interval),
          scheduleItems: r.busy.filter((x) => x.status !== "free").map((x) => ({ isPrivate: false, status: x.status, subject: "", location: "", start: toGraphDt(x.start, tz), end: toGraphDt(x.end, tz) })),
          workingHours: {
            daysOfWeek: WORK_DAYS, startTime: "08:00:00.0000000", endTime: "18:00:00.0000000",
            timeZone: { name: tz.label },
          },
        };
      }),
    };
  });

  route(app, "POST", "/findMeetingTimes", TAG, async (req, _r, ctx) => {
    type Att = { emailAddress?: { address?: string; name?: string }; type?: string };
    const b = body<{
      attendees?: Att[];
      timeConstraint?: { activityDomain?: string; timeSlots?: { start?: { dateTime?: string; timeZone?: string }; end?: { dateTime?: string; timeZone?: string } }[] };
      meetingDuration?: string; maxCandidates?: number; isOrganizerOptional?: boolean;
    }>(req);
    const dur = b.meetingDuration ? durationMs(b.meetingDuration) : 30 * 60000;
    if (dur <= 0) throw BadRequest("request.invalidValue", { name: "meetingDuration" });
    const max = b.maxCandidates ?? 5;
    if (typeof max !== "number" || !(max >= 0 && max <= MAX_CANDIDATES)) throw BadRequest("request.invalidValue", { name: "maxCandidates" });
    const slotList = b.timeConstraint?.timeSlots;
    if (slotList !== undefined && slotList !== null && !Array.isArray(slotList)) throw BadRequest("request.invalidValue", { name: "timeConstraint.timeSlots" });
    if (slotList && slotList.length > MAX_TIME_SLOTS) throw BadRequest("request.tooManyItems", { name: "timeConstraint.timeSlots", max: MAX_TIME_SLOTS });
    if (b.attendees !== undefined && b.attendees !== null && !Array.isArray(b.attendees)) throw BadRequest("request.invalidValue", { name: "attendees" });
    if (b.attendees && b.attendees.length > MAX_ATTENDEES) throw BadRequest("request.tooManyItems", { name: "attendees", max: MAX_ATTENDEES });
    const slotsIn = slotList?.length
      ? slotList.map((s) => ({ start: graphToUtc(s?.start), end: graphToUtc(s?.end) }))
      : [{ start: Date.now(), end: Date.now() + 7 * 86400000 }];
    // Gesamtzeitraum begrenzt: die Suche geht in 30-Minuten-Schritten mit Zeitzonen-Rechnung je Schritt
    checkSpan(Math.min(...slotsIn.map((s) => s.start)), Math.max(...slotsIn.map((s) => s.end)), MAX_SCHEDULE_DAYS);
    const slotTz = slotList?.[0]?.start?.timeZone;
    const tzName = ctx.tz.label !== "UTC" ? ctx.tz : slotTz ? { label: slotTz, iana: toIana(slotTz) } : { label: "W. Europe Standard Time", iana: "Europe/Berlin" };
    const attendees = (b.attendees ?? []).filter((a) => a?.emailAddress?.address);
    const required = attendees.filter((a) => a.type !== "optional").map((a) => a.emailAddress!.address!);
    const emails = [...new Set([...(b.isOrganizerOptional ? [] : [ctx.backend.owner]), ...required])];
    const from = Math.min(...slotsIn.map((s) => s.start)), to = Math.max(...slotsIn.map((s) => s.end));
    const fb = await ctx.backend.freeBusy(emails, from, to);
    const unknown = new Set(emails.filter((e) => !fb[e] || "error" in fb[e]));
    const busy = emails.flatMap((e) => { const r = fb[e]; return r && !("error" in r) ? r.busy.filter((x) => x.status !== "free" && x.status !== "workingElsewhere") : []; });
    const work = (b.timeConstraint?.activityDomain ?? "work") !== "unrestricted";
    const found: { start: number; end: number }[] = [];
    for (const s of slotsIn) found.push(...findSlots(busy, s.start, s.end, dur, tzName.iana, max - found.length, work));
    return {
      "@odata.context": `${ctx.base}/v1.0/$metadata#microsoft.graph.meetingTimeSuggestionsResult`,
      emptySuggestionsReason: found.length ? "" : "AttendeesUnavailable",
      meetingTimeSuggestions: found.slice(0, max).map((f) => ({
        confidence: unknown.size ? 50 : 100,
        organizerAvailability: "free",
        suggestionReason: "Suggested because it is one of the nearest times when all attendees are available.",
        meetingTimeSlot: { start: toGraphDt(f.start, tzName), end: toGraphDt(f.end, tzName) },
        attendeeAvailability: attendees.map((a) => ({
          attendee: { type: a.type ?? "required", emailAddress: { address: a.emailAddress!.address } },
          availability: unknown.has(a.emailAddress!.address!) ? "unknown" : "free",
        })),
        locations: [] as unknown[],
      })),
    };
  });
  void props;
}
