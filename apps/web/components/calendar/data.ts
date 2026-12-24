"use client";
// Daten des Kalenders: Kalenderliste, Termine je sichtbarem Kalender (calendarView), Farben, Ausblenden.
import { useCallback, useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { graph, graphAll, graphDate, useGraph, type GraphError, type Page } from "@/lib/graph";
import type { Calendar, Event } from "@/lib/types";
import { allDayKey } from "./dates";

const PALETTE = ["--tile-mail", "--tile-teal", "--tile-amber", "--tile-note", "--tile-sheet", "--tile-slide", "--tile-doc", "--tile-slate"];

export interface CalEvent extends Event {
  calendarId: string;
  color: string;
  startAt: Date;
  endAt: Date;
  /** ganztägig: Tagesschlüssel [start, end) */
  dayStart?: string;
  dayEnd?: string;
}

// Graph-Farbnamen (Pastell) auf die kräftigeren Kachelfarben des Entwurfs abbilden
const NAMED: Record<string, string> = {
  lightBlue: "--tile-mail", lightGray: "--tile-mail", lightGreen: "--tile-sheet", lightOrange: "--tile-amber", lightYellow: "--tile-amber",
  lightTeal: "--tile-teal", lightPink: "--tile-note", lightBrown: "--tile-slide", lightRed: "--danger",
};

function isGrey(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return Math.max(r, g, b) - Math.min(r, g, b) < 16;
}

export function calendarColor(c: Calendar, index: number): string {
  if (c.color && NAMED[c.color]) return `hsl(var(${NAMED[c.color]}))`;
  // Standardkalender ohne eigene Farbe: Stahl wie im Entwurf
  if (c.isDefaultCalendar && (!/^#[0-9a-f]{6}$/i.test(c.hexColor ?? "") || isGrey(c.hexColor!))) return "hsl(var(--tile-mail))";
  if (c.hexColor && /^#[0-9a-f]{6}$/i.test(c.hexColor)) {
    const n = parseInt(c.hexColor.slice(1), 16);
    const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    // helle Wunschfarben abdunkeln, damit Rahmen und Punkte auf Weiss erkennbar bleiben
    return lum > 0.55 ? `color-mix(in srgb, ${c.hexColor} 55%, black)` : c.hexColor;
  }
  return `hsl(var(${PALETTE[index % PALETTE.length]}))`;
}

export function useCalendars() {
  const q = useGraph<Page<Calendar>>("/me/calendars?$top=100");
  const list = useMemo(() => {
    const v = [...(q.data?.value ?? [])];
    v.sort((a, b) => Number(!!b.isDefaultCalendar) - Number(!!a.isDefaultCalendar));
    return v.map((c, i) => ({ ...c, color: calendarColor(c, i) }));
  }, [q.data]);
  return { ...q, list };
}

const HIDDEN_KEY = "ic.calendar.hidden";

export function useHiddenCalendars() {
  const [hidden, setHidden] = useState<string[]>([]);
  useEffect(() => {
    try { setHidden(JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]")); } catch { /* ohne Speicher */ }
  }, []);
  const toggle = useCallback((id: string) => {
    setHidden((h) => {
      const n = h.includes(id) ? h.filter((x) => x !== id) : [...h, id];
      try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(n)); } catch { /* ohne Speicher */ }
      return n;
    });
  }, []);
  return { hidden, toggle };
}

export const viewKey = (calId: string, from: Date, to: Date) =>
  `/me/calendars/${encodeURIComponent(calId)}/calendarView?startDateTime=${from.toISOString()}&endDateTime=${to.toISOString()}&$top=250`;

export function toCalEvent(e: Event, calendarId: string, color: string): CalEvent {
  const startAt = graphDate(e.start) ?? new Date();
  const endAt = graphDate(e.end) ?? startAt;
  const ce: CalEvent = { ...e, calendarId, color, startAt, endAt };
  if (e.isAllDay) {
    ce.dayStart = allDayKey(e.start.dateTime);
    ce.dayEnd = allDayKey(e.end.dateTime);
    if (ce.dayEnd <= ce.dayStart) ce.dayEnd = ce.dayStart;
  }
  return ce;
}

export function useCalendarEvents(cals: { id: string; color: string }[], from: Date, to: Date) {
  const key = cals.length ? ["calview", ...cals.map((c) => c.id), from.toISOString(), to.toISOString()] : null;
  return useSWR<CalEvent[], GraphError>(key, async () => {
    const parts = await Promise.all(cals.map(async (c) => (await graphAll<Event>(viewKey(c.id, from, to))).map((e) => toCalEvent(e, c.id, c.color))));
    return parts.flat().sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  }, { keepPreviousData: true, revalidateOnFocus: true });
}

export async function respond(id: string, kind: "accept" | "tentativelyAccept" | "decline", comment?: string) {
  await graph(`/me/events/${encodeURIComponent(id)}/${kind}`, { method: "POST", body: { sendResponse: true, ...(comment ? { comment } : {}) } });
}

export const isOccurrence = (e: Event) => (e.type === "occurrence" || e.type === "exception") && !!e.seriesMasterId;
