// VEVENT <-> Graph event (Felder, Serien, Teilnehmer, Erinnerungen).
import { randomUUID } from "node:crypto";
import { BadRequest } from "../errors.js";
import type { DavObject } from "./backend.js";
import { isMailAddress, newComp, parse, prop, props, removeProps, serialize, setProp, setText, splitEscaped, textVal, val, escapeText, type Comp, type Prop } from "./ical.js";
import { MAX_HTML, stripHtmlTags } from "./html.js";
import { objectId } from "./ids.js";
import { expand, patternedToRRule, readTime, resolveCalendarTimezones, ridKey, rruleToPatterned, timeProp, parseIcalTime, type ITime } from "./recurrence.js";
import { durationMs } from "./caldav.js";
import { graphToUtc, icalUtc, parseWall, toGraphDt, toIana, toWindows, vtimezone } from "./tz.js";

export type OutTz = { label: string; iana: string };
export interface EventCtx { calPath: string; obj: DavObject; owner: string; tz: OutTz; webBase: string }

export interface ParsedCal { cal: Comp; master?: Comp; overrides: Map<string, Comp> }

export function parseCal(data: string, compName = "VEVENT"): ParsedCal {
  const cal = parse(data);
  resolveCalendarTimezones(cal);
  const evs = cal.comps.filter((c) => c.name === compName);
  const overrides = new Map<string, Comp>();
  let master: Comp | undefined;
  for (const e of evs) {
    const rid = readTime(prop(e, "RECURRENCE-ID"));
    if (rid) overrides.set(ridKey(rid.ms), e);
    else master ??= e;
  }
  return { cal, master, overrides };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isoOf = (c: Comp, ...names: string[]) => {
  for (const n of names) {
    const p = prop(c, n);
    if (p) try { return iso(parseIcalTime(p.value, p.params).ms); } catch { /* weiter */ }
  }
  return null;
};
const NULL_TIME = "0001-01-01T00:00:00Z";

export function startOf(ve: Comp): ITime {
  const s = readTime(prop(ve, "DTSTART"));
  if (!s) throw BadRequest("cal.noDtstart");
  return s;
}
export function durationOf(ve: Comp): number {
  const s = startOf(ve);
  const e = readTime(prop(ve, "DTEND"));
  if (e) return e.ms - s.ms;
  const d = val(ve, "DURATION");
  if (d) return durationMs(d);
  return s.allDay ? 86400000 : 0;
}

const mailto = (v: string) => v.replace(/^mailto:/i, "");
const PARTSTAT_TO_G: Record<string, string> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentativelyAccepted", "NEEDS-ACTION": "notResponded", DELEGATED: "none" };
const G_TO_PARTSTAT: Record<string, string> = { accepted: "ACCEPTED", declined: "DECLINED", tentativelyAccepted: "TENTATIVE", notResponded: "NEEDS-ACTION", none: "NEEDS-ACTION", organizer: "ACCEPTED" };

function attendeeOut(p: Prop) {
  const role = (p.params.ROLE ?? "REQ-PARTICIPANT").toUpperCase();
  const cutype = (p.params.CUTYPE ?? "").toUpperCase();
  const type = cutype === "RESOURCE" || cutype === "ROOM" ? "resource" : role === "OPT-PARTICIPANT" || role === "NON-PARTICIPANT" ? "optional" : "required";
  return {
    type,
    status: { response: PARTSTAT_TO_G[(p.params.PARTSTAT ?? "NEEDS-ACTION").toUpperCase()] ?? "none", time: NULL_TIME },
    emailAddress: { name: p.params.CN ?? mailto(p.value), address: mailto(p.value) },
  };
}

export function mainAlarm(ve: Comp): Comp | undefined {
  return ve.comps.find((c) => c.name === "VALARM" && !prop(c, "RELATED-TO"));
}
function reminderMinutes(ve: Comp): number | undefined {
  const a = mainAlarm(ve);
  const t = a && prop(a, "TRIGGER");
  if (!t || t.params.VALUE === "DATE-TIME") return undefined;
  return Math.max(0, Math.round(-durationMs(t.value) / 60000));
}

const BUSY_IN: Record<string, string> = { FREE: "free", TENTATIVE: "tentative", BUSY: "busy", OOF: "oof", WORKINGELSEWHERE: "workingElsewhere" };
function showAs(ve: Comp): string {
  const x = val(ve, "X-MICROSOFT-CDO-BUSYSTATUS");
  if (x && BUSY_IN[x.toUpperCase()]) return BUSY_IN[x.toUpperCase()];
  if ((val(ve, "TRANSP") ?? "").toUpperCase() === "TRANSPARENT") return "free";
  if ((val(ve, "STATUS") ?? "").toUpperCase() === "TENTATIVE") return "tentative";
  return "busy";
}

export function isOrganizer(ve: Comp, owner: string) {
  const o = val(ve, "ORGANIZER");
  return !o || mailto(o).toLowerCase() === owner.toLowerCase();
}

export function categoriesOf(c: Comp): string[] {
  return props(c, "CATEGORIES").flatMap((p) => splitEscaped(p.value, ",")).map((s) => s.trim()).filter(Boolean);
}

export interface Occurrence { type: "singleInstance" | "seriesMaster" | "occurrence" | "exception"; rid?: number; start?: number }

/** Ein VEVENT (oder Vorkommen einer Serie) als Graph event. */
export function graphEvent(ctx: EventCtx, ve: Comp, occ: Occurrence = { type: "singleInstance" }) {
  const s = startOf(ve);
  const dur = durationOf(ve);
  const startMs = occ.type === "occurrence" ? occ.start! : s.ms;
  const id = occ.rid !== undefined ? objectId(ctx.calPath, ctx.obj.name, ridKey(occ.rid)) : objectId(ctx.calPath, ctx.obj.name);
  const html = prop(ve, "X-ALT-DESC");
  const desc = textVal(ve, "DESCRIPTION") ?? "";
  const loc = textVal(ve, "LOCATION") ?? "";
  const prio = Number(val(ve, "PRIORITY") ?? 0);
  const cls = (val(ve, "CLASS") ?? "PUBLIC").toUpperCase();
  const org = prop(ve, "ORGANIZER");
  const amOrg = isOrganizer(ve, ctx.owner);
  const me = props(ve, "ATTENDEE").find((a) => mailto(a.value).toLowerCase() === ctx.owner.toLowerCase());
  const minutes = reminderMinutes(ve);
  const dt = (ms: number) => (s.allDay ? { dateTime: toGraphDt(ms, { label: ctx.tz.label, iana: "UTC" }).dateTime, timeZone: ctx.tz.label } : toGraphDt(ms, ctx.tz));
  const tzWin = s.allDay ? ctx.tz.label : toWindows(s.tz);
  const rrule = val(ve, "RRULE");
  return {
    "@odata.etag": `W/${JSON.stringify(ctx.obj.etag.replace(/^W\//, "").replace(/"/g, ""))}`,
    id,
    createdDateTime: isoOf(ve, "CREATED", "DTSTAMP"),
    lastModifiedDateTime: isoOf(ve, "LAST-MODIFIED", "DTSTAMP"),
    changeKey: ctx.obj.etag.replace(/^W\//, "").replace(/"/g, ""),
    categories: categoriesOf(ve),
    transactionId: null,
    originalStartTimeZone: tzWin,
    originalEndTimeZone: tzWin,
    iCalUId: val(ve, "UID") ?? null,
    uid: val(ve, "UID") ?? null,
    reminderMinutesBeforeStart: minutes ?? 15,
    isReminderOn: minutes !== undefined,
    hasAttachments: props(ve, "ATTACH").length > 0,
    subject: textVal(ve, "SUMMARY") ?? "",
    bodyPreview: desc.replace(/\s+/g, " ").trim().slice(0, 255),
    importance: prio >= 1 && prio <= 4 ? "high" : prio >= 6 ? "low" : "normal",
    sensitivity: cls === "PRIVATE" ? "private" : cls === "CONFIDENTIAL" ? "confidential" : "normal",
    isAllDay: s.allDay,
    isCancelled: (val(ve, "STATUS") ?? "").toUpperCase() === "CANCELLED",
    isOrganizer: amOrg,
    responseRequested: true,
    seriesMasterId: occ.type === "occurrence" || occ.type === "exception" ? objectId(ctx.calPath, ctx.obj.name) : null,
    showAs: showAs(ve),
    type: occ.type,
    webLink: `${ctx.webBase}/SOGo/so/${encodeURIComponent(ctx.owner)}/Calendar/view?id=${encodeURIComponent(id)}`,
    onlineMeetingUrl: null,
    isOnlineMeeting: false,
    onlineMeetingProvider: "unknown",
    allowNewTimeProposals: true,
    isDraft: false,
    hideAttendees: false,
    originalStart: occ.rid !== undefined ? iso(occ.rid) : undefined,
    responseStatus: amOrg ? { response: "organizer", time: NULL_TIME } : { response: me ? PARTSTAT_TO_G[(me.params.PARTSTAT ?? "NEEDS-ACTION").toUpperCase()] ?? "none" : "none", time: NULL_TIME },
    body: html ? { contentType: "html", content: textVal(ve, "X-ALT-DESC") ?? "" } : { contentType: "text", content: desc },
    start: dt(startMs),
    end: dt(startMs + dur),
    location: { displayName: loc, locationType: "default", uniqueIdType: "unknown" },
    locations: loc ? [{ displayName: loc, locationType: "default", uniqueIdType: "unknown" }] : [],
    recurrence: occ.type === "seriesMaster" && rrule ? patternedSafe(rrule, s) : null,
    attendees: props(ve, "ATTENDEE").map(attendeeOut),
    organizer: org
      ? { emailAddress: { name: org.params.CN ?? mailto(org.value), address: mailto(org.value) } }
      : { emailAddress: { name: ctx.owner, address: ctx.owner } },
    onlineMeeting: null,
  };
}
export type GraphEvent = ReturnType<typeof graphEvent>;

export function exdatesOf(ve: Comp): number[] {
  return props(ve, "EXDATE").flatMap((p) => p.value.split(",").map((v) => parseIcalTime(v, p.params).ms));
}

/**
 * Regeln, die wir nicht auswerten (z. B. FREQ=HOURLY aus einer fremden Einladung), dürfen weder die Kalenderansicht noch
 * das Lesen des Termins scheitern lassen: der Termin erscheint dann einmal, zu seinem Beginn, ohne Serienangabe.
 */
function expandSafe(rrule: string, s: ReturnType<typeof startOf>, dur: number, from: number, to: number, ex: number[], firstInRange: boolean): number[] {
  try { return expand(rrule, s, dur, from, to, ex); } catch { return firstInRange ? [s.ms] : []; }
}
function patternedSafe(rrule: string, s: ReturnType<typeof startOf>) {
  try { return rruleToPatterned(rrule, s); } catch { return null; }
}

/** Alle Vorkommen (aufgelöst) eines Kalenderobjekts im Bereich [from, to). */
export function instancesOf(ctx: EventCtx, pc: ParsedCal, from: number, to: number): GraphEvent[] {
  const out: GraphEvent[] = [];
  const m = pc.master;
  const used = new Set<string>();
  const overlaps = (ve: Comp) => { const s = startOf(ve).ms; const d = durationOf(ve); return s < to && s + Math.max(d, 1) > from; };
  if (m) {
    const rrule = val(m, "RRULE");
    if (!rrule) {
      if (overlaps(m)) out.push(graphEvent(ctx, m));
    } else {
      const s = startOf(m);
      for (const ms of expandSafe(rrule, s, durationOf(m), from, to, exdatesOf(m), overlaps(m))) {
        const key = ridKey(ms);
        const ov = pc.overrides.get(key);
        if (ov) { used.add(key); if (overlaps(ov)) out.push(graphEvent(ctx, ov, { type: "exception", rid: ms })); }
        else out.push(graphEvent(ctx, m, { type: "occurrence", rid: ms, start: ms }));
      }
    }
  }
  for (const [key, ov] of pc.overrides) {
    if (used.has(key) || !overlaps(ov)) continue;
    const rid = readTime(prop(ov, "RECURRENCE-ID"))!;
    out.push(graphEvent(ctx, ov, { type: m ? "exception" : "singleInstance", rid: rid.ms }));
  }
  return out;
}

/** Master/Einzeltermin für Listen (/events). */
export function masterEvent(ctx: EventCtx, pc: ParsedCal): GraphEvent | undefined {
  if (!pc.master) return undefined;
  return graphEvent(ctx, pc.master, { type: val(pc.master, "RRULE") ? "seriesMaster" : "singleInstance" });
}

// --- Schreiben
const stripTags = (h: string) => stripHtmlTags(h.slice(0, MAX_HTML).replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n")).replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
const BUSY_OUT: Record<string, string> = { free: "FREE", tentative: "TENTATIVE", busy: "BUSY", oof: "OOF", workingElsewhere: "WORKINGELSEWHERE" };

type DtTz = { dateTime?: string; timeZone?: string };
export interface EventInput {
  subject?: string | null;
  body?: { contentType?: string; content?: string } | null;
  start?: DtTz; end?: DtTz;
  isAllDay?: boolean;
  location?: { displayName?: string } | null;
  locations?: { displayName?: string }[];
  categories?: string[];
  importance?: string; sensitivity?: string; showAs?: string;
  isReminderOn?: boolean; reminderMinutesBeforeStart?: number;
  attendees?: { emailAddress?: { name?: string; address?: string }; type?: string; status?: { response?: string } }[];
  organizer?: { emailAddress?: { name?: string; address?: string } } | null;
  recurrence?: Parameters<typeof patternedToRRule>[0] | null;
  [k: string]: unknown;
}

function inputTime(dt: DtTz, allDay: boolean): ITime {
  if (allDay) {
    const w = parseWall(dt.dateTime ?? "");
    return { ms: Date.UTC(w.y, w.mo - 1, w.d), tz: "UTC", allDay: true };
  }
  const tz = toIana(dt.timeZone);
  return { ms: graphToUtc(dt), tz, allDay: false };
}

export function setAlarm(ve: Comp, on: boolean, minutes: number) {
  ve.comps = ve.comps.filter((c) => c.name !== "VALARM");
  if (!on) return;
  ve.comps.push(newComp("VALARM", [
    { name: "ACTION", params: {}, value: "DISPLAY" },
    { name: "DESCRIPTION", params: {}, value: "Erinnerung" },
    { name: "TRIGGER", params: {}, value: minutes > 0 ? `-PT${Math.round(minutes)}M` : "PT0S" },
  ]));
}

/** Übernimmt die in b gesetzten Graph-Felder in ve. */
export function applyEventInput(ve: Comp, b: EventInput, owner: string, ownerName?: string) {
  if ("subject" in b) setText(ve, "SUMMARY", b.subject ?? "");
  if ("body" in b) {
    const content = b.body?.content ?? "";
    if ((b.body?.contentType ?? "text").toLowerCase() === "html") {
      setText(ve, "DESCRIPTION", stripTags(content));
      setProp(ve, "X-ALT-DESC", escapeText(content), { FMTTYPE: "text/html" });
    } else {
      setText(ve, "DESCRIPTION", content);
      removeProps(ve, "X-ALT-DESC");
    }
  }
  const cur = readTime(prop(ve, "DTSTART"));
  const allDay = b.isAllDay ?? cur?.allDay ?? false;
  if (b.start || b.end || (b.isAllDay !== undefined && cur && cur.allDay !== b.isAllDay)) {
    const curEnd = readTime(prop(ve, "DTEND"));
    const s = b.start ? inputTime(b.start, allDay) : cur && { ...cur, allDay };
    const e = b.end ? inputTime(b.end, allDay) : curEnd && { ...curEnd, allDay };
    if (!s) throw BadRequest("request.missing", { name: "start" });
    if (!e) throw BadRequest("request.missing", { name: "end" });
    if (e.ms < s.ms) throw BadRequest("cal.endBeforeStart");
    if (allDay && (s.ms % 86400000 || e.ms % 86400000 || e.ms === s.ms)) throw BadRequest("cal.allDayMidnight");
    removeProps(ve, "DTSTART"); removeProps(ve, "DTEND"); removeProps(ve, "DURATION");
    ve.props.push(timeProp("DTSTART", s), timeProp("DTEND", e));
  }
  if ("location" in b || "locations" in b) setText(ve, "LOCATION", b.location?.displayName ?? b.locations?.[0]?.displayName ?? "");
  if (b.categories) setProp(ve, "CATEGORIES", b.categories.map(escapeText).join(",") || undefined);
  if (b.importance) setProp(ve, "PRIORITY", b.importance === "high" ? "1" : b.importance === "low" ? "9" : undefined);
  if (b.sensitivity) setProp(ve, "CLASS", b.sensitivity === "private" ? "PRIVATE" : b.sensitivity === "confidential" ? "CONFIDENTIAL" : "PUBLIC");
  if (b.showAs) {
    setProp(ve, "TRANSP", b.showAs === "free" ? "TRANSPARENT" : "OPAQUE");
    setProp(ve, "X-MICROSOFT-CDO-BUSYSTATUS", BUSY_OUT[b.showAs] ?? "BUSY");
  }
  if (b.isReminderOn !== undefined || b.reminderMinutesBeforeStart !== undefined) {
    const on = b.isReminderOn ?? !!mainAlarm(ve);
    setAlarm(ve, on, b.reminderMinutesBeforeStart ?? reminderMinutes(ve) ?? 15);
  }
  // Adressen stehen roh hinter "mailto:" und SOGo verschickt daran Einladungen: nur echte Adressen, sonst 400
  if (b.organizer?.emailAddress?.address) {
    if (!isMailAddress(b.organizer.emailAddress.address)) throw BadRequest("request.invalidValue", { name: "organizer.emailAddress.address" });
    const params: Record<string, string> = b.organizer.emailAddress.name ? { CN: String(b.organizer.emailAddress.name) } : {};
    setProp(ve, "ORGANIZER", `mailto:${b.organizer.emailAddress.address}`, params);
  }
  if (b.attendees) {
    if (!Array.isArray(b.attendees)) throw BadRequest("request.invalidValue", { name: "attendees" });
    removeProps(ve, "ATTENDEE");
    for (const a of b.attendees) {
      const addr = a?.emailAddress?.address;
      if (!addr) throw BadRequest("cal.attendeeNoAddress");
      if (!isMailAddress(addr)) throw BadRequest("request.invalidValue", { name: "attendees.emailAddress.address" });
      const params: Record<string, string> = {};
      if (a.emailAddress?.name) params.CN = String(a.emailAddress.name);
      if (a.type === "resource") { params.CUTYPE = "RESOURCE"; params.ROLE = "NON-PARTICIPANT"; }
      else params.ROLE = a.type === "optional" ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT";
      params.PARTSTAT = G_TO_PARTSTAT[a.status?.response ?? "none"] ?? "NEEDS-ACTION";
      params.RSVP = params.PARTSTAT === "NEEDS-ACTION" ? "TRUE" : "FALSE";
      ve.props.push({ name: "ATTENDEE", params, value: `mailto:${addr}` });
    }
    if (b.attendees.length && !prop(ve, "ORGANIZER")) setProp(ve, "ORGANIZER", `mailto:${owner}`, ownerName ? { CN: ownerName } : {});
  }
  if ("recurrence" in b) {
    if (!b.recurrence) removeProps(ve, "RRULE");
    else setProp(ve, "RRULE", patternedToRRule(b.recurrence, startOf(ve)));
  }
  const now = icalUtc(Date.now());
  setProp(ve, "DTSTAMP", now);
  setProp(ve, "LAST-MODIFIED", now);
}

export function newEvent(b: EventInput, owner: string, ownerName?: string): { cal: Comp; ve: Comp; uid: string } {
  if (!b.start || !b.end) throw BadRequest("cal.startEndRequired");
  const uid = randomUUID();
  const now = icalUtc(Date.now());
  const ve = newComp("VEVENT", [
    { name: "UID", params: {}, value: uid },
    { name: "CREATED", params: {}, value: now },
    { name: "SEQUENCE", params: {}, value: "0" },
  ]);
  applyEventInput(ve, { subject: "", ...b }, owner, ownerName);
  if (b.isReminderOn === undefined && b.reminderMinutesBeforeStart === undefined) setAlarm(ve, true, 15); // Graph-Standard
  const cal = newComp("VCALENDAR", [
    { name: "VERSION", params: {}, value: "2.0" },
    { name: "PRODID", params: {}, value: "-//IdiotenCloud//Graph//DE" },
  ], [ve]);
  return { cal, ve, uid };
}

export function bumpSequence(ve: Comp) {
  setProp(ve, "SEQUENCE", String(Number(val(ve, "SEQUENCE") ?? 0) + 1));
}

/** VTIMEZONEs ergänzen und serialisieren. */
export function finishCal(cal: Comp): string {
  // je TZID das früheste Jahr, damit die VTIMEZONE die Termine abdeckt
  const used = new Map<string, number>();
  const walk = (c: Comp) => {
    for (const p of c.props) {
      if (!p.params.TZID) continue;
      const y = Number(/^(\d{4})/.exec(p.value)?.[1]) || new Date().getUTCFullYear();
      used.set(p.params.TZID, Math.min(used.get(p.params.TZID) ?? y, y));
    }
    c.comps.forEach(walk);
  };
  cal.comps.filter((c) => c.name !== "VTIMEZONE").forEach(walk);
  const have = new Set(cal.comps.filter((c) => c.name === "VTIMEZONE").map((c) => val(c, "TZID")));
  const add: Comp[] = [];
  for (const [tz, y] of used) {
    if (have.has(tz)) continue;
    let iana: string;
    try { iana = toIana(tz); } catch { continue; }
    const v = vtimezone(iana, y);
    if (v) { if (iana !== tz) setProp(v, "TZID", tz); add.push(v); }
  }
  // nicht mehr benutzte VTIMEZONEs (z. B. nach Zonenwechsel) entfallen
  cal.comps = [...add, ...cal.comps.filter((c) => c.name !== "VTIMEZONE" || used.has(val(c, "TZID") ?? ""))];
  return serialize(cal);
}

/** Teilnahmestatus des Postfachinhabers setzen (accept/decline/tentativelyAccept). */
export function setPartstat(ve: Comp, owner: string, partstat: string, comment?: string) {
  let me = props(ve, "ATTENDEE").find((a) => mailto(a.value).toLowerCase() === owner.toLowerCase());
  if (!me) { me = { name: "ATTENDEE", params: { ROLE: "REQ-PARTICIPANT" }, value: `mailto:${owner}` }; ve.props.push(me); }
  me.params.PARTSTAT = partstat;
  delete me.params.RSVP;
  if (comment) setText(ve, "COMMENT", comment);
  setProp(ve, "DTSTAMP", icalUtc(Date.now()));
}
