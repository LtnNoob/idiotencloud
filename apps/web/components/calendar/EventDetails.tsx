"use client";
// Detailspalte rechts (Entwurf Calendar): Zeit, Ort, Beitreten, Antwort, Teilnehmer, Text, Bearbeiten/Absagen.
import { Clock, MapPin, Repeat, Video, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { Avatar } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import type { CalEvent } from "./data";
import { addDays, noonOf } from "./dates";
import s from "./Calendar.module.css";

export function htmlToText(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "</p>\n"), "text/html");
  return (doc.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

export function useEventTime() {
  const f = useFormatters();
  return (e: CalEvent) => {
    if (e.isAllDay) {
      const last = addDays(e.dayEnd!, -1);
      const a = noonOf(e.dayStart!, f.timeZone);
      const b = noonOf(last < e.dayStart! ? e.dayStart! : last, f.timeZone);
      const fmt = new Intl.DateTimeFormat(f.locale, { weekday: "short", day: "numeric", month: "short", timeZone: f.timeZone });
      return last <= e.dayStart! ? fmt.format(a) : fmt.formatRange(a, b);
    }
    const day = new Intl.DateTimeFormat(f.locale, { weekday: "short", day: "numeric", month: "short", timeZone: f.timeZone });
    const time = new Intl.DateTimeFormat(f.locale, { hour: "numeric", minute: "2-digit", timeZone: f.timeZone });
    if (f.isToday(e.startAt) || dayOf(e.startAt, f.timeZone) === dayOf(e.endAt, f.timeZone)) return `${day.format(e.startAt)} · ${time.formatRange(e.startAt, e.endAt)}`;
    return new Intl.DateTimeFormat(f.locale, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: f.timeZone }).formatRange(e.startAt, e.endAt);
  };
}
const dayOf = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);

const RESP_CLASS: Record<string, string> = { accepted: s.respOk, organizer: s.respOk, tentativelyAccepted: s.respMaybe, declined: s.respNo };

export function EventDetails({ event, onClose, onEdit, onDelete, onCancel, onRespond, busy }: {
  event: CalEvent;
  onClose: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onCancel: () => void;
  onRespond: (kind: "accept" | "tentativelyAccept" | "decline") => void;
  busy?: boolean;
}) {
  const t = useTranslations("calendar");
  const { user } = useShell();
  const when = useEventTime();
  const me = user.email.toLowerCase();
  const organizer = event.organizer?.emailAddress;
  const amOrganizer = event.isOrganizer || !organizer || organizer.address.toLowerCase() === me;
  const attendees = useMemo(() => {
    const list = (event.attendees ?? []).filter((a) => a.emailAddress.address.toLowerCase() !== organizer?.address.toLowerCase());
    return [
      ...(organizer && (event.attendees?.length ?? 0) > 0 ? [{ name: organizer.name || organizer.address, address: organizer.address, response: "organizer" }] : []),
      ...list.map((a) => ({ name: a.emailAddress.name || a.emailAddress.address, address: a.emailAddress.address, response: a.status?.response ?? "none" })),
    ];
  }, [event, organizer]);
  const accepted = attendees.filter((a) => a.response === "accepted" || a.response === "organizer").length;
  const text = event.body?.content ? (event.body.contentType === "html" ? htmlToText(event.body.content) : event.body.content.trim()) : "";
  const myResponse = event.responseStatus?.response ?? "none";
  const recurring = event.type === "occurrence" || event.type === "exception" || event.type === "seriesMaster";

  return (
    <aside className={s.details} aria-label={t("details")}>
      <div className={s.detailsHead}>
        <h2 className={s.detailsTitle}>{event.subject || t("noTitle")}</h2>
        <button type="button" className={`ic-iconbtn ${s.detailsClose}`} aria-label={t("closeDetails")} onClick={onClose}><X /></button>
      </div>
      {event.isCancelled && <span className="ic-badge ic-badge-danger" style={{ alignSelf: "flex-start" }}>{t("cancelledBadge")}</span>}
      <div className={s.facts}>
        <span><Clock aria-hidden="true" />{when(event)}{event.isAllDay ? ` · ${t("allDayShort")}` : ""}</span>
        {event.location?.displayName && <span><MapPin aria-hidden="true" />{event.location.displayName}</span>}
        {recurring && <span><Repeat aria-hidden="true" />{t("recurring")}</span>}
      </div>
      {event.onlineMeetingUrl && (
        <a className="ic-btn ic-btn-primary" style={{ minHeight: 38 }} href={event.onlineMeetingUrl} target="_blank" rel="noopener noreferrer"><Video />{t("joinMeeting")}</a>
      )}
      {!amOrganizer && (
        <div className={s.respond}>
          <span className={s.factLabel}>{t("yourResponse")}</span>
          <div className="ic-seg" role="radiogroup" aria-label={t("yourResponse")}>
            {(["accept", "tentativelyAccept", "decline"] as const).map((k) => {
              const on = (k === "accept" && myResponse === "accepted") || (k === "tentativelyAccept" && myResponse === "tentativelyAccepted") || (k === "decline" && myResponse === "declined");
              return <button key={k} type="button" role="radio" aria-checked={on} aria-pressed={on} disabled={busy} onClick={() => onRespond(k)}>{t(`respond.${k}`)}</button>;
            })}
          </div>
        </div>
      )}
      {attendees.length > 0 && (
        <div className={s.attendees}>
          <span className={s.factLabel}>{t("attendeesCount", { count: attendees.length, accepted })}</span>
          {attendees.map((a) => (
            <div key={a.address} className={s.attendee}>
              <Avatar name={a.name} email={a.address} size={26} />
              <span className="ic-ellipsis" style={{ flex: 1 }} title={a.address}>{a.response === "organizer" ? t("organizerName", { name: a.name }) : a.name}</span>
              <span className={`${s.resp} ${RESP_CLASS[a.response] ?? ""}`}>{t(`response.${a.response in RESP_LABEL ? a.response : "none"}`)}</span>
            </div>
          ))}
        </div>
      )}
      {text && <div className={s.bodyText}>{text}</div>}
      <div className={s.detailsActions}>
        <button type="button" className="ic-btn ic-btn-secondary" onClick={onEdit} disabled={busy}>{t("edit")}</button>
        {amOrganizer && (event.attendees?.length ?? 0) > 0 && !event.isCancelled ? (
          <button type="button" className="ic-btn ic-btn-danger" onClick={onCancel} disabled={busy}>{t("cancelEvent")}</button>
        ) : (
          <button type="button" className="ic-btn ic-btn-danger" onClick={onDelete} disabled={busy}>{amOrganizer ? t("deleteEvent") : t("removeEvent")}</button>
        )}
      </div>
    </aside>
  );
}

const RESP_LABEL = { accepted: 1, tentativelyAccepted: 1, declined: 1, none: 1, notResponded: 1, organizer: 1 };
