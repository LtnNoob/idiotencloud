"use client";
// Einladung direkt in der Mail beantworten: text/calendar-Anhang lesen, Termin über iCalUId suchen.
import { CalendarCheck, CalendarClock, CalendarX, Check, HelpCircle, MapPin, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import useSWR from "swr";
import { useToast } from "@/components/ui/overlay";
import { dayKey, useFormatters } from "@/lib/format";
import { graph, graphDate, revalidate, type Page } from "@/lib/graph";
import type { Event } from "@/lib/types";
import { parseInvite } from "./ics";
import { attachmentUrl } from "./useMail";
import s from "./Mail.module.css";

export function Invitation({ messageId, attachmentId, base }: { messageId: string; attachmentId: string; base?: string }) {
  const t = useTranslations("mail.invite");
  const f = useFormatters();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const ics = useSWR(`ics:${base ?? ""}:${messageId}:${attachmentId}`, async () => {
    const res = await fetch(attachmentUrl(messageId, attachmentId, base), { credentials: "same-origin" });
    if (!res.ok) throw new Error(String(res.status));
    return parseInvite(await res.text()) ?? null;
  });
  const inv = ics.data;
  // Einladung in einem weiteren Konto: Zusage über den eigenen Kalender ginge von der eigenen Adresse – nur anzeigen
  const foreign = !!base && base !== "/me";
  const ev = useSWR(inv?.uid && !foreign ? `/me/events?$filter=iCalUId eq '${inv.uid.replace(/'/g, "''")}'&$top=1` : null, (p: string) => graph<Page<Event>>(p));
  if (!inv) return null;
  const event = ev.data?.value?.[0];
  const start = event ? graphDate(event.start) : inv.start;
  const end = event ? graphDate(event.end) : inv.end;
  const allDay = event ? !!event.isAllDay : inv.allDay;
  const response = event?.responseStatus?.response;
  const method = inv.method;

  async function respond(kind: "accept" | "tentativelyAccept" | "decline") {
    if (!event) return;
    setBusy(kind);
    try {
      await graph(`/me/events/${encodeURIComponent(event.id)}/${kind}`, { method: "POST", body: { sendResponse: true } });
      toast("success", t(`done.${kind}`));
      await ev.mutate();
      void revalidate("/me/calendarView");
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const when = start
    ? allDay
      ? f.date(start)
      : `${f.dateTime(start)}${end ? ` – ${dayKey(end, f.timeZone) === dayKey(start, f.timeZone) ? f.time(end) : f.dateTime(end)}` : ""}`
    : "";
  const Icon = method === "CANCEL" ? CalendarX : method === "REPLY" ? CalendarCheck : CalendarClock;
  return (
    <section className={s.invite} aria-label={t("label")}>
      <div className={s.inviteIcon} aria-hidden="true"><Icon /></div>
      <div className={s.inviteBody}>
        <span className="ic-label">{t(`method.${method === "CANCEL" ? "cancel" : method === "REPLY" ? "reply" : "request"}`)}</span>
        <strong className={s.inviteTitle}>{event?.subject || inv.summary}</strong>
        {when && <span className={s.inviteMeta}>{when}</span>}
        {(event?.location?.displayName || inv.location) && <span className={s.inviteMeta}><MapPin size={14} aria-hidden="true" />{event?.location?.displayName || inv.location}</span>}
        {inv.organizer && <span className="ic-label">{t("organizer", { name: inv.organizer.name || inv.organizer.address })}</span>}
        {method === "REQUEST" && foreign && <span className="ic-hint">{t("externalAccount")}</span>}
        {method === "REQUEST" && !foreign && (
          event ? (
            event.isOrganizer ? <span className="ic-hint">{t("youOrganize")}</span> : (
              <>
                {response && response !== "none" && response !== "notResponded" && (
                  <span className={`ic-badge ${response === "accepted" ? "ic-badge-success" : response === "declined" ? "ic-badge-danger" : "ic-badge-warning"}`}>{t(`status.${response === "accepted" ? "accepted" : response === "declined" ? "declined" : "tentative"}`)}</span>
                )}
                <div className={s.inviteActions}>
                  <button type="button" className="ic-btn ic-btn-primary" disabled={!!busy} aria-pressed={response === "accepted"} onClick={() => respond("accept")}><Check />{t("accept")}</button>
                  <button type="button" className="ic-btn ic-btn-secondary" disabled={!!busy} aria-pressed={response === "tentativelyAccepted"} onClick={() => respond("tentativelyAccept")}><HelpCircle />{t("tentative")}</button>
                  <button type="button" className="ic-btn ic-btn-secondary" disabled={!!busy} aria-pressed={response === "declined"} onClick={() => respond("decline")}><X />{t("decline")}</button>
                  <Link className="ic-btn ic-btn-ghost" href={`/calendar?event=${encodeURIComponent(event.id)}`}>{t("openCalendar")}</Link>
                </div>
              </>
            )
          ) : ev.isLoading ? null : <span className="ic-hint">{t("notInCalendar")}</span>
        )}
      </div>
    </section>
  );
}
