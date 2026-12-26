"use client";
// Kalender (Entwurf Calendar): Befehlsleiste, Mini-Monat + Meine Kalender, Raster (Tag/Arbeitswoche/Woche/Monat),
// Detailspalte. Daten: /me/calendars, je sichtbarem Kalender calendarView; Änderungen per PATCH/POST/DELETE.
import { ChevronLeft, ChevronRight, MoreHorizontal, Plus } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mutate } from "swr";
import { ConfirmDialog, Dialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/basics";
import { useSuiteSearch } from "@/components/shell/ShellContext";
import { useFormatters } from "@/lib/format";
import { graph, graphDate, toGraphDateTime, type GraphError } from "@/lib/graph";
import type { Calendar, Event } from "@/lib/types";
import { isOccurrence, respond, useCalendarEvents, useCalendars, useHiddenCalendars, type CalEvent } from "./data";
import { addDays, noonOf, startOfKey, stepView, todayKey as todayKeyOf, visibleDays, type ViewKind } from "./dates";
import { EventDetails } from "./EventDetails";
import { EventDialog, type EventDraft } from "./EventDialog";
import { MiniMonth } from "./MiniMonth";
import { MonthGrid } from "./MonthGrid";
import { TimeGrid } from "./TimeGrid";
import s from "./Calendar.module.css";

const VIEWS: ViewKind[] = ["day", "workweek", "week", "month"];
type Scope = "one" | "all";
type Pending =
  | { kind: "move"; ev: CalEvent; start: Date; end: Date }
  | { kind: "edit"; ev: CalEvent }
  | { kind: "delete"; ev: CalEvent };

export function refreshCalendar() {
  return mutate((k) => Array.isArray(k) && k[0] === "calview");
}

export function CalendarView() {
  const t = useTranslations("calendar");
  const tc = useTranslations("common");
  const f = useFormatters();
  const tz = f.timeZone;
  const toast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayKeyOf(f.now, tz);

  const [view, setView] = useState<ViewKind>(() => (VIEWS.includes(params.get("view") as ViewKind) ? (params.get("view") as ViewKind) : "workweek"));
  const [anchor, setAnchor] = useState(() => (/^\d{4}-\d{2}-\d{2}$/.test(params.get("date") ?? "") ? params.get("date")! : today));
  const [selectedId, setSelectedId] = useState<string | undefined>(params.get("event") ?? undefined);
  const [dialog, setDialog] = useState<{ draft?: EventDraft; event?: CalEvent | Event } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [confirm, setConfirm] = useState<{ ev: CalEvent; kind: "delete" | "cancel"; scope: Scope } | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");

  // Handy: Tagesansicht als Standard; Wochen (Links vom Desktop, gespeicherte Adressen) auf den Tag am selben Datum
  useEffect(() => {
    const v = params.get("view");
    if ((!v || v === "week" || v === "workweek") && window.matchMedia("(max-width: 767px)").matches) setView("day");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Handy-Monat: Tag, dessen Termine unter dem Raster stehen (heute, sonst der Monatserste; Wechsel des Monats setzt zurück)
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  useEffect(() => setPickedDay(null), [anchor]);
  const monthKey = anchor.slice(0, 7);
  const dayInMonth = pickedDay && pickedDay.startsWith(monthKey) ? pickedDay : today.startsWith(monthKey) ? today : `${monthKey}-01`;

  // Adresse mitführen (teilbar, Zurück-Taste)
  useEffect(() => {
    const q = new URLSearchParams();
    q.set("view", view);
    q.set("date", anchor);
    if (selectedId) q.set("event", selectedId);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  }, [view, anchor, selectedId, router, pathname]);

  useSuiteSearch((q) => setFilter(q));

  const cals = useCalendars();
  const { hidden, toggle } = useHiddenCalendars();
  const visible = useMemo(() => cals.list.filter((c) => !hidden.includes(c.id)), [cals.list, hidden]);
  const days = useMemo(() => visibleDays(view, anchor, f.week), [view, anchor, f.week]);
  const from = useMemo(() => startOfKey(days[0], tz), [days, tz]);
  const to = useMemo(() => startOfKey(addDays(days[days.length - 1], 1), tz), [days, tz]);
  const events = useCalendarEvents(visible.map((c) => ({ id: c.id, color: c.color })), from, to);
  const list = useMemo(() => {
    const all = events.data ?? [];
    const q = filter.trim().toLowerCase();
    return q ? all.filter((e) => [e.subject, e.location?.displayName, e.organizer?.emailAddress.name, ...(e.attendees ?? []).map((a) => a.emailAddress.name ?? a.emailAddress.address)].some((x) => x?.toLowerCase().includes(q))) : all;
  }, [events.data, filter]);
  const selected = list.find((e) => e.id === selectedId) ?? (events.data ?? []).find((e) => e.id === selectedId);

  // Termin aus der Adresse ausserhalb des Zeitraums: einmal nachladen und hinspringen
  const deep = useRef(params.get("event"));
  useEffect(() => {
    const id = deep.current;
    if (!id || !events.data || events.data.some((e) => e.id === id)) return;
    deep.current = null;
    graph<Event>(`/me/events/${encodeURIComponent(id)}`).then((e) => {
      const st = graphDate(e.start);
      if (st) setAnchor(new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(st));
    }).catch(() => setSelectedId(undefined));
  }, [events.data, tz]);

  const title = useMemo(() => {
    const a = noonOf(days[0], tz), b = noonOf(days[days.length - 1], tz);
    if (view === "month") return new Intl.DateTimeFormat(f.locale, { month: "long", year: "numeric", timeZone: tz }).format(noonOf(anchor, tz));
    if (view === "day") return new Intl.DateTimeFormat(f.locale, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(a);
    return new Intl.DateTimeFormat(f.locale, { day: "numeric", month: "long", year: "numeric", timeZone: tz }).formatRange(a, b);
  }, [days, view, anchor, f.locale, tz]);

  const fail = useCallback((e: unknown) => toast("error", (e as GraphError)?.message ?? String(e)), [toast]);

  // ── Verschieben
  async function doMove(ev: CalEvent, start: Date, end: Date, scope: Scope) {
    setBusy(true);
    try {
      if (scope === "all" && ev.seriesMasterId) {
        const master = await graph<Event>(`/me/events/${encodeURIComponent(ev.seriesMasterId)}`);
        const ms = graphDate(master.start)!, me = graphDate(master.end)!;
        const ds = start.getTime() - ev.startAt.getTime(), de = end.getTime() - ev.endAt.getTime();
        await graph(`/me/events/${encodeURIComponent(ev.seriesMasterId)}`, { method: "PATCH", body: times(master.isAllDay, new Date(ms.getTime() + ds), new Date(me.getTime() + de)) });
      } else {
        await graph(`/me/events/${encodeURIComponent(ev.id)}`, { method: "PATCH", body: times(ev.isAllDay, start, end) });
      }
      toast("success", t("toast.moved"));
    } catch (e) { fail(e); } finally { setBusy(false); void refreshCalendar(); }
  }
  function times(allDay: boolean | undefined, start: Date, end: Date) {
    if (allDay) {
      const k = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
      return { start: { dateTime: `${k(start)}T00:00:00`, timeZone: tz }, end: { dateTime: `${k(end)}T00:00:00`, timeZone: tz } };
    }
    return { start: toGraphDateTime(start, tz), end: toGraphDateTime(end, tz) };
  }
  const onMove = (ev: CalEvent, start: Date, end: Date) => {
    if (isOccurrence(ev)) setPending({ kind: "move", ev, start, end });
    else void doMove(ev, start, end, "one");
  };

  // ── Bearbeiten, Löschen, Absagen
  async function openEdit(ev: CalEvent, scope: Scope) {
    if (scope === "all" && ev.seriesMasterId) {
      try {
        const master = await graph<Event>(`/me/events/${encodeURIComponent(ev.seriesMasterId)}`);
        setDialog({ event: { ...master, calendarId: ev.calendarId } as Event });
      } catch (e) { fail(e); }
    } else setDialog({ event: ev });
  }
  async function doDelete(ev: CalEvent, kind: "delete" | "cancel", scope: Scope) {
    const id = scope === "all" && ev.seriesMasterId ? ev.seriesMasterId : ev.id;
    setBusy(true);
    try {
      if (kind === "cancel") await graph(`/me/events/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} });
      else await graph(`/me/events/${encodeURIComponent(id)}`, { method: "DELETE" });
      toast("success", kind === "cancel" ? t("toast.cancelled") : t("toast.deleted"));
      setSelectedId(undefined);
    } catch (e) { fail(e); } finally { setBusy(false); void refreshCalendar(); }
  }
  const askDelete = (ev: CalEvent, kind: "delete" | "cancel") => {
    if (isOccurrence(ev)) setPending({ kind: "delete", ev });
    else setConfirm({ ev, kind, scope: "one" });
    deleteKind.current = kind;
  };
  const deleteKind = useRef<"delete" | "cancel">("delete");

  async function onRespond(kind: "accept" | "tentativelyAccept" | "decline") {
    if (!selected) return;
    setBusy(true);
    try { await respond(selected.id, kind); toast("success", t("toast.responded")); } catch (e) { fail(e); } finally { setBusy(false); void refreshCalendar(); }
  }

  const newEvent = (draft?: Partial<EventDraft>) => {
    // Handy-Monat: neuer Termin am gewählten Tag
    const day = view === "month" && window.matchMedia("(max-width: 767px)").matches ? dayInMonth : anchor;
    const base = draft?.start ?? nextSlot(f.now, day === today ? undefined : day);
    setDialog({ draft: { start: base, end: draft?.end ?? new Date(base.getTime() + 30 * 60000), allDay: draft?.allDay, calendarId: visible[0]?.id ?? cals.list[0]?.id } });
  };
  function nextSlot(now: Date, day?: string) {
    if (day) return new Date(startOfKey(day, tz).getTime() + 9 * 3600000);
    const step = 30 * 60000;
    return new Date(Math.ceil(now.getTime() / step) * step);
  }

  // Aus Personen: /calendar?new=1&with=adresse&withName=Name. Einmal beim Laden merken: der Adress-Abgleich oben
  // schreibt die Adresse ohne diese Parameter neu, bevor die Kalender geladen sind (sonst öffnet sich nie ein Dialog).
  const wanted = useRef(params.get("new") === "1" ? { with: params.get("with"), withName: params.get("withName") } : null);
  useEffect(() => {
    if (!wanted.current || !cals.list.length) return;
    const { with: w, withName } = wanted.current;
    wanted.current = null;
    const base = nextSlot(f.now);
    setDialog({ draft: { start: base, end: new Date(base.getTime() + 30 * 60000), calendarId: cals.list[0]?.id, attendees: w ? [{ address: w, name: withName || w }] : undefined } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cals.list]);

  const range = days;
  const loading = !events.data && !events.error && (cals.isLoading || visible.length > 0);

  return (
    <div className={s.page}>
      <div role="toolbar" aria-label={t("commands")} className={s.toolbar}>
        <button type="button" className="ic-btn ic-btn-primary" onClick={() => newEvent()}><Plus />{t("newEvent")}</button>
        <button type="button" className="ic-btn ic-btn-secondary" onClick={() => { setAnchor(today); setPickedDay(today); }}>{t("today")}</button>
        <button type="button" className="ic-iconbtn" aria-label={t("previousPeriod")} onClick={() => setAnchor(stepView(view, anchor, -1))}><ChevronLeft className="ic-flip" /></button>
        <button type="button" className="ic-iconbtn" aria-label={t("nextPeriod")} onClick={() => setAnchor(stepView(view, anchor, 1))}><ChevronRight className="ic-flip" /></button>
        <h1 className={s.rangeTitle} aria-live="polite">{title}</h1>
        <div className="ic-seg" role="radiogroup" aria-label={t("viewLabel")}>
          {VIEWS.map((v) => (
            <button key={v} type="button" role="radio" aria-checked={view === v} aria-pressed={view === v} onClick={() => setView(v)} className={v === "workweek" || v === "week" ? s.hideSm : undefined}>
              {t(`views.${v}`)}
            </button>
          ))}
        </div>
      </div>

      <div className={s.columns}>
        <aside className={s.side}>
          <MiniMonth anchor={anchor} selected={range} todayKey={today} onPick={(d) => setAnchor(d)} />
          <CalendarList list={cals.list} hidden={hidden} onToggle={toggle} loading={cals.isLoading} error={cals.error} />
        </aside>

        <main className={s.main} aria-busy={loading || busy}>
          {events.error ? (
            <ErrorState error={events.error} onRetry={() => events.mutate()} />
          ) : cals.data && cals.list.length === 0 ? (
            <EmptyState title={t("noCalendars")} text={t("noCalendarsHint")} />
          ) : view === "month" ? (
            <MonthGrid days={days} anchor={anchor} events={list} selectedId={selectedId} todayKey={today} pickedDay={dayInMonth}
              onSelect={(e) => setSelectedId(e.id)} onCreate={(a, b) => newEvent({ start: a, end: b })} onMove={onMove}
              onOpenDay={(d) => { setAnchor(d); setView("day"); }} onPickDay={setPickedDay} />
          ) : (
            <TimeGrid days={days} events={list} selectedId={selectedId} todayKey={today}
              onSelect={(e) => setSelectedId(e.id)} onCreate={(a, b, allDay) => newEvent({ start: a, end: b, allDay })} onMove={onMove} />
          )}
          {loading && <div className={s.loadingBar} role="status" aria-label={tc("loading")}><Skeleton h={3} /></div>}
          {events.data && list.length === 0 && view !== "month" && !filter && (
            <p className={s.emptyHint}>{t("empty")}</p>
          )}
        </main>

        {selected ? (
          <EventDetails
            event={selected}
            busy={busy}
            onClose={() => setSelectedId(undefined)}
            onEdit={() => (isOccurrence(selected) ? setPending({ kind: "edit", ev: selected }) : openEdit(selected, "one"))}
            onDelete={() => askDelete(selected, "delete")}
            onCancel={() => askDelete(selected, "cancel")}
            onRespond={onRespond}
          />
        ) : (
          <aside className={`${s.details} ${s.detailsEmpty}`} aria-label={t("details")}>
            <h2 className={s.detailsTitle}>{t("noSelection")}</h2>
            <p className="ic-hint">{t("noSelectionHint")}</p>
          </aside>
        )}
      </div>

      {dialog && (
        <EventDialog
          calendars={cals.list}
          draft={dialog.draft}
          event={dialog.event}
          onClose={() => setDialog(null)}
          onSaved={(created) => { toast("success", created ? t("toast.created") : t("toast.saved")); void refreshCalendar(); }}
        />
      )}

      {pending && (
        <Dialog title={t("series.title")} onClose={() => setPending(null)} width={440} footer={<>
          <button type="button" className="ic-btn ic-btn-secondary" onClick={() => setPending(null)}>{tc("cancel")}</button>
          <button type="button" className="ic-btn ic-btn-secondary" onClick={() => { const p = pending; setPending(null); act(p, "all"); }}>{t("series.all")}</button>
          <button type="button" data-autofocus className="ic-btn ic-btn-primary" onClick={() => { const p = pending; setPending(null); act(p, "one"); }}>{t("series.one")}</button>
        </>}>
          <p style={{ fontSize: 14 }}>{pending.kind === "delete" ? t("series.questionDelete") : t("series.questionEdit")}</p>
        </Dialog>
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.kind === "cancel" ? t("cancelEvent") : t("deleteEvent")}
          text={confirm.kind === "cancel" ? t("cancelConfirm") : t("deleteConfirm", { title: confirm.ev.subject || t("noTitle") })}
          confirmLabel={confirm.kind === "cancel" ? t("cancelEvent") : tc("delete")}
          danger
          onConfirm={() => doDelete(confirm.ev, confirm.kind, confirm.scope)}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );

  function act(p: Pending, scope: Scope) {
    if (p.kind === "move") void doMove(p.ev, p.start, p.end, scope);
    else if (p.kind === "edit") void openEdit(p.ev, scope);
    else setConfirm({ ev: p.ev, kind: deleteKind.current, scope });
  }
}

function CalendarList({ list, hidden, onToggle, loading, error }: { list: (Calendar & { color: string })[]; hidden: string[]; onToggle: (id: string) => void; loading: boolean; error?: unknown }) {
  const t = useTranslations("calendar");
  const tc = useTranslations("common");
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  const [rename, setRename] = useState<(Calendar & { color: string }) | null>(null);
  const [del, setDel] = useState<(Calendar & { color: string }) | null>(null);
  const anchors = useRef(new Map<string, HTMLButtonElement | null>());
  const menuAnchor = useRef<HTMLButtonElement | null>(null);
  menuAnchor.current = menu ? anchors.current.get(menu) ?? null : null;
  const reload = () => mutate((k) => typeof k === "string" && k.startsWith("/me/calendars"));

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      await graph("/me/calendars", { method: "POST", body: { name: name.trim() } });
      setName(""); setAdding(false); void reload();
      toast("success", t("toast.calendarAdded"));
    } catch (err) { toast("error", (err as Error).message); }
  }

  return (
    <section className={s.calList} aria-labelledby="cal-list-h">
      <span id="cal-list-h" className={s.factLabel}>{t("myCalendars")}</span>
      {loading && [0, 1].map((i) => <Skeleton key={i} h={20} style={{ margin: "6px 0" }} />)}
      {error ? <span className="ic-hint">{t("calendarsLoadFailed")}</span> : null}
      {list.map((c) => (
        <div key={c.id} className={s.calItem}>
          <label className={s.calLabel}>
            <input type="checkbox" checked={!hidden.includes(c.id)} onChange={() => onToggle(c.id)} style={{ accentColor: c.color }} />
            <span className="ic-ellipsis" style={{ flex: 1 }}>{c.name}</span>
            <span className={s.calDot} style={{ background: c.color }} aria-hidden="true" />
          </label>
          {!c.isDefaultCalendar && (
            <button ref={(el) => { anchors.current.set(c.id, el); }} type="button" className={`ic-iconbtn ic-iconbtn-sm ${s.calMore}`} aria-label={t("calendarActions", { name: c.name })} aria-haspopup="menu" onClick={() => setMenu(c.id)}>
              <MoreHorizontal />
            </button>
          )}
        </div>
      ))}
      <Menu anchor={menuAnchor} open={!!menu} onClose={() => setMenu(null)} align="end" label={t("calendarActions", { name: list.find((c) => c.id === menu)?.name ?? "" })}>
        <MenuItem onSelect={() => setRename(list.find((c) => c.id === menu) ?? null)}>{tc("rename")}</MenuItem>
        <MenuItem danger onSelect={() => setDel(list.find((c) => c.id === menu) ?? null)}>{t("deleteCalendar")}</MenuItem>
      </Menu>
      {adding ? (
        <form onSubmit={add} className={s.addCal}>
          <label htmlFor="new-cal" className="ic-sr">{t("newCalendarName")}</label>
          <input id="new-cal" autoFocus className="ic-input" value={name} placeholder={t("newCalendarName")} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setAdding(false); }} />
          <button type="submit" className="ic-btn ic-btn-primary ic-btn-sm" disabled={!name.trim()}>{tc("add")}</button>
        </form>
      ) : (
        <button type="button" className="ic-pane-link" style={{ paddingInline: 0 }} onClick={() => setAdding(true)}>{t("addCalendar")}</button>
      )}
      {rename && <RenameCalendar cal={rename} onClose={() => setRename(null)} onDone={reload} />}
      {del && (
        <ConfirmDialog title={t("deleteCalendar")} text={t("deleteCalendarConfirm", { name: del.name })} confirmLabel={tc("delete")} danger
          onConfirm={async () => { try { await graph(`/me/calendars/${encodeURIComponent(del.id)}`, { method: "DELETE" }); void reload(); } catch (e) { toast("error", (e as Error).message); } }}
          onClose={() => setDel(null)} />
      )}
    </section>
  );
}

function RenameCalendar({ cal, onClose, onDone }: { cal: Calendar; onClose: () => void; onDone: () => void }) {
  const t = useTranslations("calendar");
  const tc = useTranslations("common");
  const [name, setName] = useState(cal.name);
  const toast = useToast();
  const save = async () => {
    try { await graph(`/me/calendars/${encodeURIComponent(cal.id)}`, { method: "PATCH", body: { name } }); onDone(); onClose(); } catch (e) { toast("error", (e as Error).message); }
  };
  return (
    <Dialog title={tc("rename")} onClose={onClose} width={420} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={!name.trim()} onClick={save}>{tc("save")}</button>
    </>}>
      <div className="ic-field">
        <label htmlFor="cal-rename">{t("newCalendarName")}</label>
        <input id="cal-rename" data-autofocus className="ic-input" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
      </div>
    </Dialog>
  );
}

