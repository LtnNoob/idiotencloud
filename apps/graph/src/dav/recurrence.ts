// Serien: iCalendar RRULE <-> Graph patternedRecurrence, und Auflösung in Einzeltermine.
import { BadRequest } from "../errors.js";
import { unescapeText, val, type Comp, type Prop } from "./ical.js";
import { ianaForVtimezone, icalUtc, icalWall, toIana, toWindows, utcToWall, wallDate, wallToUtc, parseWall, type Wall } from "./tz.js";

/** Zeitpunkt aus DTSTART/DTEND/RECURRENCE-ID/EXDATE. */
export interface ITime { ms: number; tz: string; allDay: boolean }

function knownTz(tzid: string): string | undefined {
  try {
    return toIana(tzid);
  } catch {
    const m = /([A-Za-z_]+\/[A-Za-z_+\-]+(?:\/[A-Za-z_+\-]+)?)$/.exec(tzid); // /mozilla.org/.../Europe/Berlin
    if (m) try { return toIana(m[1]); } catch { /* weiter */ }
    return undefined;
  }
}
function safeTz(tzid: string): string {
  return knownTz(tzid) ?? "UTC";
}

/** RRULE einer VTIMEZONE auflösen (Wandzeit als UTC gerechnet). */
const expandWall = (rrule: string, startWallMs: number, from: number, to: number) =>
  expand(rrule, { ms: startWallMs, tz: "UTC", allDay: false }, 0, from, to);

/**
 * Unbekannte TZIDs (Outlook "(UTC+01:00) Amsterdam, …", "Customized Time Zone" …) über ihre VTIMEZONE-Definition
 * einer IANA-Zone gleichen Verhaltens zuordnen und im ganzen Kalender umschreiben; die fremde VTIMEZONE entfällt
 * (beim Speichern ergänzt finishCal die passende).
 */
export function resolveCalendarTimezones(cal: Comp) {
  const map = new Map<string, string>();
  // TZID-Werte sind manchmal als Text maskiert ("Amsterdam\, Berlin"), in Parametern nie
  const tzidOf = (c: Comp) => unescapeText(val(c, "TZID") ?? "");
  for (const vtz of cal.comps.filter((c) => c.name === "VTIMEZONE")) {
    const tzid = tzidOf(vtz);
    if (!tzid || knownTz(tzid)) continue;
    const iana = ianaForVtimezone(vtz, expandWall);
    if (iana) map.set(tzid, iana);
  }
  if (!map.size) return;
  cal.comps = cal.comps.filter((c) => !(c.name === "VTIMEZONE" && map.has(tzidOf(c))));
  const walk = (c: Comp) => {
    for (const p of c.props) if (p.params.TZID && map.has(p.params.TZID)) p.params.TZID = map.get(p.params.TZID)!;
    c.comps.forEach(walk);
  };
  walk(cal);
}

export function parseIcalTime(value: string, params: Record<string, string> = {}): ITime {
  const v = value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) throw BadRequest("cal.invalidIcalTime", { value });
  const w: Wall = { y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) };
  if (!m[4] || params.VALUE === "DATE") return { ms: Date.UTC(w.y, w.mo - 1, w.d), tz: "UTC", allDay: true };
  if (m[7]) return { ms: Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s), tz: "UTC", allDay: false };
  const tz = params.TZID ? safeTz(params.TZID) : "UTC";
  return { ms: wallToUtc(w, tz), tz, allDay: false };
}
export function readTime(p: Prop | undefined): ITime | undefined {
  return p ? parseIcalTime(p.value, p.params) : undefined;
}
export function timeProp(name: string, t: ITime): Prop {
  if (t.allDay) return { name, params: { VALUE: "DATE" }, value: icalWall(utcToWall(t.ms, "UTC"), true) };
  if (t.tz === "UTC") return { name, params: {}, value: icalUtc(t.ms) };
  return { name, params: { TZID: t.tz }, value: icalWall(utcToWall(t.ms, t.tz)) };
}
/** Schlüssel für RECURRENCE-ID-Vergleiche (UTC). */
export const ridKey = (ms: number) => icalUtc(ms);

// --- RRULE
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const GWD = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const INDEX = ["first", "second", "third", "fourth"];

export interface RRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  byday: { n: number; wd: number }[];
  bymonthday: number[];
  bymonth: number[];
  bysetpos: number[];
  count?: number;
  until?: ITime;
  wkst?: number;
}

