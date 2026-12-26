"use client";
// Start: Begrüssung, "Neu"-Kacheln, Heute + neue Mails, Empfohlen, Zuletzt/Freigegeben (Entwurf Main/HomeDark).
import { CalendarDays, Mail, Plus, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { Avatar, EmptyState, ErrorState, FileTile, Skeleton, SkeletonRows } from "@/components/ui/basics";
import { useToast } from "@/components/ui/overlay";
import { openItemHref } from "@/lib/files-open";
import { startOfDay, useFormatters } from "@/lib/format";
import { graphDate, revalidate, useGraph, type Page } from "@/lib/graph";
import type { DriveItem, Event, Message } from "@/lib/types";
import { createEmptyFile, uploadFile } from "@/lib/upload";
import { initials } from "@/lib/visual";
import s from "./Home.module.css";

type Tab = "recent" | "shared";
const CREATE = [
  { key: "document", letter: "W", tile: "--tile-doc", ext: "docx" },
  { key: "spreadsheet", letter: "C", tile: "--tile-sheet", ext: "xlsx" },
  { key: "presentation", letter: "P", tile: "--tile-slide", ext: "pptx" },
  { key: "email", letter: "M", tile: "--tile-mail", ext: "" },
  { key: "note", letter: "N", tile: "--tile-note", ext: "md" },
] as const;

export function HomeView() {
  const t = useTranslations("home");
  const f = useFormatters();
  const { user } = useShell();
  const router = useRouter();
  const toast = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<Tab>("recent");
  const [busy, setBusy] = useState<string | null>(null);

  const recent = useGraph<Page<DriveItem>>("/me/drive/recent?$top=8");
  const shared = useGraph<Page<DriveItem>>("/me/drive/sharedWithMe");

  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: f.timeZone }).format(f.now));
  const greetKey = hour < 11 ? "morning" : hour < 18 ? "day" : "evening";
  const first = (user.name || user.username).split(/\s+/)[0];

  const recs = useMemo(() => {
    const list: { item: DriveItem; shared?: boolean }[] = (recent.data?.value ?? []).slice(0, 4).map((item) => ({ item }));
    for (const item of shared.data?.value ?? []) if (list.length < 4) list.push({ item, shared: true });
    return list;
  }, [recent.data, shared.data]);

  async function create(key: (typeof CREATE)[number]["key"], ext: string) {
    if (key === "email") return router.push("/mail?compose=new");
    if (key === "note") return router.push("/notes?new=1");
    setBusy(key);
    try {
      const it = await createEmptyFile(`${t(`newFileName.${key}`)}.${ext}`);
      void revalidate("/me/drive");
      router.push(openItemHref(it));
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function onUpload(files: FileList | null) {
    if (!files?.length) return;
    for (const file of Array.from(files)) {
      try {
        await uploadFile(file);
        toast("success", file.name);
      } catch (e) {
        toast("error", `${file.name}: ${(e as Error).message}`);
      }
    }
    void revalidate("/me/drive");
  }

  return (
    <div className={s.wrap}>
      <main className={s.main}>
        <div className={s.inner}>
          <div className={s.head}>
            <h1 className={`ic-h1 ${s.title}`}>{t(`greeting.${greetKey}`, { name: first })}</h1>
            <a href="#create-new" className="ic-btn ic-btn-primary ic-btn-lg"><Plus />{t("create")}</a>
            <button type="button" className="ic-btn ic-btn-secondary ic-btn-lg" onClick={() => fileInput.current?.click()}><Upload />{t("upload")}</button>
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => { void onUpload(e.target.files); e.target.value = ""; }} />
          </div>

          <section id="create-new" aria-label={t("createNew")} className={s.create}>
            {CREATE.map((c) => (
              <button key={c.key} type="button" className={`ic-card ${s.createTile}`} onClick={() => create(c.key, c.ext)} disabled={busy === c.key} aria-busy={busy === c.key}>
                <span className={s.createLetter} style={{ background: `hsl(var(${c.tile}))` }} aria-hidden="true">{c.letter}</span>
                <span className={s.createText}>
                  <span className={s.createName}>{t(`newItems.${c.key}`)}</span>
                  <span className="ic-label">{t(`newItems.${c.key}Hint`)}</span>
                </span>
              </button>
            ))}
          </section>

          <div className={s.duo}>
            <TodayCard />
            <UnreadCard />
          </div>

          <section className={s.section} aria-labelledby="rec-h">
            <h2 id="rec-h" className="ic-h2">{t("recommended")}</h2>
            <div className={s.recs}>
              {recent.isLoading && !recent.data && [0, 1, 2, 3].map((i) => <div key={i} className={`ic-card ${s.rec}`}><Skeleton h={150} /></div>)}
              {recs.map(({ item, shared: sh }) => {
                const by = item.lastModifiedBy?.user?.displayName ?? item.createdBy?.user?.displayName ?? "";
                const when = item.lastModifiedDateTime ? f.relative(new Date(item.lastModifiedDateTime)) : "";
                const mine = !by || by === user.name;
                return (
                  <Link key={item.id} href={openItemHref(item)} className={`ic-card ic-card-hover ${s.rec}`}>
                    <span className={s.recReason}>
                      <span className={s.recAvatar} aria-hidden="true">{initials(by || user.name)}</span>
                      <span className="ic-ellipsis">{sh ? t("recommendedReason.shared") : mine ? t("recommendedReason.modifiedByYou", { when }) : t("recommendedReason.modifiedBy", { name: by, when })}</span>
                    </span>
                    <span className={s.recPreview} aria-hidden="true">
                      <span style={{ width: "60%" }} /><span style={{ width: "85%" }} /><span style={{ width: "75%" }} /><span style={{ width: "40%" }} />
                    </span>
                    <span className={s.recName}>
                      <FileTile name={item.name} folder={!!item.folder} size={20} />
                      <span className="ic-ellipsis">{item.name}</span>
                    </span>
                  </Link>
                );
              })}
            </div>
            {!recent.isLoading && recs.length === 0 && !recent.error && <EmptyState compact title={t("noRecent")} text={t("noRecentHint")} />}
          </section>

          <section className={`ic-card ${s.files}`}>
            <div role="tablist" aria-label={t("fileViews")} className={`ic-tabs ${s.tabs}`}>
              {(["recent", "shared"] as Tab[]).map((k) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k} className="ic-tab" onClick={() => setTab(k)}>
                  {t(k === "recent" ? "tabRecent" : "tabShared")}
                </button>
              ))}
            </div>
            <div role="tabpanel">
              <FileTable query={tab === "recent" ? recent : shared} shared={tab === "shared"} />
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

