"use client";
// Mini-Monat in der linken Spalte: Monat blättern, Tag wählen, sichtbaren Zeitraum hervorheben.
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useFormatters } from "@/lib/format";
import { addMonths, noonOf, parseKey, visibleDays } from "./dates";
import s from "./Calendar.module.css";

export function MiniMonth({ anchor, selected, todayKey, onPick }: { anchor: string; selected: string[]; todayKey: string; onPick: (d: string) => void }) {
  const t = useTranslations("calendar");
  const f = useFormatters();
  const [month, setMonth] = useState(anchor);
  useEffect(() => setMonth(anchor), [anchor]);
  const days = visibleDays("month", month, f.week);
  const m = parseKey(month)[1];
  const title = f.locale ? new Intl.DateTimeFormat(f.locale, { month: "long", year: "numeric", timeZone: f.timeZone }).format(noonOf(month, f.timeZone)) : "";
  const sel = new Set(selected);
  // kurze Wochentagsnamen; wo die Sprache keine kurzen hat (z. B. Arabisch), die schmale Form
  const wd = (d: Date) => { const short = f.weekday(d, "short"); return short.length <= 3 ? short : new Intl.DateTimeFormat(f.locale, { weekday: "narrow", timeZone: f.timeZone }).format(d); };
  return (
    <section className={s.mini} aria-label={title}>
      <div className={s.miniHead}>
        <span className={s.miniTitle}>{title}</span>
        <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("previousMonth")} onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft className="ic-flip" /></button>
        <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("nextMonth")} onClick={() => setMonth(addMonths(month, 1))}><ChevronRight className="ic-flip" /></button>
      </div>
      <div className={s.miniGrid}>
        {days.slice(0, 7).map((d) => <span key={`h${d}`} className={s.miniWd} aria-hidden="true">{wd(noonOf(d, f.timeZone))}</span>)}
        {days.map((d) => (
          <button
            key={d}
            type="button"
            className={s.miniDay}
            data-other={parseKey(d)[1] !== m || undefined}
            data-today={d === todayKey || undefined}
            data-sel={sel.has(d) || undefined}
            aria-current={d === todayKey ? "date" : undefined}
            aria-label={f.date(noonOf(d, f.timeZone))}
            onClick={() => onPick(d)}
          >
            {f.number(Number(d.slice(8, 10)))}
          </button>
        ))}
      </div>
    </section>
  );
}