export function parseRRule(s: string): RRule {
  const kv: Record<string, string> = {};
  for (const part of s.split(";")) {
    const [k, v] = part.split("=");
    if (k && v !== undefined) kv[k.toUpperCase()] = v;
  }
  const freq = kv.FREQ as RRule["freq"];
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) throw BadRequest("cal.rruleFreqUnsupported", { freq: kv.FREQ });
  const nums = (x?: string) => (x ? x.split(",").map(Number).filter((n) => !Number.isNaN(n)) : []);
  // INTERVAL/COUNT nur als positive Ganzzahl: "INTERVAL=x" ergäbe NaN, und mit NaN endet die Auflösung nie von selbst.
  // Regeln kommen auch aus fremden Einladungen – Unlesbares gilt wie nicht angegeben, statt die Ansicht zu sperren.
  const posInt = (x?: string) => (x && /^\d{1,9}$/.test(x.trim()) && Number(x) >= 1 ? Number(x) : undefined);
  return {
    freq,
    interval: posInt(kv.INTERVAL) ?? 1,
    byday: (kv.BYDAY ? kv.BYDAY.split(",") : []).map((d) => {
      const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(d.trim().toUpperCase());
      if (!m || WD.indexOf(m[2]) < 0) throw BadRequest("cal.rruleBydayInvalid", { value: d });
      return { n: m[1] ? Number(m[1]) : 0, wd: WD.indexOf(m[2]) };
    }),
    bymonthday: nums(kv.BYMONTHDAY),
    bymonth: nums(kv.BYMONTH),
    bysetpos: nums(kv.BYSETPOS),
    count: posInt(kv.COUNT),
    until: kv.UNTIL ? parseIcalTime(kv.UNTIL) : undefined,
    wkst: kv.WKST ? WD.indexOf(kv.WKST.toUpperCase()) : undefined,
  };
}

export interface PatternedRecurrence {
  pattern: {
    type: string; interval: number; month: number; dayOfMonth: number;
    daysOfWeek: string[]; firstDayOfWeek: string; index: string;
  };
  range: { type: string; startDate: string; endDate: string; recurrenceTimeZone: string; numberOfOccurrences: number };
}

const indexName = (n: number) => (n < 0 ? "last" : INDEX[n - 1] ?? "first");
const indexNum = (s: string | undefined) => (s === "last" ? -1 : Math.max(1, INDEX.indexOf(s ?? "first") + 1));

export function rruleToPatterned(rrule: string, start: ITime): PatternedRecurrence {
  const r = parseRRule(rrule);
  const sw = utcToWall(start.ms, start.tz);
  const startWd = new Date(Date.UTC(sw.y, sw.mo - 1, sw.d)).getUTCDay();
  const p: PatternedRecurrence["pattern"] = {
    type: "daily", interval: r.interval, month: 0, dayOfMonth: 0, daysOfWeek: [],
    firstDayOfWeek: GWD[r.wkst ?? 0], index: "first",
  };
  const relative = r.byday.length > 0 && (r.byday.some((d) => d.n !== 0) || r.bysetpos.length > 0);
  const relIndex = r.bysetpos[0] ?? r.byday.find((d) => d.n !== 0)?.n ?? 1;
  if (r.freq === "DAILY") {
    if (r.byday.length) { p.type = "weekly"; p.daysOfWeek = r.byday.map((d) => GWD[d.wd]); }
  } else if (r.freq === "WEEKLY") {
    p.type = "weekly";
    p.daysOfWeek = (r.byday.length ? r.byday.map((d) => d.wd) : [startWd]).map((d) => GWD[d]);
  } else if (r.freq === "MONTHLY") {
    if (relative) { p.type = "relativeMonthly"; p.daysOfWeek = r.byday.map((d) => GWD[d.wd]); p.index = indexName(relIndex); }
    else { p.type = "absoluteMonthly"; p.dayOfMonth = r.bymonthday[0] ?? sw.d; }
  } else {
    p.month = r.bymonth[0] ?? sw.mo;
    if (relative) { p.type = "relativeYearly"; p.daysOfWeek = r.byday.map((d) => GWD[d.wd]); p.index = indexName(relIndex); }
    else { p.type = "absoluteYearly"; p.dayOfMonth = r.bymonthday[0] ?? sw.d; }
  }
  const range: PatternedRecurrence["range"] = {
    type: "noEnd", startDate: wallDate(sw), endDate: "0001-01-01",
    recurrenceTimeZone: toWindows(start.tz), numberOfOccurrences: 0,
  };
  if (r.count) { range.type = "numbered"; range.numberOfOccurrences = r.count; }
  else if (r.until) { range.type = "endDate"; range.endDate = wallDate(utcToWall(r.until.ms, r.until.allDay ? "UTC" : start.tz)); }
  return { pattern: p, range };
}