function pathOf(it: DriveItem, t: (k: string) => string): string {
  const p = it.parentReference?.path ?? "";
  const rel = p.includes("root:") ? p.split("root:")[1] : "";
  return [t("pathMyFiles"), ...rel.split("/").filter(Boolean)].join(" › ");
}

function FileTable({ query, shared }: { query: ReturnType<typeof useGraph<Page<DriveItem>>>; shared: boolean }) {
  const t = useTranslations("home");
  const tc = useTranslations("common");
  const f = useFormatters();
  const { user } = useShell();
  if (query.error) return <ErrorState compact error={query.error} onRetry={() => query.mutate()} />;
  if (!query.data) return <SkeletonRows rows={5} />;
  const items = query.data.value ?? [];
  if (!items.length) return <EmptyState compact title={shared ? t("noShared") : t("noRecent")} text={shared ? undefined : t("noRecentHint")} />;
  return (
    <div className="ic-table-wrap">
      <table className={`ic-table ${s.table}`}>
        <thead>
          <tr>
            <th>{t("colName")}</th>
            <th>{t("colOpened")}</th>
            <th>{t("colOwner")}</th>
            <th>{t("colActivity")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => {
            const owner = it.createdBy?.user?.displayName ?? it.remoteItem?.createdBy?.user?.displayName ?? "";
            const by = it.lastModifiedBy?.user?.displayName ?? owner;
            const mine = !by || by === user.name;
            const when = it.lastModifiedDateTime ?? it.remoteItem?.lastModifiedDateTime;
            return (
              <tr key={it.id}>
                <td>
                  <Link href={openItemHref(it)} className={s.fileCell}>
                    <FileTile name={it.name} folder={!!(it.folder ?? it.remoteItem?.folder)} />
                    <span className={s.fileName}>
                      <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{it.name}</span>
                      <span className="ic-label ic-ellipsis">{shared ? t("pathShared") : pathOf(it, t)}</span>
                    </span>
                  </Link>
                </td>
                <td className="ic-muted">{when ? f.relative(new Date(when)) : ""}</td>
                <td className="ic-muted">{!owner || owner === user.name ? tc("you") : owner}</td>
                <td className="ic-muted">{shared ? t("activityShared") : mine ? t("activityYouEdited") : t("activityEdited", { name: by })}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TodayCard() {
  const t = useTranslations("home");
  const f = useFormatters();
  const from = startOfDay(f.now, f.timeZone).toISOString();
  const to = startOfDay(f.now, f.timeZone, 1).toISOString();
  const q = useGraph<Page<Event>>(`/me/calendarView?startDateTime=${from}&endDateTime=${to}&$top=12&$orderby=start/dateTime`);
  return (
    <section className={`ic-card ${s.mini}`} aria-labelledby="today-h">
      <div className={s.miniHead}>
        <CalendarDays aria-hidden="true" />
        <h2 id="today-h" className="ic-h3" style={{ flex: 1 }}>{t("today")}</h2>
        <Link href="/calendar" className={s.miniLink}>{t("openCalendar")}</Link>
      </div>
      {q.error ? <ErrorState compact error={q.error} onRetry={() => q.mutate()} /> : !q.data ? <SkeletonRows rows={2} /> : !q.data.value.length ? (
        <p className={s.miniEmpty}>{t("todayEmpty")}</p>
      ) : (
        <ul className={s.miniList}>
          {q.data.value.filter((e) => !e.isCancelled).map((e) => {
            const st = graphDate(e.start);
            return (
              <li key={e.id}>
                <Link href={`/calendar?date=${encodeURIComponent(from.slice(0, 10))}&event=${encodeURIComponent(e.id)}`} className={s.eventRow}>
                  <span className={s.eventTime}>{e.isAllDay ? t("allDay") : st ? f.time(st) : ""}</span>
                  <span className={s.eventText}>
                    <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{e.subject}</span>
                    {e.location?.displayName && <span className="ic-label ic-ellipsis">{e.location.displayName}</span>}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function UnreadCard() {
  const t = useTranslations("home");
  const f = useFormatters();
  const q = useGraph<Page<Message>>("/me/mailFolders/inbox/messages?$filter=isRead eq false&$top=5&$select=id,subject,from,receivedDateTime,bodyPreview");
  return (
    <section className={`ic-card ${s.mini}`} aria-labelledby="mail-h">
      <div className={s.miniHead}>
        <Mail aria-hidden="true" />
        <h2 id="mail-h" className="ic-h3" style={{ flex: 1 }}>{t("newMail")}</h2>
        <Link href="/mail" className={s.miniLink}>{t("openMail")}</Link>
      </div>
      {q.error ? <ErrorState compact error={q.error} onRetry={() => q.mutate()} /> : !q.data ? <SkeletonRows rows={2} avatar /> : !q.data.value.length ? (
        <p className={s.miniEmpty}>{t("newMailEmpty")}</p>
      ) : (
        <ul className={s.miniList}>
          {q.data.value.map((m) => (
            <li key={m.id}>
              <Link href={`/mail?folder=inbox&message=${encodeURIComponent(m.id)}`} className={s.mailRow}>
                <Avatar name={m.from?.emailAddress.name} email={m.from?.emailAddress.address} size={28} />
                <span className={s.eventText}>
                  <span className={s.mailTop}>
                    <span className="ic-ellipsis" style={{ fontWeight: 600, flex: 1 }}>{m.from?.emailAddress.name || m.from?.emailAddress.address}</span>
                    {m.receivedDateTime && <span className="ic-label">{f.listDate(new Date(m.receivedDateTime))}</span>}
                  </span>
                  <span className="ic-ellipsis" style={{ color: "hsl(var(--primary-text))", fontWeight: 600 }}>{m.subject}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
