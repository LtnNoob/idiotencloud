"use client";
// Zeitraster (Tag/Arbeitswoche/Woche): Spalten je Tag, Termine nach Uhrzeit, Ziehen zum Anlegen,
// Verschieben und Ändern der Dauer. Funktioniert in LTR und RTL (Spalte unter dem Zeiger über data-day).
import { Repeat } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatters } from "@/lib/format";
import type { CalEvent } from "./data";
import { at, minutesInDay, noonOf, startOfKey, addDays } from "./dates";
import { layoutDay } from "./layout";
import s from "./Calendar.module.css";

export const HOUR_PX = 56;
const SNAP = 15;

interface Drag {
  kind: "create" | "move" | "resize";
  ev?: CalEvent;
  day: string;
  startMin: number;
  curDay: string;
  curMin: number;
  offset: number;
  x: number;
  y: number;
  moved: boolean;
}

function snap(m: number) {
  return Math.max(0, Math.min(24 * 60, Math.round(m / SNAP) * SNAP));
}

export function TimeGrid({ days, events, selectedId, todayKey, onSelect, onCreate, onMove }: {
  days: string[];
  events: CalEvent[];
  selectedId?: string;
  todayKey: string;
  onSelect: (e: CalEvent) => void;
  onCreate: (start: Date, end: Date, allDay?: boolean) => void;
  onMove: (e: CalEvent, start: Date, end: Date) => void;
}) {
  const t = useTranslations("calendar");
  const f = useFormatters();
  const tz = f.timeZone;
  const scroller = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;

  const timed = events.filter((e) => !e.isAllDay);
  const allDay = events.filter((e) => e.isAllDay);

  const perDay = useMemo(() => {
    const m = new Map<string, ReturnType<typeof layoutDay<CalEvent>>>();
    for (const d of days) {
      const dayStart = startOfKey(d, tz).getTime();
      const dayEnd = startOfKey(addDays(d, 1), tz).getTime();
      const items = timed
        .filter((e) => e.startAt.getTime() < dayEnd && e.endAt.getTime() > dayStart)
        .map((e) => ({ item: e, start: minutesInDay(e.startAt, d, tz), end: minutesInDay(e.endAt, d, tz) }));
      m.set(d, layoutDay(items));
    }
    return m;
  }, [days, timed, tz]);

  // Erste Ansicht: ab 07:00 bzw. dem frühesten Termin
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let first = 8 * 60;
    for (const slots of perDay.values()) for (const sl of slots) first = Math.min(first, sl.start);
    el.scrollTop = Math.max(0, (first / 60) * HOUR_PX - 8);
    // nur beim Wechsel der Tage
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days.join(",")]);

  const minuteAt = (clientY: number, col: Element) => {
    const r = col.getBoundingClientRect();
    return ((clientY - r.top) / HOUR_PX) * 60;
  };
  const colAt = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-day]");

  function down(e: React.PointerEvent, kind: Drag["kind"], ev?: CalEvent) {
    if (e.button !== 0) return;
    const col = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-day]");
    if (!col) return;
    const day = col.dataset.day!;
    const m = minuteAt(e.clientY, col);
    const evStart = ev ? minutesInDay(ev.startAt, day, tz) : 0;
    const d: Drag = { kind, ev, day, startMin: kind === "create" ? snap(m - 7) : evStart, curDay: day, curMin: snap(m), offset: ev ? m - evStart : 0, x: e.clientX, y: e.clientY, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.stopPropagation();
    setDrag(d);
  }
  function move(e: React.PointerEvent) {
    const d = dragRef.current;
    if (!d) return;
    const col = colAt(e.clientX, e.clientY);
    const moved = d.moved || Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 4;
    const curDay = d.kind === "move" ? (col?.dataset.day ?? d.curDay) : d.day;
    const ref = document.querySelector(`[data-day="${curDay}"]`) ?? col;
    if (!ref) return;
    setDrag({ ...d, moved, curDay, curMin: snap(minuteAt(e.clientY, ref)) });
  }
  function up() {
    const d = dragRef.current;
    setDrag(null);
    if (!d) return;
    if (d.kind === "create") {
      if (!d.moved) return;
      const a = Math.min(d.startMin, d.curMin), b = Math.max(d.startMin, d.curMin);
      onCreate(at(d.day, a, tz), at(d.day, Math.max(b, a + SNAP), tz));
      return;
    }
    const ev = d.ev!;
    if (!d.moved) { onSelect(ev); return; }
    const dur = ev.endAt.getTime() - ev.startAt.getTime();
    if (d.kind === "move") {
      const start = at(d.curDay, snap(d.curMin - d.offset), tz);
      onMove(ev, start, new Date(start.getTime() + dur));
    } else {
      const startMin = minutesInDay(ev.startAt, d.day, tz);
      const end = at(d.day, Math.max(startMin + SNAP, d.curMin), tz);
      onMove(ev, ev.startAt, end);
    }
  }

  const preview = (day: string): { top: number; height: number; label: string } | null => {
    if (!drag || !drag.moved) return null;
    if (drag.kind === "create" && drag.day === day) {
      const a = Math.min(drag.startMin, drag.curMin), b = Math.max(drag.startMin, drag.curMin, a + SNAP);
      return { top: a, height: b - a, label: `${f.time(at(day, a, tz))}–${f.time(at(day, b, tz))}` };
    }
    if (drag.kind === "move" && drag.curDay === day && drag.ev) {
      const dur = (drag.ev.endAt.getTime() - drag.ev.startAt.getTime()) / 60000;
      const a = snap(drag.curMin - drag.offset);
      return { top: a, height: Math.max(SNAP, dur), label: drag.ev.subject || t("noTitle") };
    }
    if (drag.kind === "resize" && drag.day === day && drag.ev) {
      const a = minutesInDay(drag.ev.startAt, day, tz);
      return { top: a, height: Math.max(SNAP, drag.curMin - a), label: `${f.time(drag.ev.startAt)}–${f.time(at(day, Math.max(a + SNAP, drag.curMin), tz))}` };
    }
    return null;
  };

  const cols = `56px repeat(${days.length}, minmax(0, 1fr))`;
  const nowMin = minutesInDay(f.now, todayKey, tz);

  return (
    <div className={s.grid}>
      <div className={s.gridHead} style={{ gridTemplateColumns: cols }} data-days={days.length}>
        <span />
        {days.map((d) => {
          const noon = noonOf(d, tz);
          const isToday = d === todayKey;
          return (
            <div key={d} className={s.dayHead} aria-current={isToday ? "date" : undefined}>
              <span className={s.dayNum} data-today={isToday || undefined}>{f.number(Number(d.slice(8, 10)))}</span>
              <span className={s.dayName}>{f.weekday(noon, "long")}</span>
            </div>
          );
        })}
      </div>
      {allDay.length > 0 && (
        <div className={s.allDayRow} style={{ gridTemplateColumns: cols }}>
          <span className={s.allDayLabel}>{t("allDayShort")}</span>
          {days.map((d) => (
            <div key={d} className={s.allDayCell}>
              {allDay.filter((e) => e.dayStart! <= d && (e.dayEnd! > d || e.dayEnd === e.dayStart && e.dayStart === d)).map((e) => (
                <button key={e.id} type="button" className={s.chip} data-selected={e.id === selectedId || undefined} style={{ ["--ev" as string]: e.color }} onClick={() => onSelect(e)}>
                  <span className="ic-ellipsis">{e.subject || t("noTitle")}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
      <div ref={scroller} className={s.gridScroll}>
        <div className={s.gridBody} style={{ gridTemplateColumns: cols }}>
          <div className={s.hours} aria-hidden="true">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} style={{ height: HOUR_PX }}>{h === 0 ? "" : f.time(at(days[0], h * 60, tz))}</span>
            ))}
          </div>
          {days.map((d) => {
            const pv = preview(d);
            return (
              <div
                key={d}
                data-day={d}
                className={s.col}
                style={{ height: HOUR_PX * 24 }}
                onPointerDown={(e) => down(e, "create")}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={() => setDrag(null)}
                onDoubleClick={(e) => {
                  const m = snap(minuteAt(e.clientY, e.currentTarget) - 15);
                  onCreate(at(d, m, tz), at(d, m + 30, tz));
                }}
              >
                {d === todayKey && <span className={s.nowLine} style={{ top: (nowMin / 60) * HOUR_PX }} aria-hidden="true" />}
                {(perDay.get(d) ?? []).map(({ item: e, start, end, col, cols: n }) => {
                  const dragging = drag?.moved && drag.ev?.id === e.id;
                  const occ = e.type === "occurrence" || e.type === "exception";
                  return (
                    <div
                      key={`${e.id}-${d}`}
                      role="button"
                      tabIndex={0}
                      aria-pressed={e.id === selectedId}
                      aria-label={`${e.subject || t("noTitle")}, ${f.time(e.startAt)}–${f.time(e.endAt)}${e.location?.displayName ? `, ${e.location.displayName}` : ""}`}
                      className={s.event}
                      data-selected={e.id === selectedId || undefined}
                      data-cancelled={e.isCancelled || undefined}
                      data-ghost={dragging || undefined}
                      data-response={e.responseStatus?.response}
                      style={{
                        ["--ev" as string]: e.color,
                        top: (start / 60) * HOUR_PX + 1,
                        height: Math.max(20, ((end - start) / 60) * HOUR_PX - 2),
                        insetInlineStart: `calc(${(col / n) * 100}% + 4px)`,
                        width: `calc(${100 / n}% - 8px)`,
                      }}
                      onPointerDown={(ev) => down(ev, "move", e)}
                      onPointerMove={move}
                      onPointerUp={up}
                      onKeyDown={(ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); onSelect(e); } }}
                    >
                      <span className={s.evTitle}>{occ && <Repeat className={s.evSeries} aria-hidden="true" />}{e.subject || t("noTitle")}</span>
                      {end - start >= 45 && <span className={s.evMeta}>{[`${f.time(e.startAt)}–${f.time(e.endAt)}`, e.location?.displayName].filter(Boolean).join(" · ")}</span>}
                      <span className={s.resize} aria-hidden="true" onPointerDown={(ev) => down(ev, "resize", e)} onPointerMove={move} onPointerUp={up} />
                    </div>
                  );
                })}
                {pv && (
                  <div className={s.preview} style={{ top: (pv.top / 60) * HOUR_PX + 1, height: Math.max(18, (pv.height / 60) * HOUR_PX - 2) }} aria-hidden="true">
                    {pv.label}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