export interface PatternedInput { pattern?: Partial<PatternedRecurrence["pattern"]>; range?: Partial<PatternedRecurrence["range"]> }
export function patternedToRRule(pr: PatternedInput, start: ITime): string {
  const p = pr.pattern ?? {};
  const rg = pr.range ?? {};
  const days = (p.daysOfWeek ?? []).map((d) => {
    const i = GWD.indexOf(String(d).toLowerCase());
    if (i < 0) throw BadRequest("cal.daysOfWeekInvalid", { value: d });
    return WD[i];
  });
  const parts: string[] = [];
  // Zahlen aus dem Anfragekörper landen in der RRULE: nur Ganzzahlen im sinnvollen Bereich
  const int = (v: unknown, name: string, min: number, max: number): number | undefined => {
    if (v === undefined || v === null || v === 0) return undefined;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw BadRequest("request.invalidValue", { name });
    return v;
  };
  const interval = int(p.interval, "recurrence.pattern.interval", 1, 999) ?? 1;
  const month = int(p.month, "recurrence.pattern.month", 1, 12);
  const dayOfMonth = int(p.dayOfMonth, "recurrence.pattern.dayOfMonth", 1, 31);
  switch (p.type) {
    case "daily": parts.push("FREQ=DAILY"); break;
    case "weekly":
      parts.push("FREQ=WEEKLY");
      if (!days.length) throw BadRequest("cal.needsDaysOfWeek", { type: "weekly" });
      break;
    case "absoluteMonthly": parts.push("FREQ=MONTHLY"); break;
    case "relativeMonthly": parts.push("FREQ=MONTHLY"); break;
    case "absoluteYearly": parts.push("FREQ=YEARLY"); break;
    case "relativeYearly": parts.push("FREQ=YEARLY"); break;
    default: throw BadRequest("cal.patternUnsupported", { type: String(p.type) });
  }
  if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (p.type === "weekly") {
    parts.push(`BYDAY=${days.join(",")}`);
    if (p.firstDayOfWeek) parts.push(`WKST=${WD[Math.max(0, GWD.indexOf(p.firstDayOfWeek))]}`);
  }
  if (p.type === "absoluteYearly" || p.type === "relativeYearly") parts.push(`BYMONTH=${month || utcToWall(start.ms, start.tz).mo}`);
  if (p.type === "absoluteMonthly" || p.type === "absoluteYearly") parts.push(`BYMONTHDAY=${dayOfMonth || utcToWall(start.ms, start.tz).d}`);
  if (p.type === "relativeMonthly" || p.type === "relativeYearly") {
    if (!days.length) throw BadRequest("cal.needsDaysOfWeek", { type: p.type });
    parts.push(`BYDAY=${days.join(",")}`, `BYSETPOS=${indexNum(p.index)}`);
  }
  if (rg.type === "numbered") {
    if (!rg.numberOfOccurrences) throw BadRequest("request.missing", { name: "numberOfOccurrences" });
    parts.push(`COUNT=${int(rg.numberOfOccurrences, "numberOfOccurrences", 1, 999999)}`);
  } else if (rg.type === "endDate") {
    if (!rg.endDate) throw BadRequest("request.missing", { name: "range.endDate" });
    const e = parseWall(rg.endDate);
    if (start.allDay) parts.push(`UNTIL=${icalWall(e, true)}`);
    else {
      const tz = rg.recurrenceTimeZone ? toIana(rg.recurrenceTimeZone) : start.tz;
      parts.push(`UNTIL=${icalUtc(wallToUtc({ ...e, h: 23, mi: 59, s: 59 }, tz))}`);
    }
  }
  return parts.join(";");
}

// --- Auflösung
const DAY = 86400000;
const dayNum = (y: number, mo: number, d: number) => Date.UTC(y, mo - 1, d) / DAY;
const weekday = (dn: number) => (((dn + 4) % 7) + 7) % 7;
const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();

function monthDays(r: RRule, y: number, mo: number, defDay: number): number[] {
  const dim = daysIn(y, mo);
  let days: number[];
  if (r.bymonthday.length) {
    days = r.bymonthday.map((d) => (d > 0 ? d : dim + d + 1)).filter((d) => d >= 1 && d <= dim);
  } else if (r.byday.length) {
    days = [];
    for (const { n, wd } of r.byday) {
      const all: number[] = [];
      for (let d = 1; d <= dim; d++) if (weekday(dayNum(y, mo, d)) === wd) all.push(d);
      if (n === 0) days.push(...all);
      else { const x = n > 0 ? all[n - 1] : all[all.length + n]; if (x) days.push(x); }
    }
    days.sort((a, b) => a - b);
    if (r.bysetpos.length) {
      const all = days;
      days = r.bysetpos.map((p) => (p > 0 ? all[p - 1] : all[all.length + p])).filter((d): d is number => d !== undefined);
    }
  } else days = defDay <= dim ? [defDay] : [];
  return [...new Set(days)].sort((a, b) => a - b).map((d) => dayNum(y, mo, d));
}

