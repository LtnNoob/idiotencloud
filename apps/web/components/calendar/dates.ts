// Kalender-Rechnungen in der Zeitzone des Benutzers. Tage werden als Schlüssel "YYYY-MM-DD" geführt,
// Zeitpunkte als Date (UTC). Ausgabe/Beschriftung ausschliesslich über Intl (lib/format.ts).
import { dayKey, zonedTime } from "@/lib/format";

export type ViewKind = "day" | "workweek" | "week" | "month";

export interface Wall { y: number; mo: number; d: number; h: number; mi: number }

export function wallOf(t: Date, timeZone: string): Wall {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(t);
  const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? 0);
  return { y: g("year"), mo: g("month"), d: g("day"), h: g("hour") % 24, mi: g("minute") };
}

export const parseKey = (k: string) => k.split("-").map(Number) as [number, number, number];

export function addDays(key: string, n: number): string {
  const [y, m, d] = parseKey(key);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export function addMonths(key: string, n: number): string {
  const [y, m, d] = parseKey(key);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  const t = new Date(Date.UTC(y, m - 1 + n, Math.min(d, last)));
  return t.toISOString().slice(0, 10);
}

/** ISO-Wochentag 1 = Montag … 7 = Sonntag */
export function isoWeekday(key: string): number {
  const [y, m, d] = parseKey(key);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

export function startOfWeek(key: string, firstDay: number): string {
  const diff = (isoWeekday(key) - firstDay + 7) % 7;
  return addDays(key, -diff);
}

/** Mittags-Datum des Tages (für Intl-Beschriftungen ohne Zonenrand-Effekte). */
export function noonOf(key: string, timeZone: string): Date {
  const [y, m, d] = parseKey(key);
  return zonedTime(y, m, d, 12, 0, timeZone);
}

export function startOfKey(key: string, timeZone: string): Date {
  const [y, m, d] = parseKey(key);
  return zonedTime(y, m, d, 0, 0, timeZone);
}

export function at(key: string, minutes: number, timeZone: string): Date {
  const [y, m, d] = parseKey(key);
  return zonedTime(y, m, d, Math.floor(minutes / 60), minutes % 60, timeZone);
}

export function todayKey(now: Date, timeZone: string): string {
  return dayKey(now, timeZone);
}

/** Sichtbare Tage einer Ansicht. */
export function visibleDays(view: ViewKind, anchor: string, week: { firstDay: number; weekend: number[] }): string[] {
  if (view === "day") return [anchor];
  if (view === "month") {
    const [y, m] = parseKey(anchor);
    const first = `${y}-${String(m).padStart(2, "0")}-01`;
    const start = startOfWeek(first, week.firstDay);
    const days: string[] = [];
    for (let i = 0; i < 42; i++) days.push(addDays(start, i));
    // überzählige letzte Woche entfernen, wenn sie ganz im Folgemonat liegt
    while (days.length > 35 && parseKey(days[days.length - 7])[1] !== m) days.splice(-7, 7);
    return days;
  }
  const start = startOfWeek(anchor, week.firstDay);
  const all = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  if (view === "week") return all;
  const work = all.filter((k) => !week.weekend.includes(isoWeekday(k)));
  return work.length ? work : all;
}

export function stepView(view: ViewKind, anchor: string, dir: 1 | -1): string {
  if (view === "day") return addDays(anchor, dir);
  if (view === "month") return addMonths(anchor, dir);
  return addDays(anchor, 7 * dir);
}

/** Minuten seit Mitternacht (Wandzeit) eines Zeitpunkts am Tag key; ausserhalb des Tages begrenzt. */
export function minutesInDay(t: Date, key: string, timeZone: string): number {
  const k = dayKey(t, timeZone);
  if (k < key) return 0;
  if (k > key) return 24 * 60;
  const w = wallOf(t, timeZone);
  return w.h * 60 + w.mi;
}

/** Ganztägige Termine: Datum aus dateTime ohne Zonenumrechnung. */
export const allDayKey = (dt: string) => dt.slice(0, 10);
