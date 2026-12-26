"use client";
// Personen (Entwurf People): links Organisation / Meine Kontakte / Gruppen, rechts Profil mit Aktionen,
// Kontaktdaten, Organisation (Gruppen), Freigaben und nächsten gemeinsamen Terminen.
import { CalendarDays, Mail, Pencil, Phone, Plus, Trash2, Users } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { useShell, useSuiteSearch } from "@/components/shell/ShellContext";
import { Avatar, EmptyState, ErrorState, FileTile, SkeletonRows } from "@/components/ui/basics";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { ConfirmDialog, useToast } from "@/components/ui/overlay";
import { openItemHref } from "@/lib/files-open";
import { dayKey, startOfDay, useFormatters } from "@/lib/format";
import { graph, graphDate, revalidate, useGraph, type Page } from "@/lib/graph";
import type { Contact, DriveItem, Event, Group, User } from "@/lib/types";
import { ContactDialog } from "./ContactDialog";
import s from "./People.module.css";

type Tab = "org" | "contacts" | "groups";
interface Person { kind: "user" | "contact"; id: string; name: string; email?: string; role?: string; raw: User | Contact }

const letterOf = (n: string, locale: string) => (n.trim()[0] ?? "#").toLocaleUpperCase(locale);

export function PeopleView() {
  const t = useTranslations("people");
  const f = useFormatters();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => (["org", "contacts", "groups"].includes(params.get("tab") ?? "") ? (params.get("tab") as Tab) : "org"));
  const [selected, setSelected] = useState<string | null>(params.get("id"));
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<{ contact?: Contact } | null>(null);
  useSuiteSearch((q) => setQuery(q));

  const users = useGraph<Page<User>>(tab === "org" ? "/users?$top=999" : null);
  const contacts = useGraph<Page<Contact>>(tab === "contacts" ? "/me/contacts?$top=999" : null);
  const groups = useGraph<Page<Group>>(tab === "groups" ? "/groups?$top=999" : null);

  // Navigation innerhalb der Seite (z. B. Gruppenmitglied anklicken)
  useEffect(() => {
    const pt = params.get("tab") as Tab | null;
    const pid = params.get("id");
    if (pt && pt !== tab && ["org", "contacts", "groups"].includes(pt)) setTab(pt);
    if (pid && pid !== selected) setSelected(pid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  useEffect(() => {
    const q = new URLSearchParams({ tab });
    if (selected) q.set("id", selected);
    router.replace(`${pathname}?${q}`, { scroll: false });
  }, [tab, selected, router, pathname]);

  const people: Person[] = useMemo(() => {
    if (tab === "org") return (users.data?.value ?? []).filter((u) => u.accountEnabled !== false).map((u) => ({ kind: "user", id: u.id, name: u.displayName || u.userPrincipalName || "", email: u.mail ?? u.userPrincipalName, role: u.jobTitle ?? u.department ?? u.mail ?? undefined, raw: u }));
    if (tab === "contacts") return (contacts.data?.value ?? []).map((c) => ({ kind: "contact", id: c.id, name: c.displayName || c.emailAddresses?.[0]?.address || "", email: c.emailAddresses?.[0]?.address, role: [c.jobTitle, c.companyName].filter(Boolean).join(" · ") || c.emailAddresses?.[0]?.address, raw: c }));
    return [];
  }, [tab, users.data, contacts.data]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? people.filter((p) => [p.name, p.email, p.role].some((x) => x?.toLowerCase().includes(q))) : people;
    return [...list].sort((a, b) => a.name.localeCompare(b.name, f.locale));
  }, [people, query, f.locale]);
  const groupsFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = groups.data?.value ?? [];
    return (q ? list.filter((g) => [g.displayName, g.description, g.mail].some((x) => x?.toLowerCase().includes(q))) : list).sort((a, b) => a.displayName.localeCompare(b.displayName, f.locale));
  }, [groups.data, query, f.locale]);

  const byLetter = useMemo(() => {
    const m = new Map<string, Person[]>();
    for (const p of filtered) {
      const l = letterOf(p.name, f.locale);
      m.set(l, [...(m.get(l) ?? []), p]);
    }
    return [...m.entries()];
  }, [filtered, f.locale]);

  // erste Person wählen
  useEffect(() => {
    if (tab === "groups") {
      if (groupsFiltered.length && !groupsFiltered.some((g) => g.id === selected)) setSelected(groupsFiltered[0].id);
    } else if (filtered.length && !filtered.some((p) => p.id === selected)) setSelected(filtered[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, groupsFiltered, tab]);

  const active = tab === "groups" ? undefined : filtered.find((p) => p.id === selected);
  const activeGroup = tab === "groups" ? groupsFiltered.find((g) => g.id === selected) : undefined;
  const q = tab === "org" ? users : tab === "contacts" ? contacts : groups;

  return (
    <div className={s.page}>
      <section className={s.list} aria-label={t("listLabel")}>
        <div className={s.listHead}>
          <h1 className={s.h1}>{t("title")}</h1>
          <button type="button" className="ic-btn ic-btn-primary ic-btn-sm" onClick={() => setDialog({})}><Plus />{t("newContact")}</button>
        </div>
        <div role="tablist" aria-label={t("sources")} className={s.sourceTabs}>
          {(["org", "contacts", "groups"] as Tab[]).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => { setTab(k); setSelected(null); }}>{t(`tabs.${k}`)}</button>
          ))}
        </div>
        <div className={s.listBody}>
          {q.error ? <ErrorState compact error={q.error} onRetry={() => q.mutate()} /> : !q.data ? <SkeletonRows rows={6} avatar /> : tab === "groups" ? (
            groupsFiltered.length ? groupsFiltered.map((g) => (
              <button key={g.id} type="button" className={s.item} aria-current={g.id === selected || undefined} onClick={() => setSelected(g.id)}>
                <span className={s.groupIcon} aria-hidden="true"><Users /></span>
                <span className={s.itemText}><span className="ic-ellipsis" style={{ fontSize: 14, fontWeight: 500 }}>{g.displayName}</span><span className="ic-label ic-ellipsis">{g.description || g.mail || t("group")}</span></span>
              </button>
            )) : <EmptyState compact title={query ? t("noMatches") : t("noGroups")} />
          ) : byLetter.length ? byLetter.map(([letter, list]) => (
            <div key={letter} role="group" aria-label={letter}>
              <span className={s.letter} aria-hidden="true">{letter}</span>
              {list.map((p) => (
                <button key={p.id} type="button" className={s.item} aria-current={p.id === selected || undefined} onClick={() => setSelected(p.id)}>
                  <Avatar name={p.name} email={p.email} size={32} />
                  <span className={s.itemText}><span className="ic-ellipsis" style={{ fontSize: 14, fontWeight: 500 }}>{p.name}</span>{p.role && <span className="ic-label ic-ellipsis">{p.role}</span>}</span>
                </button>
              ))}
            </div>
          )) : (
            <EmptyState compact title={query ? t("noMatches") : tab === "contacts" ? t("noContacts") : t("noPeople")} text={!query && tab === "contacts" ? t("noContactsHint") : undefined} />
          )}
        </div>
      </section>

      <main className={s.main}>
        {active ? <PersonDetail key={active.id} person={active} onEdit={(c) => setDialog({ contact: c })} onDeleted={() => setSelected(null)} />
          : activeGroup ? <GroupDetail key={activeGroup.id} group={activeGroup} />
          : q.data ? <EmptyState title={t("noSelection")} text={t("noSelectionHint")} /> : null}
      </main>

      {dialog && <ContactDialog contact={dialog.contact} onClose={() => setDialog(null)} onSaved={(c) => { setTab("contacts"); setSelected(c.id); void revalidate("/me/contacts"); }} />}
    </div>
  );
}

