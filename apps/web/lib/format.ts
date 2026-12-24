"use client";
// Datum, Uhrzeit, Zahlen und Grössen ausschliesslich über Intl (Sprache + Zeitzone des Benutzers).
import { useFormatter, useLocale, useNow, useTimeZone } from "next-intl";
import { useMemo } from "react";

const DAY = 86400000;

/** Kalendertag (YYYY-MM-DD) eines Zeitpunkts in einer Zone. */
export function dayKey(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Versatz der Zone tz gegenüber UTC (ms) zum Zeitpunkt t. */
export function zoneOffset(t: number, timeZone: string): number {
  const p = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(t));
  const g = (k: string) => Number(p.find((x) => x.type === k)?.value ?? 0);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - Math.floor(t / 1000) * 1000;
}

/** Zeitpunkt der Wandzeit (y-m-d h:mi) in der Zone tz. */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const t = guess - zoneOffset(guess, timeZone);
  return new Date(guess - zoneOffset(t, timeZone));
}

/** Beginn des Kalendertags von d in der Zone tz (+ days Tage). */
export function startOfDay(d: Date, timeZone: string, days = 0): Date {
  const [y, mo, dd] = dayKey(d, timeZone).split("-").map(Number);
  return zonedTime(y, mo, dd + days, 0, 0, timeZone);
}

export interface WeekInfo { firstDay: number; weekend: number[] }
/** Wochenbeginn aus der Sprache (1 = Montag … 7 = Sonntag). */
export function weekInfo(locale: string): WeekInfo {
  try {
    const l = new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?: () => WeekInfo; weekInfo?: WeekInfo };
    const w = l.getWeekInfo?.() ?? l.weekInfo;
    if (w?.firstDay) return w;
  } catch { /* ältere Laufzeit */ }
  return { firstDay: /^en-US|^en$/i.test(locale) ? 7 : 1, weekend: [6, 7] };
}

export function uses12h(locale: string, timeZone?: string): boolean {
  const hc = new Intl.DateTimeFormat(locale, { hour: "numeric", timeZone }).resolvedOptions().hourCycle;
  return hc === "h12" || hc === "h11";
}

export function useFormatters() {
  const format = useFormatter();
  const locale = useLocale();
  const timeZone = useTimeZone() ?? "Europe/Berlin";
  const now = useNow({ updateInterval: 60_000 });
  return useMemo(() => {
    const today = dayKey(now, timeZone);
    const yesterday = dayKey(new Date(now.getTime() - DAY), timeZone);
    const ageDays = (d: Date) => (now.getTime() - d.getTime()) / DAY;
    return {
      locale,
      timeZone,
      now,
      isToday: (d: Date) => dayKey(d, timeZone) === today,
      isYesterday: (d: Date) => dayKey(d, timeZone) === yesterday,
      time: (d: Date) => format.dateTime(d, { hour: "numeric", minute: "2-digit" }),
      date: (d: Date) => format.dateTime(d, { day: "numeric", month: "short", year: "numeric" }),
      dateShort: (d: Date) => format.dateTime(d, { day: "numeric", month: "short" }),
      dateTime: (d: Date) => format.dateTime(d, { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit" }),
      weekday: (d: Date, style: "long" | "short" = "short") => format.dateTime(d, { weekday: style }),
      /** Listen: heute Uhrzeit, diese Woche Wochentag + Uhrzeit, sonst Datum */
      listDate: (d: Date) => {
        if (dayKey(d, timeZone) === today) return format.dateTime(d, { hour: "numeric", minute: "2-digit" });
        if (ageDays(d) < 6) return format.dateTime(d, { weekday: "short", hour: "numeric", minute: "2-digit" });
        if (ageDays(d) < 300) return format.dateTime(d, { day: "numeric", month: "short" });
        return format.dateTime(d, { day: "numeric", month: "short", year: "numeric" });
      },
      /** "vor 2 Std.", "gestern" … */
      relative: (d: Date) => (Math.abs(ageDays(d)) < 7 ? format.relativeTime(d, now) : format.dateTime(d, { day: "numeric", month: "short", year: ageDays(d) > 300 ? "numeric" : undefined })),
      number: (n: number, opts?: Parameters<typeof format.number>[1]) => format.number(n, opts as never),
      percent: (n: number) => format.number(n, { style: "percent", maximumFractionDigits: 0 }),
      fileSize: (bytes: number | null | undefined) => {
        const b = Math.max(0, Number(bytes ?? 0));
        const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
        let i = 0;
        let v = b;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        return format.number(v, { style: "unit", unit: units[i], unitDisplay: "short", maximumFractionDigits: i === 0 || v >= 100 ? 0 : 1 });
      },
      list: (items: string[]) => format.list(items, { type: "conjunction" }),
      week: weekInfo(locale),
      hour12: uses12h(locale, timeZone),
    };
  }, [format, locale, timeZone, now]);
}
