"use client";
// Frei/Gebucht der Teilnehmer für den Tag des Termins (POST /me/calendar/getSchedule, 30-Minuten-Raster).
import { useTranslations } from "next-intl";
import useSWR from "swr";
import { useFormatters } from "@/lib/format";
import { graph } from "@/lib/graph";
import type { EmailAddress } from "@/lib/types";
import { Skeleton } from "@/components/ui/basics";
import { at } from "./dates";
import s from "./Calendar.module.css";

const FROM_H = 7, TO_H = 21, STEP = 30;
const STATES = ["free", "tentative", "busy", "oof", "workingElsewhere"] as const;

interface ScheduleInfo { scheduleId: string; availabilityView: string; error?: { message?: string } }

export function Schedule({ people, names, day, start, end }: { people: string[]; names: EmailAddress[]; day: string; start: Date; end: Date }) {
  const t = useTranslations("calendar");
  const f = useFormatters();
  const tz = f.timeZone;
  const from = at(day, FROM_H * 60, tz), to = at(day, TO_H * 60, tz);
  const key = ["schedule", day, tz, ...people];
  const q = useSWR(key, () =>
    graph<{ value: ScheduleInfo[] }>("/me/calendar/getSchedule", {
      method: "POST",
      body: { schedules: people, startTime: { dateTime: `${day}T${String(FROM_H).padStart(2, "0")}:00:00`, timeZone: tz }, endTime: { dateTime: `${day}T${TO_H}:00:00`, timeZone: tz }, availabilityViewInterval: STEP },
    }), { revalidateOnFocus: false, dedupingInterval: 15000 });
  const cells = ((TO_H - FROM_H) * 60) / STEP;
  const span = to.getTime() - from.getTime();
  const left = Math.max(0, Math.min(1, (start.getTime() - from.getTime()) / span));
  const width = Math.max(0, Math.min(1 - left, (end.getTime() - start.getTime()) / span));
  const nameOf = (addr: string, i: number) => (i === 0 ? t("dialog.scheduleMe") : names.find((n) => n.address === addr)?.name ?? addr);

  return (
    <div className={s.schedule} aria-label={t("dialog.schedule")} role="group">
      <div className={s.scheduleHead}>
        <span className={s.factLabel}>{t("dialog.schedule")}</span>
        <span className={s.legend}>
          {(["busy", "tentative", "oof"] as const).map((k) => <span key={k}><i data-av={STATES.indexOf(k)} />{t(`showAs.${k}`)}</span>)}
        </span>
      </div>
      <div className={s.scheduleGrid}>
        <span />
        <div className={s.scheduleHours} aria-hidden="true">
          {Array.from({ length: TO_H - FROM_H }, (_, i) => <span key={i}>{f.time(at(day, (FROM_H + i) * 60, tz))}</span>)}
        </div>
        {people.map((p, i) => {
          const info = q.data?.value.find((v) => v.scheduleId.toLowerCase() === p.toLowerCase());
          const view = info?.availabilityView ?? "";
          return (
            <div key={p} className={s.scheduleRowWrap}>
              <span className={`${s.scheduleName} ic-ellipsis`} title={p}>{nameOf(p, i)}</span>
              <div className={s.scheduleRow}>
                {!q.data && !q.error ? <Skeleton h={18} /> : info?.error || !view ? (
                  <span className={s.scheduleUnknown}>{t("dialog.scheduleUnknown")}</span>
                ) : (
                  Array.from({ length: cells }, (_, c) => <i key={c} data-av={view[c] ?? "0"} />)
                )}
                <span className={s.scheduleSlot} style={{ insetInlineStart: `${left * 100}%`, width: `${width * 100}%` }} aria-hidden="true" />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