function usePresence(email?: string) {
  const f = useFormatters();
  const from = new Date(Math.floor(f.now.getTime() / 900000) * 900000);
  const to = new Date(from.getTime() + 12 * 3600000);
  return useSWR(email ? ["presence", email, from.toISOString()] : null, async () => {
    const r = await graph<{ value: { availabilityView: string; scheduleItems?: { status: string; end: { dateTime: string } }[]; error?: unknown }[] }>("/me/calendar/getSchedule", {
      method: "POST",
      body: { schedules: [email], startTime: { dateTime: from.toISOString().slice(0, 19), timeZone: "UTC" }, endTime: { dateTime: to.toISOString().slice(0, 19), timeZone: "UTC" }, availabilityViewInterval: 15 },
    });
    const v = r.value[0];
    if (!v || v.error || !v.availabilityView) return null;
    const now = v.availabilityView[0] ?? "0";
    if (now === "0") return { state: "free" as const };
    let i = 0;
    while (i < v.availabilityView.length && v.availabilityView[i] !== "0") i++;
    return { state: now === "3" ? ("oof" as const) : now === "1" ? ("tentative" as const) : ("busy" as const), until: new Date(from.getTime() + i * 900000) };
  }, { revalidateOnFocus: false, shouldRetryOnError: false });
}

