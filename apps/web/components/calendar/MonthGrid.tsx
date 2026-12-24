"use client";
// Monatsansicht: 5–6 Wochen, Termine als Zeilen je Tag, Ziehen auf einen anderen Tag verschiebt (Uhrzeit bleibt).
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useFormatters } from "@/lib/format";
import type { CalEvent } from "./data";
import { addDays, noonOf, parseKey, startOfKey, wallOf, at } from "./dates";
import s from "./Calendar.module.css";

const MAX = 4;
/** Handy: Punkte je Termin in der Zelle, danach "+n" */
const DOTS = 3;
const isPhone = () => window.matchMedia("(max-width: 767px)").matches;

export function MonthGrid({ days, anchor, events, selectedId, todayKey, pickedDay, onSelect, onCreate, onMove, onOpenDay, onPickDay }: {
  days: string[];
  anchor: string;
  events: CalEvent[];
  selectedId?: string;
  todayKey: string;
  /** Handy: Tag, dessen Termine unter dem Raster stehen */
  pickedDay: string;
  onSelect: (e: CalEvent) => void;
  onCreate: (start: Date, end: Date, allDay?: boolean) => void;
  onMove: (e: CalEvent, start: Date, end: Date) => void;
  onOpenDay: (day: string) => void;
  onPickDay: (day: string) => void;
}) {
  const t = useTranslations("calendar");
  const f = useFormatters();
  const tz = f.timeZone;
  const [over, setOver] = useState<string | null>(null);
  const month = parseKey(anchor)[1];

  const forDay = (d: string) => {
    const s0 = startOfKey(d, tz).getTime(), s1 = startOfKey(addDays(d, 1), tz).getTime();
    return events.filter((e) => (e.isAllDay ? e.dayStart! <= d && (e.dayEnd! > d || e.dayStart === d) : e.startAt.getTime() < s1 && e.endAt.getTime() > s0));
  };
  // Liste unter dem Raster (Handy): ganztägige zuerst, dann nach Beginn
  const picked = [...forDay(pickedDay)].sort((a, b) => Number(!!b.isAllDay) - Number(!!a.isAllDay) || a.startAt.getTime() - b.startAt.getTime());
  const pickedTitle = new Intl.DateTimeFormat(f.locale, { weekday: "long", day: "numeric", month: "long", timeZone: tz }).format(noonOf(pickedDay, tz));

  const drop = (d: string, id: string) => {
    const ev = events.find((e) => e.id === id);
    if (!ev) return;
    const dur = ev.endAt.getTime() - ev.startAt.getTime();
    if (ev.isAllDay) {
      const diff = Math.round((Date.UTC(...ymd(d)) - Date.UTC(...ymd(ev.dayStart!))) / 86400000);
      if (!diff) return;
      onMove(ev, startOfKey(addDays(ev.dayStart!, diff), tz), startOfKey(addDays(ev.dayEnd!, diff), tz));
      return;
    }
    const w = wallOf(ev.startAt, tz);
    const start = at(d, w.h * 60 + w.mi, tz);
    if (start.getTime() === ev.startAt.getTime()) return;
    onMove(ev, start, new Date(start.getTime() + dur));
  };

  return (
    <div className={s.month}>
      <div className={s.monthHead}>
        {days.slice(0, 7).map((d) => <span key={d}>{f.weekday(noonOf(d, tz), "short")}</span>)}
      </div>
      <div className={s.monthBody} style={{ gridTemplateRows: `repeat(${days.length / 7}, minmax(96px, 1fr))` }}>
        {days.map((d) => {
          const list = forDay(d);
          const other = parseKey(d)[1] !== month;
          return (
            <div
              key={d}
              className={s.monthCell}
              data-other={other || undefined}
              data-over={over === d || undefined}
              data-picked={d === pickedDay || undefined}
              onClick={() => onPickDay(d)}
              onDragOver={(e) => { if (e.dataTransfer.types.includes("text/x-ic-event")) { e.preventDefault(); setOver(d); } }}
              onDragLeave={() => setOver((o) => (o === d ? null : o))}
              onDrop={(e) => { e.preventDefault(); setOver(null); drop(d, e.dataTransfer.getData("text/x-ic-event")); }}
              onDoubleClick={() => onCreate(at(d, 9 * 60, tz), at(d, 9 * 60 + 30, tz))}
            >
              {/* Desktop: Tageszahl öffnet den Tag; Handy: der Tipp wählt den Tag (steigt zur Zelle auf) */}
              <button type="button" className={s.monthNum} data-today={d === todayKey || undefined} onClick={(ev) => { if (isPhone()) return; ev.stopPropagation(); onOpenDay(d); }} aria-label={f.date(noonOf(d, tz))}>
                {f.number(Number(d.slice(8, 10)))}
              </button>
              <span className={s.monthDots} aria-hidden="true">
                {list.slice(0, DOTS).map((e) => <i key={e.id} style={{ background: e.color }} />)}
                {list.length - DOTS > 0 && <span>{t("moreShort", { count: list.length - DOTS })}</span>}
              </span>
              {list.slice(0, MAX).map((e) => (
                <button
                  key={e.id}
                  type="button"
                  draggable
                  onDragStart={(ev) => { ev.dataTransfer.setData("text/x-ic-event", e.id); ev.dataTransfer.effectAllowed = "move"; }}
                  className={s.monthEvent}
                  data-allday={e.isAllDay || undefined}
                  data-selected={e.id === selectedId || undefined}
                  data-cancelled={e.isCancelled || undefined}
                  style={{ ["--ev" as string]: e.color }}
                  onClick={() => onSelect(e)}
                >
                  {!e.isAllDay && <span className={s.monthTime}>{f.time(e.startAt)}</span>}
                  <span className="ic-ellipsis">{e.subject || t("noTitle")}</span>
                </button>
              ))}
              {list.length > MAX && (
                <button type="button" className={s.monthMore} onClick={() => onOpenDay(d)}>{t("moreEvents", { count: list.length - MAX })}</button>
              )}
            </div>
          );
        })}
      </div>
      {/* Handy: Termine des gewählten Tages (am Desktop ausgeblendet) */}
      <section className={s.agenda} aria-labelledby="month-agenda-h">
        <h2 id="month-agenda-h" className={s.agendaTitle}>{pickedTitle}</h2>
        {picked.length === 0 ? <p className={s.agendaEmpty}>{t("noEvents")}</p> : picked.map((e) => (
          <button
            key={e.id}
            type="button"
            className={s.agendaItem}
            data-selected={e.id === selectedId || undefined}
            data-cancelled={e.isCancelled || undefined}
            style={{ ["--ev" as string]: e.color }}
            onClick={() => onSelect(e)}
          >
            <span className={s.agendaTime}>{e.isAllDay ? t("allDayShort") : `${f.time(e.startAt)}–${f.time(e.endAt)}`}</span>
            <span className={`ic-ellipsis ${s.agendaSubject}`}>{e.subject || t("noTitle")}</span>
          </button>
        ))}
      </section>
    </div>
  );
}

function ymd(k: string): [number, number, number] {
  const [y, m, d] = parseKey(k);
  return [y, m - 1, d];
}