/**
 * Liefert die ursprünglichen Startzeitpunkte (UTC-ms) aller Vorkommen, die [from, to) mit Dauer dur berühren.
 * EXDATEs werden ausgelassen.
 */
export function expand(rrule: string, start: ITime, dur: number, from: number, to: number, exdates: number[] = []): number[] {
  const r = parseRRule(rrule);
  const tz = start.allDay ? "UTC" : start.tz;
  const sw = utcToWall(start.ms, tz);
  const sDay = dayNum(sw.y, sw.mo, sw.d);
  const wkst = r.wkst ?? 1;
  const ex = new Set(exdates);
  const out: number[] = [];
  let count = 0;
  const span = Math.max(dur, 1);
  // Ohne COUNT hängt kein Vorkommen von den früheren ab: rechnerisch bis kurz vor das Fenster vorspulen, statt eine
  // alte Serie Tag für Tag abzulaufen. Periodenlänge nach oben geschätzt (31/366 Tage), zwei Tage Luft für Zeitzonen.
  let k0 = 0;
  if (!r.count) {
    const gap = Math.floor((from - span) / DAY) - 2 - sDay;
    const per = r.interval * (r.freq === "DAILY" ? 1 : r.freq === "WEEKLY" ? 7 : r.freq === "MONTHLY" ? 31 : 366);
    if (gap > per) k0 = Math.floor(gap / per) - 1;
  }
  // Durchlaufgrenze bleibt (ab dem Fensteranfang): sie deckt Regeln ohne Treffer und Serien mit COUNT, die von vorn
  // gezählt werden müssen – deren Vorkommen vor dem Fenster kosten aber keine Zeitzonen-Rechnung mehr (unten).
  for (let k = k0; k < k0 + 100000; k++) {
    let days: number[];
    if (r.freq === "DAILY") {
      days = [sDay + k * r.interval];
      if (r.byday.length) days = days.filter((d) => r.byday.some((b) => b.wd === weekday(d)));
    } else if (r.freq === "WEEKLY") {
      const ws = sDay - ((weekday(sDay) - wkst + 7) % 7) + k * 7 * r.interval;
      const wds = r.byday.length ? r.byday.map((b) => b.wd) : [weekday(sDay)];
      days = wds.map((wd) => ws + ((wd - wkst + 7) % 7)).sort((a, b) => a - b);
    } else if (r.freq === "MONTHLY") {
      const mi = sw.mo - 1 + k * r.interval;
      days = monthDays(r, sw.y + Math.floor(mi / 12), (mi % 12) + 1, sw.d);
    } else {
      const y = sw.y + k * r.interval;
      days = [];
      for (const mo of r.bymonth.length ? r.bymonth : [sw.mo]) days.push(...monthDays(r, y, mo, sw.d));
      days.sort((a, b) => a - b);
    }
    let pastEnd = false;
    for (const dn of days) {
      if (dn < sDay) continue;
      count++;
      if (r.count && count > r.count) { pastEnd = true; break; }
      // Mehr als zwei Tage vor dem Fenster (Uhrzeit + Zeitzonen-Versatz bleiben darunter): zählt mit, liegt aber
      // sicher nicht im Fenster – ohne Zeitzonen-Rechnung weiter.
      if ((dn + 2) * DAY + span <= from) {
        if (r.until && (dn - 2) * DAY > r.until.ms + DAY) { pastEnd = true; break; }
        continue;
      }
      const dt = new Date(dn * DAY);
      const w: Wall = { y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate(), h: sw.h, mi: sw.mi, s: sw.s };
      const ms = wallToUtc(w, tz);
      if ((r.until && ms > r.until.ms + (r.until.allDay ? DAY - 1 : 0)) || ms >= to) { pastEnd = true; break; }
      if (ms + span > from && !ex.has(ms)) out.push(ms);
    }
    if (pastEnd) break;
    // Schutz gegen Endlosschleifen bei Regeln ohne Treffer
    if (days.length === 0 && k - k0 > 5000) break;
  }
  return out;
}
