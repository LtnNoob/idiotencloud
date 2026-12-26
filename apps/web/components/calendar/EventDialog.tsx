"use client";
// Termin anlegen/bearbeiten: Titel, Kalender, ganztägig, Beginn/Ende, Ort, Teilnehmer mit Frei/Gebucht,
// Erinnerung, Anzeigen als, Serie, Beschreibung.
import { Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { ErrorBox } from "@/components/ui/basics";
import { Dialog } from "@/components/ui/overlay";
import { PeoplePicker } from "@/components/ui/PeoplePicker";
import { useFormatters } from "@/lib/format";
import { graph, graphDate, toGraphDateTime } from "@/lib/graph";
import type { EmailAddress, Event } from "@/lib/types";
import type { CalEvent } from "./data";
import { addDays, at, isoWeekday, parseKey, wallOf } from "./dates";
import { htmlToText } from "./EventDetails";
import { Schedule } from "./Schedule";
import s from "./Calendar.module.css";

type Repeat = "none" | "daily" | "weekly" | "monthly" | "yearly";
type RepeatEnd = "noEnd" | "endDate" | "numbered";
const GWD = ["", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const REMINDERS = [-1, 0, 5, 15, 30, 60, 120, 1440, 2880];
const SHOW_AS = ["busy", "tentative", "free", "oof", "workingElsewhere"];

export interface EventDraft { start: Date; end: Date; allDay?: boolean; calendarId?: string; attendees?: EmailAddress[] }

const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
const timeOf = (d: Date, tz: string) => { const w = wallOf(d, tz); return `${pad(w.h)}:${pad(w.mi)}`; };
const toMin = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return (h || 0) * 60 + (m || 0); };
interface Rec { pattern?: { type?: string; interval?: number }; range?: { type?: string; endDate?: string; numberOfOccurrences?: number } }

export function EventDialog({ calendars, draft, event, onClose, onSaved }: {
  calendars: { id: string; name: string; color: string; canEdit?: boolean }[];
  draft?: EventDraft;
  /** bestehender Termin (Vorkommen oder Serie) */
  event?: CalEvent | Event;
  onClose: () => void;
  onSaved: (created: boolean) => void;
}) {
  const t = useTranslations("calendar");
  const tc = useTranslations("common");
  const f = useFormatters();
  const tz = f.timeZone;
  const { user } = useShell();
  const editing = !!event;
  const startAt = event ? ("startAt" in event ? event.startAt : graphDate(event.start)!) : draft!.start;
  const endAt = event ? ("endAt" in event ? event.endAt : graphDate(event.end)!) : draft!.end;
  const initAllDay = event?.isAllDay ?? draft?.allDay ?? false;
  const rec = (event?.recurrence ?? null) as Rec | null;
  const isOccurrence = event?.type === "occurrence" || event?.type === "exception";

  const [subject, setSubject] = useState(event?.subject ?? "");
  const [calendarId, setCalendarId] = useState(draft?.calendarId ?? (event && "calendarId" in event ? event.calendarId : calendars[0]?.id) ?? "");
  const [allDay, setAllDay] = useState(initAllDay);
  const [startDate, setStartDate] = useState(initAllDay && event ? event.start.dateTime.slice(0, 10) : keyOf(startAt, tz));
  const [startTime, setStartTime] = useState(timeOf(startAt, tz));
  const [endDate, setEndDate] = useState(initAllDay && event ? addDays(event.end.dateTime.slice(0, 10), -1) : initAllDay ? keyOf(startAt, tz) : keyOf(endAt, tz));
  const [endTime, setEndTime] = useState(timeOf(endAt, tz));
  const [location, setLocation] = useState(event?.location?.displayName ?? "");
  const [attendees, setAttendees] = useState<EmailAddress[]>(() => event ? (event.attendees ?? []).map((a) => ({ name: a.emailAddress.name ?? a.emailAddress.address, address: a.emailAddress.address })) : draft?.attendees ?? []);
  const [reminder, setReminder] = useState(event ? (event.isReminderOn ? event.reminderMinutesBeforeStart ?? 15 : -1) : 15);
  const [showAs, setShowAs] = useState(event?.showAs ?? "busy");
  const [repeat, setRepeat] = useState<Repeat>(() => {
    const ty = rec?.pattern?.type ?? "";
    return ty === "daily" ? "daily" : ty === "weekly" ? "weekly" : ty.endsWith("Monthly") ? "monthly" : ty.endsWith("Yearly") ? "yearly" : "none";
  });
  const [interval, setIntervalN] = useState(rec?.pattern?.interval ?? 1);
  const [repeatEnd, setRepeatEnd] = useState<RepeatEnd>((rec?.range?.type as RepeatEnd) ?? "noEnd");
  const [repeatUntil, setRepeatUntil] = useState(rec?.range?.endDate && rec.range.endDate !== "0001-01-01" ? rec.range.endDate : addDays(keyOf(startAt, tz), 28));
  const [repeatCount, setRepeatCount] = useState(rec?.range?.numberOfOccurrences || 10);
  const [body, setBody] = useState(() => (event?.body?.content ? (event.body.contentType === "html" ? htmlToText(event.body.content) : event.body.content) : ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // Ende mitziehen, wenn der Beginn verschoben wird (Dauer bleibt)
  const [dur, setDur] = useState(Math.max(15, Math.round((endAt.getTime() - startAt.getTime()) / 60000)));
  const start = allDay ? at(startDate, 0, tz) : at(startDate, toMin(startTime), tz);
  const end = allDay ? at(addDays(endDate, 1), 0, tz) : at(endDate, toMin(endTime), tz);
  const invalid = end.getTime() <= start.getTime() || (allDay && endDate < startDate);
  useEffect(() => {
    if (!invalid) setDur(Math.round((end.getTime() - start.getTime()) / 60000));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endDate, endTime]);
  const moveStart = (d: string, tm: string) => {
    setStartDate(d);
    setStartTime(tm);
    const ns = at(d, toMin(tm), tz);
    const ne = new Date(ns.getTime() + dur * 60000);
    setEndDate(keyOf(ne, tz));
    setEndTime(timeOf(ne, tz));
  };

  const editable = calendars.filter((c) => c.canEdit !== false);
  const canRepeat = !isOccurrence;

  const recurrence = useMemo(() => {
    if (repeat === "none") return null;
    const [, m, d] = parseKey(startDate);
    const pattern =
      repeat === "daily" ? { type: "daily", interval } :
      repeat === "weekly" ? { type: "weekly", interval, daysOfWeek: [GWD[isoWeekday(startDate)]], firstDayOfWeek: GWD[f.week.firstDay] } :
      repeat === "monthly" ? { type: "absoluteMonthly", interval, dayOfMonth: d } :
      { type: "absoluteYearly", interval, dayOfMonth: d, month: m };
    const range =
      repeatEnd === "endDate" ? { type: "endDate", startDate, endDate: repeatUntil, recurrenceTimeZone: tz } :
      repeatEnd === "numbered" ? { type: "numbered", startDate, numberOfOccurrences: repeatCount, recurrenceTimeZone: tz } :
      { type: "noEnd", startDate, recurrenceTimeZone: tz };
    return { pattern, range };
  }, [repeat, interval, repeatEnd, repeatUntil, repeatCount, startDate, tz, f.week.firstDay]);

  async function save() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    const prev = new Map((event?.attendees ?? []).map((a) => [a.emailAddress.address.toLowerCase(), a]));
    const payload: Record<string, unknown> = {
      subject: subject.trim(),
      isAllDay: allDay,
      start: allDay ? { dateTime: `${startDate}T00:00:00`, timeZone: tz } : toGraphDateTime(start, tz),
      end: allDay ? { dateTime: `${addDays(endDate, 1)}T00:00:00`, timeZone: tz } : toGraphDateTime(end, tz),
      location: { displayName: location.trim() },
      body: { contentType: "text", content: body },
      isReminderOn: reminder >= 0,
      ...(reminder >= 0 ? { reminderMinutesBeforeStart: reminder } : {}),
      showAs,
      attendees: attendees.map((a) => {
        const old = prev.get(a.address.toLowerCase());
        return { type: old?.type ?? "required", emailAddress: { name: a.name, address: a.address }, ...(old?.status ? { status: old.status } : {}) };
      }),
    };
    if (canRepeat && (repeat !== "none" || rec)) payload.recurrence = recurrence;
    try {
      if (event) await graph(`/me/events/${encodeURIComponent(event.id)}`, { method: "PATCH", body: payload });
      else await graph(`/me/calendars/${encodeURIComponent(calendarId)}/events`, { method: "POST", body: payload });
      onSaved(!event);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  // Terminvorschläge wie Outlook (POST /me/findMeetingTimes aus Frei/Gebucht der Teilnehmer)
  type Slot = { start: Date; end: Date; confidence: number };
  const [sugg, setSugg] = useState<Slot[] | null>(null);
  const [suggBusy, setSuggBusy] = useState(false);
  const [suggErr, setSuggErr] = useState<unknown>(null);
  async function suggest() {
    setSuggBusy(true);
    setSuggErr(null);
    try {
      const now = new Date(Math.ceil(Date.now() / 1800000) * 1800000);
      const dayStart = at(startDate, 0, tz);
      const from = dayStart.getTime() > now.getTime() ? dayStart : now;
      const to = new Date(at(keyOf(from, tz), 0, tz).getTime() + 7 * 86400000);
      type Dt = { dateTime: string; timeZone: string };
      const r = await graph<{ meetingTimeSuggestions?: { confidence: number; meetingTimeSlot: { start: Dt; end: Dt } }[] }>("/me/findMeetingTimes", {
        method: "POST",
        utc: false,
        body: {
          attendees: attendees.map((a) => ({ type: "required", emailAddress: { name: a.name, address: a.address } })),
          timeConstraint: { activityDomain: "work", timeSlots: [{ start: toGraphDateTime(from, tz), end: toGraphDateTime(to, tz) }] },
          meetingDuration: `PT${dur}M`,
          maxCandidates: 6,
        },
      });
      // Antwort in der Zone der Anfrage (Wandzeit)
      const wall = (v: Dt) => at(v.dateTime.slice(0, 10), toMin(v.dateTime.slice(11, 16)), tz);
      setSugg((r.meetingTimeSuggestions ?? []).map((x) => ({ start: wall(x.meetingTimeSlot.start), end: wall(x.meetingTimeSlot.end), confidence: x.confidence })));
    } catch (e) {
      setSuggErr(e);
    } finally {
      setSuggBusy(false);
    }
  }
  const pick = (x: Slot) => {
    setAllDay(false);
    setStartDate(keyOf(x.start, tz));
    setStartTime(timeOf(x.start, tz));
    setEndDate(keyOf(x.end, tz));
    setEndTime(timeOf(x.end, tz));
    setSugg(null);
  };
  const slotLabel = (x: Slot) => `${new Intl.DateTimeFormat(f.locale, { weekday: "short", day: "numeric", month: "short", timeZone: tz }).format(x.start)} ${f.time(x.start)}–${f.time(x.end)}`;

  const reminderLabel = (m: number) => (m < 0 ? t("dialog.reminderNone") : m >= 1440 && m % 1440 === 0 ? t("dialog.reminderDays", { count: m / 1440 }) : m >= 60 && m % 60 === 0 ? t("dialog.reminderHours", { count: m / 60 }) : t("dialog.reminderMinutes", { count: m }));
  const scheduleFor = useMemo(() => [user.email, ...attendees.map((a) => a.address)].filter(Boolean), [user.email, attendees]);

  return (
    <Dialog
      title={editing ? t("dialog.editTitle") : t("dialog.newTitle")}
      onClose={onClose}
      width={720}
      footer={<>
        {attendees.length > 0 && <span className="ic-hint" style={{ marginInlineEnd: "auto", alignSelf: "center" }}>{t("dialog.inviteHint")}</span>}
        <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
        <button type="button" className="ic-btn ic-btn-primary" onClick={save} disabled={busy || invalid}>{busy ? tc("saving") : editing ? tc("save") : t("dialog.create")}</button>
      </>}
    >
      <form className={s.form} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="ic-field">
          <label htmlFor="ev-subject">{t("dialog.subject")}</label>
          <input id="ev-subject" data-autofocus className="ic-input" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={t("dialog.subjectPlaceholder")} />
        </div>
        {!editing && editable.length > 1 && (
          <div className="ic-field">
            <label htmlFor="ev-cal">{t("dialog.calendar")}</label>
            <select id="ev-cal" className="ic-select" value={calendarId} onChange={(e) => setCalendarId(e.target.value)}>
              {editable.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}
        <label className="ic-check"><input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />{t("allDay")}</label>
        <div className={s.formRow}>
          <div className="ic-field">
            <label htmlFor="ev-sd">{t("dialog.start")}</label>
            <div className={s.dt}>
              <input id="ev-sd" type="date" className="ic-input" value={startDate} onChange={(e) => e.target.value && moveStart(e.target.value, startTime)} />
              {!allDay && <input type="time" aria-label={t("dialog.startTime")} className="ic-input" step={300} value={startTime} onChange={(e) => e.target.value && moveStart(startDate, e.target.value)} />}
            </div>
          </div>
          <div className="ic-field">
            <label htmlFor="ev-ed">{t("dialog.end")}</label>
            <div className={s.dt}>
              <input id="ev-ed" type="date" className="ic-input" value={endDate} min={startDate} onChange={(e) => e.target.value && setEndDate(e.target.value)} aria-invalid={invalid || undefined} />
              {!allDay && <input type="time" aria-label={t("dialog.endTime")} className="ic-input" step={300} value={endTime} onChange={(e) => e.target.value && setEndTime(e.target.value)} aria-invalid={invalid || undefined} />}
            </div>
          </div>
        </div>
        {invalid && <span className="ic-hint" style={{ color: "hsl(var(--danger))" }} role="alert">{t("dialog.endBeforeStart")}</span>}
        <div className="ic-field">
          <label htmlFor="ev-loc">{t("dialog.location")}</label>
          <input id="ev-loc" className="ic-input" value={location} onChange={(e) => setLocation(e.target.value)} placeholder={t("dialog.locationPlaceholder")} />
        </div>
        <div className="ic-field">
          <span className="ic-field-label">{t("dialog.attendees")}</span>
          <PeoplePicker value={attendees} onChange={setAttendees} label={t("dialog.attendees")} placeholder={t("dialog.attendeesPlaceholder")} />
        </div>
        {!allDay && scheduleFor.length > 1 && <Schedule people={scheduleFor} names={attendees} day={startDate} start={start} end={end} />}
        {attendees.length > 0 && (
          <div className={s.suggest}>
            <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={suggest} disabled={suggBusy}><Sparkles size={14} aria-hidden="true" />{t("dialog.suggest")}</button>
            {suggErr ? <ErrorBox error={suggErr} /> : null}
            {sugg && (sugg.length ? (
              <div role="group" aria-label={t("dialog.suggestTitle")} className={s.suggestList}>
                <span className="ic-label">{t("dialog.suggestTitle")}</span>
                {sugg.map((x) => (
                  <button key={x.start.toISOString()} type="button" className={s.suggestChip} onClick={() => pick(x)} aria-label={t("dialog.suggestPick", { when: slotLabel(x) })} title={x.confidence < 100 ? t("dialog.suggestUnknown") : undefined}>
                    {slotLabel(x)}{x.confidence < 100 ? " ?" : ""}
                  </button>
                ))}
              </div>
            ) : <span className="ic-hint">{t("dialog.suggestNone")}</span>)}
          </div>
        )}
        <div className={s.formRow}>
          <div className="ic-field">
            <label htmlFor="ev-rem">{t("dialog.reminder")}</label>
            <select id="ev-rem" className="ic-select" value={reminder} onChange={(e) => setReminder(Number(e.target.value))}>
              {REMINDERS.map((m) => <option key={m} value={m}>{reminderLabel(m)}</option>)}
            </select>
          </div>
          <div className="ic-field">
            <label htmlFor="ev-show">{t("dialog.showAs")}</label>
            <select id="ev-show" className="ic-select" value={showAs} onChange={(e) => setShowAs(e.target.value)}>
              {SHOW_AS.map((v) => <option key={v} value={v}>{t(`showAs.${v}`)}</option>)}
            </select>
          </div>
        </div>
        {canRepeat && (
          <div className={s.formRow}>
            <div className="ic-field">
              <label htmlFor="ev-rep">{t("dialog.repeat")}</label>
              <select id="ev-rep" className="ic-select" value={repeat} onChange={(e) => setRepeat(e.target.value as Repeat)}>
                {(["none", "daily", "weekly", "monthly", "yearly"] as Repeat[]).map((r) => <option key={r} value={r}>{t(`repeat.${r}`)}</option>)}
              </select>
            </div>
            {repeat !== "none" && (
              <div className="ic-field">
                <label htmlFor="ev-int">{t("dialog.interval")}</label>
                <input id="ev-int" type="number" min={1} max={99} className="ic-input" value={interval} onChange={(e) => setIntervalN(Math.max(1, Number(e.target.value) || 1))} />
              </div>
            )}
          </div>
        )}
        {canRepeat && repeat !== "none" && (
          <div className={s.formRow}>
            <div className="ic-field">
              <label htmlFor="ev-rend">{t("dialog.repeatEnd")}</label>
              <select id="ev-rend" className="ic-select" value={repeatEnd} onChange={(e) => setRepeatEnd(e.target.value as RepeatEnd)}>
                <option value="noEnd">{t("dialog.repeatEndNever")}</option>
                <option value="endDate">{t("dialog.repeatEndDate")}</option>
                <option value="numbered">{t("dialog.repeatEndCount")}</option>
              </select>
            </div>
            {repeatEnd === "endDate" && (
              <div className="ic-field">
                <label htmlFor="ev-runtil">{t("dialog.repeatUntil")}</label>
                <input id="ev-runtil" type="date" className="ic-input" min={startDate} value={repeatUntil} onChange={(e) => e.target.value && setRepeatUntil(e.target.value)} />
              </div>
            )}
            {repeatEnd === "numbered" && (
              <div className="ic-field">
                <label htmlFor="ev-rcount">{t("dialog.repeatCount")}</label>
                <input id="ev-rcount" type="number" min={1} max={999} className="ic-input" value={repeatCount} onChange={(e) => setRepeatCount(Math.max(1, Number(e.target.value) || 1))} />
              </div>
            )}
          </div>
        )}
        <div className="ic-field">
          <label htmlFor="ev-body">{t("dialog.body")}</label>
          <textarea id="ev-body" className="ic-textarea" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
        </div>
        {error ? <ErrorBox error={error} /> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