/** E-Mail-Adressen brechen in der schmalen Karte vor dem @ um statt mitten im Domainnamen */
const withBreak = (v: string) => { const i = v.indexOf("@"); return i > 0 ? <>{v.slice(0, i)}<wbr />{v.slice(i)}</> : v; };

function PersonDetail({ person, onEdit, onDeleted }: { person: Person; onEdit: (c: Contact) => void; onDeleted: () => void }) {
  const t = useTranslations("people");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const { user: me } = useShell();
  const [confirmDel, setConfirmDel] = useState(false);
  const isUser = person.kind === "user";
  const u = isUser ? (person.raw as User) : undefined;
  const c = !isUser ? (person.raw as Contact) : undefined;
  const email = person.email;
  const isMe = !!email && email.toLowerCase() === me.email.toLowerCase();
  const presence = usePresence(email && !isMe ? email : isMe ? email : undefined);
  const phone = c?.mobilePhone ?? c?.businessPhones?.[0] ?? c?.homePhones?.[0] ?? u?.mobilePhone ?? u?.businessPhones?.[0];
  const memberOf = useGraph<Page<Group>>(isUser ? `/users/${encodeURIComponent(person.id)}/memberOf?$top=50` : null);
  const manager = useGraph<User>(isUser ? `/users/${encodeURIComponent(person.id)}/manager` : null, { shouldRetryOnError: false });
  const reports = useGraph<Page<User>>(isUser ? `/users/${encodeURIComponent(person.id)}/directReports` : null, { shouldRetryOnError: false });
  const shared = useGraph<Page<DriveItem>>("/me/drive/sharedWithMe");
  const from = startOfDay(f.now, f.timeZone);
  const to = new Date(from.getTime() + 30 * 86400000);
  const meetings = useGraph<Page<Event>>(email ? `/me/calendarView?startDateTime=${from.toISOString()}&endDateTime=${to.toISOString()}&$top=200&$orderby=start/dateTime` : null);
  const together = (meetings.data?.value ?? []).filter((e) => !e.isCancelled && (e.attendees ?? []).concat(e.organizer ? [{ emailAddress: e.organizer.emailAddress }] : []).some((a) => a.emailAddress.address?.toLowerCase() === email?.toLowerCase())).slice(0, 5);
  const sharedBy = (shared.data?.value ?? []).filter((it) => {
    const by = it.createdBy?.user ?? it.remoteItem?.createdBy?.user;
    return by && ((by.email && by.email.toLowerCase() === email?.toLowerCase()) || (by.displayName && by.displayName === person.name));
  }).slice(0, 5);
  const role = [c?.jobTitle ?? u?.jobTitle, c?.department ?? u?.department, c?.companyName].filter(Boolean).join(" · ");

  const details: { k: string; v: string; mono?: boolean; href?: string }[] = [];
  for (const e of (c?.emailAddresses ?? []).map((x) => x.address).concat(u?.mail ? [u.mail] : [])) details.push({ k: t("field.email"), v: e, mono: true, href: `/mail?compose=new&to=${encodeURIComponent(e)}` });
  if (u && !u.mail && u.userPrincipalName) details.push({ k: t("field.email"), v: u.userPrincipalName, mono: true });
  if (c?.mobilePhone ?? u?.mobilePhone) details.push({ k: t("field.mobile"), v: (c?.mobilePhone ?? u?.mobilePhone)!, href: `tel:${c?.mobilePhone ?? u?.mobilePhone}` });
  for (const p of c?.businessPhones ?? u?.businessPhones ?? []) details.push({ k: t("field.phone"), v: p, href: `tel:${p}` });
  for (const p of c?.homePhones ?? []) details.push({ k: t("field.homePhone"), v: p, href: `tel:${p}` });
  if (c?.companyName) details.push({ k: t("field.company"), v: c.companyName });
  if (c?.department ?? u?.department) details.push({ k: t("field.department"), v: (c?.department ?? u?.department)! });
  if (u?.officeLocation) details.push({ k: t("field.office"), v: u.officeLocation });
  const adr = c?.businessAddress ?? c?.homeAddress;
  if (adr && Object.values(adr).some(Boolean)) details.push({ k: t("field.address"), v: [adr.street, [adr.postalCode, adr.city].filter(Boolean).join(" "), adr.countryOrRegion].filter(Boolean).join(", ") });
  if (c?.birthday) details.push({ k: t("field.birthday"), v: f.date(graphDate(c.birthday.slice(0, 10) + "T12:00:00Z")!) });
  if (u?.onPremisesSamAccountName) details.push({ k: t("field.account"), v: u.onPremisesSamAccountName, mono: true });

  const presenceText = !presence.data ? null : presence.data.state === "free" ? t("presence.free") : presence.data.until && dayKey(presence.data.until, f.timeZone) === dayKey(f.now, f.timeZone)
    ? t(`presence.${presence.data.state}Until`, { time: f.time(presence.data.until) }) : t(`presence.${presence.data.state}`);

  return (
    <div className={s.detail}>
      <section className={`ic-card ${s.hero}`}>
        <span className={s.heroAvatar}>
          <UserAvatar userId={isUser ? person.id : null} name={person.name} email={email} size={88} />
          {presence.data && <span className={s.presenceDot} data-state={presence.data.state} aria-hidden="true" />}
        </span>
        <div className={s.heroText}>
          <h2 className={s.heroName}>{person.name}</h2>
          {(role || email) && <span className={s.heroRole}>{role || email}</span>}
          {presenceText && <span className={s.presence} data-state={presence.data!.state}>{presenceText}</span>}
        </div>
        <div className={s.actions}>
          {email && <Link className={s.action} href={`/mail?compose=new&to=${encodeURIComponent(email)}`}><Mail aria-hidden="true" />{t("action.mail")}</Link>}
          {phone && <a className={s.action} href={`tel:${phone}`}><Phone aria-hidden="true" />{t("action.call")}</a>}
          {email && !isMe && <Link className={s.action} href={`/calendar?new=1&with=${encodeURIComponent(email)}&withName=${encodeURIComponent(person.name)}`}><CalendarDays aria-hidden="true" />{t("action.meeting")}</Link>}
          {c && <button type="button" className={s.action} onClick={() => onEdit(c)}><Pencil aria-hidden="true" />{tc("edit")}</button>}
          {c && <button type="button" className={s.action} onClick={() => setConfirmDel(true)}><Trash2 aria-hidden="true" />{tc("delete")}</button>}
        </div>
      </section>

      <div className={s.cards}>
        <section className={`ic-card ${s.card}`}>
          <h3 className={s.cardTitle}>{t("card.contact")}</h3>
          {details.length ? details.map((d, i) => (
            <div key={i} className={s.kv}>
              <span className={s.k}>{d.k}</span>
              {d.href ? <a href={d.href} className={d.mono ? "ic-mono" : undefined} style={d.mono ? { fontSize: 14 } : undefined}>{withBreak(d.v)}</a> : <span className={d.mono ? "ic-mono" : undefined} style={d.mono ? { fontSize: 14 } : undefined}>{withBreak(d.v)}</span>}
            </div>
          )) : <p className="ic-hint">{t("noDetails")}</p>}
          {c?.personalNotes && <p className={s.notes}>{c.personalNotes}</p>}
        </section>

        <section className={`ic-card ${s.card}`}>
          <h3 className={s.cardTitle}>{t("card.organization")}</h3>
          {isUser ? (
            <>
              {/* Vorgesetzt / direkte Mitarbeitende aus dem AD (manager, directReports) */}
              {(manager.data || reports.data?.value.length) ? (
                <div className={s.orgList}>
                  {manager.data && <span className="ic-label">{t("manager")}</span>}
                  {manager.data && <OrgPerson u={manager.data} />}
                  <div className={s.orgBox} data-sel>
                    <UserAvatar userId={person.id} name={person.name} email={email} size={26} />
                    <span><b>{person.name}</b>{u?.jobTitle ? <><br /><span className="ic-muted">{u.jobTitle}</span></> : null}</span>
                  </div>
                  {!!reports.data?.value.length && <span className="ic-label">{t("directReports")}</span>}
                  {reports.data?.value.map((r) => <OrgPerson key={r.id} u={r} />)}
                </div>
              ) : null}
              {(manager.data || reports.data?.value.length) ? <span className="ic-label">{t("groupsTitle")}</span> : null}
              {memberOf.error ? <p className="ic-hint">{t("orgUnavailable")}</p> : !memberOf.data ? <SkeletonRows rows={2} /> : memberOf.data.value.length ? (
                <div className={s.orgList}>
                  {memberOf.data.value.map((g) => (
                    <div key={g.id} className={s.orgBox}>
                      <span className={s.groupIcon} aria-hidden="true"><Users /></span>
                      <span><b>{g.displayName}</b>{g.description ? <><br /><span className="ic-muted">{g.description}</span></> : null}</span>
                    </div>
                  ))}
                </div>
              ) : <p className="ic-hint">{t("noGroupsForUser")}</p>}
            </>
          ) : c?.companyName || c?.jobTitle ? (
            <div className={s.orgList}>
              <div className={s.orgBox} data-sel>
                <Avatar name={person.name} email={email} size={26} />
                <span><b>{person.name}</b>{c?.jobTitle ? <><br /><span className="ic-muted">{c.jobTitle}</span></> : null}</span>
              </div>
              {c?.companyName && <span className="ic-hint">{[c.companyName, c.department].filter(Boolean).join(" · ")}</span>}
            </div>
          ) : <p className="ic-hint">{t("noOrg")}</p>}
        </section>

        <section className={`ic-card ${s.card}`}>
          <h3 className={s.cardTitle}>{t("card.shared")}</h3>
          {!shared.data && !shared.error ? <SkeletonRows rows={2} /> : sharedBy.length ? sharedBy.map((it) => (
            <Link key={it.id} href={openItemHref(it)} className={s.fileRow}>
              <FileTile name={it.name} folder={!!(it.folder ?? it.remoteItem?.folder)} />
              <span className="ic-ellipsis" style={{ flex: 1 }}>{it.name}</span>
              {it.lastModifiedDateTime && <span className="ic-label">{f.relative(new Date(it.lastModifiedDateTime))}</span>}
            </Link>
          )) : <p className="ic-hint">{t("noShared")}</p>}
        </section>

        <section className={`ic-card ${s.card}`}>
          <h3 className={s.cardTitle}>{t("card.meetings")}</h3>
          {!email ? <p className="ic-hint">{t("noMeetings")}</p> : !meetings.data && !meetings.error ? <SkeletonRows rows={2} /> : together.length ? together.map((e) => {
            const st = graphDate(e.start)!;
            return (
              <Link key={e.id} href={`/calendar?date=${dayKey(st, f.timeZone)}&event=${encodeURIComponent(e.id)}`} className={s.meetRow}>
                <span className={s.meetWhen}>{e.isAllDay ? f.dateShort(st) : new Intl.DateTimeFormat(f.locale, { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: f.timeZone }).format(st)}</span>
                <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{e.subject}</span>
              </Link>
            );
          }) : <p className="ic-hint">{t("noMeetings")}</p>}
        </section>
      </div>

      {confirmDel && c && (
        <ConfirmDialog title={t("deleteContact")} text={t("deleteContactConfirm", { name: person.name })} confirmLabel={tc("delete")} danger
          onConfirm={async () => { try { await graph(`/me/contacts/${encodeURIComponent(c.id)}`, { method: "DELETE" }); void revalidate("/me/contacts"); toast("success", t("toast.deleted")); onDeleted(); } catch (e) { toast("error", (e as Error).message); } }}
          onClose={() => setConfirmDel(false)} />
      )}
    </div>
  );
}

/** Person im Organigramm-Ausschnitt (Vorgesetzt/direkte Mitarbeitende), Klick öffnet sie im Verzeichnis. */
function OrgPerson({ u }: { u: User }) {
  return (
    <Link href={`/people?tab=org&id=${encodeURIComponent(u.id)}`} className={s.orgBox}>
      <UserAvatar userId={u.id} name={u.displayName} email={u.mail ?? u.userPrincipalName} size={26} />
      <span><b>{u.displayName}</b>{u.jobTitle ? <><br /><span className="ic-muted">{u.jobTitle}</span></> : null}</span>
    </Link>
  );
}

function GroupDetail({ group }: { group: Group }) {
  const t = useTranslations("people");
  const members = useGraph<Page<User & { "@odata.type"?: string }>>(`/groups/${encodeURIComponent(group.id)}/members?$top=999`);
  return (
    <div className={s.detail}>
      <section className={`ic-card ${s.hero}`}>
        <span className={s.groupHero} aria-hidden="true"><Users /></span>
        <div className={s.heroText}>
          <h2 className={s.heroName}>{group.displayName}</h2>
          <span className={s.heroRole}>{group.description || t("group")}</span>
          {group.mail && <span className="ic-mono" style={{ fontSize: 13 }}>{group.mail}</span>}
        </div>
        {group.mail && (
          <div className={s.actions}>
            <Link className={s.action} href={`/mail?compose=new&to=${encodeURIComponent(group.mail)}`}><Mail aria-hidden="true" />{t("action.mail")}</Link>
          </div>
        )}
      </section>
      <section className={`ic-card ${s.card}`}>
        <h3 className={s.cardTitle}>{t("members", { count: members.data?.value.length ?? 0 })}</h3>
        {members.error ? <ErrorState compact error={members.error} onRetry={() => members.mutate()} /> : !members.data ? <SkeletonRows rows={4} avatar /> : members.data.value.length ? (
          <div className={s.memberGrid}>
            {members.data.value.map((m) => (
              <Link key={m.id} href={`/people?tab=org&id=${encodeURIComponent(m.id)}`} className={s.member}>
                <Avatar name={m.displayName} email={m.mail} size={28} />
                <span className={s.itemText}><span className="ic-ellipsis" style={{ fontWeight: 500 }}>{m.displayName}</span><span className="ic-label ic-ellipsis">{m.mail ?? m.userPrincipalName}</span></span>
              </Link>
            ))}
          </div>
        ) : <p className="ic-hint">{t("noMembers")}</p>}
      </section>
    </div>
  );
}
