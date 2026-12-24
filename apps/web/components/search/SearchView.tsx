"use client";
// Suche nach dem Search-Entwurf: POST /search/query über Mail, Termine, Dateien und Personen,
// Reiter mit Anzahl, Personen-Karten, gemeinsame Trefferliste mit Hervorhebung, Filter rechts.
import { Search as SearchIcon } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import useSWR from "swr";
import { Avatar, EmptyState, ErrorState, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { ICONS } from "@/lib/apps";
import { openItemHref } from "@/lib/files-open";
import { dayKey, useFormatters } from "@/lib/format";
import { graph, graphDate, GraphError } from "@/lib/graph";
import type { DriveItem, SearchResponse } from "@/lib/types";
import s from "./Search.module.css";

type Kind = "message" | "event" | "driveItem" | "person";
const KINDS: Kind[] = ["message", "driveItem", "event", "person"];
type Tab = "all" | Kind;
type Res = Record<string, unknown> & { "@odata.type": string; id: string };
interface Hit { kind: Kind; id: string; summary: string; r: Res }

const ICON: Record<Kind, string> = {
  message: ICONS.mail,
  event: ICONS.calendar,
  driveItem: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6",
  person: ICONS.people,
};
const TILE: Record<Kind, string> = { message: "--tile-mail", event: "--tile-teal", driveItem: "--tile-doc", person: "--tile-note" };

/** Graph-Hervorhebung <c0>…</c0> sicher als React-Knoten. */
export function Highlighted({ text }: { text: string }) {
  const dec = (x: string) => x.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  // <ddd/> markiert Kürzungen (Graph-Format) und wird als Auslassungszeichen gezeigt
  const parts = text.replace(/<ddd\/>/g, "…").split(/(<c0>[\s\S]*?<\/c0>)/g).filter(Boolean);
  return <>{parts.map((p, i) => (p.startsWith("<c0>") ? <mark key={i}>{dec(p.slice(4, -5))}</mark> : <span key={i}>{dec(p.replace(/<\/?c0>/g, ""))}</span>))}</>;
}

async function runSearch(q: string): Promise<Hit[]> {
  const res = await graph<SearchResponse<Res>>("/search/query", {
    method: "POST",
    body: { requests: KINDS.map((k) => ({ entityTypes: [k], query: { queryString: q }, from: 0, size: 25 })) },
  });
  return res.value.flatMap((v, i) => v.hitsContainers.flatMap((c) => c.hits.map((h) => ({ kind: KINDS[i], id: h.hitId, summary: h.summary, r: h.resource as Res }))));
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const addr = (v: unknown) => (v as { emailAddress?: { name?: string; address?: string } } | undefined)?.emailAddress;

export function SearchView() {
  const t = useTranslations("search");
  const f = useFormatters();
  const q = (useSearchParams().get("q") ?? "").trim();
  const [tab, setTab] = useState<Tab>("all");
  const [range, setRange] = useState<"any" | "7" | "30" | "365">("any");
  const [who, setWho] = useState("");
  const [on, setOn] = useState<Record<Kind, boolean>>({ message: true, driveItem: true, event: true, person: true });
  const { data, error, isLoading, mutate } = useSWR<Hit[], GraphError>(q ? ["search", q] : null, () => runSearch(q), { revalidateOnFocus: false, keepPreviousData: false });

  const when = (h: Hit): Date | undefined => {
    if (h.kind === "message") return graphDate(str(h.r.receivedDateTime));
    if (h.kind === "event") return graphDate(h.r.start as { dateTime: string });
    if (h.kind === "driveItem") return graphDate(str(h.r.lastModifiedDateTime));
    return undefined;
  };
  const whoOf = (h: Hit): string => {
    if (h.kind === "message") { const a = addr(h.r.from); return `${a?.name ?? ""} ${a?.address ?? ""}`; }
    if (h.kind === "event") { const a = addr(h.r.organizer); return `${a?.name ?? ""} ${a?.address ?? ""}`; }
    if (h.kind === "driveItem") { const it = h.r as unknown as DriveItem; return `${it.createdBy?.user?.displayName ?? ""} ${it.lastModifiedBy?.user?.displayName ?? ""}`; }
    return str(h.r.displayName);
  };

  const filtered = useMemo(() => {
    const min = range === "any" ? 0 : f.now.getTime() - Number(range) * 86400000;
    return (data ?? []).filter((h) => on[h.kind])
      .filter((h) => { const d = when(h); return !min || !d || d.getTime() >= min; })
      .filter((h) => !who.trim() || whoOf(h).toLowerCase().includes(who.trim().toLowerCase()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, on, range, who, f.now]);

  const count = (k: Tab) => (k === "all" ? filtered.length : filtered.filter((h) => h.kind === k).length);
  const totals = (k: Kind) => (data ?? []).filter((h) => h.kind === k).length;
  const people = filtered.filter((h) => h.kind === "person");
  const list = filtered.filter((h) => h.kind !== "person" && (tab === "all" || tab === h.kind));

  const href = (h: Hit): string => {
    if (h.kind === "message") return `/mail?${new URLSearchParams({ ...(str(h.r.parentFolderId) ? { folder: str(h.r.parentFolderId) } : {}), message: h.id })}`;
    if (h.kind === "event") { const d = when(h); return `/calendar?${new URLSearchParams({ event: h.id, ...(d ? { date: dayKey(d, f.timeZone) } : {}) })}`; }
    if (h.kind === "driveItem") return openItemHref(h.r as unknown as DriveItem);
    return `/people?contact=${encodeURIComponent(h.id)}`;
  };
  const title = (h: Hit) => str(h.r.subject) || str(h.r.name) || str(h.r.displayName) || t("untitled");
  const meta = (h: Hit) => {
    const d = when(h);
    if (h.kind === "message") { const a = addr(h.r.from); return [t("kind.message"), a?.name || a?.address, d && f.listDate(d)]; }
    if (h.kind === "event") { const loc = (h.r.location as { displayName?: string } | undefined)?.displayName; return [t("kind.event"), loc, d && (h.r.isAllDay ? f.date(d) : f.dateTime(d))]; }
    const it = h.r as unknown as DriveItem;
    const p = it.parentReference?.path?.split("root:")[1];
    return [t("kind.driveItem"), [t("myFiles"), ...(p ?? "").split("/").filter(Boolean)].join(" › "), it.lastModifiedBy?.user?.displayName ? t("editedBy", { name: it.lastModifiedBy.user.displayName }) : null, d && f.listDate(d)];
  };

  if (!q) {
    return (
      <div className={s.wrap}>
        <EmptyState icon={<SearchIcon />} title={t("emptyTitle")} text={t("emptyText")} />
      </div>
    );
  }

  return (
    <div className={s.wrap}>
      <div className={s.head}>
        <h1 className={s.title}>{t("resultsFor", { q })}</h1>
        <div role="tablist" aria-label={t("types")} className={`ic-tabs ic-tabs-md ${s.tabs}`}>
          {(["all", ...KINDS] as Tab[]).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className="ic-tab" onClick={() => setTab(k)}>
              {t(`tab.${k}`)} <span className={s.count}>{data ? count(k) : ""}</span>
            </button>
          ))}
        </div>
      </div>
      <div className={s.body}>
        <main className={s.main}>
          {error ? <ErrorState error={error} onRetry={() => mutate()} /> : isLoading || !data ? (
            <div className="ic-card"><SkeletonRows rows={6} /></div>
          ) : filtered.length === 0 ? (
            <div className="ic-card"><EmptyState icon={<SearchIcon />} title={t("noResults", { q })} text={t("noResultsHint")} /></div>
          ) : (
            <>
              {(tab === "all" || tab === "person") && people.length > 0 && (
                <section className={s.people}>
                  <h2 className={s.sectionTitle}>{t("tab.person")}</h2>
                  <div className={s.peopleRow}>
                    {people.map((h) => {
                      const mail = (h.r.scoredEmailAddresses as { address?: string }[] | undefined)?.[0]?.address;
                      return (
                        <Link key={h.id} href={href(h)} className={`ic-card-hover ${s.personCard}`}>
                          <Avatar name={str(h.r.displayName)} email={mail} size={36} />
                          <span className={s.personText}>
                            <span className={s.personName}>{str(h.r.displayName)}</span>
                            <span className="ic-label ic-ellipsis">{h.summary ? <Highlighted text={h.summary} /> : [str(h.r.jobTitle), str(h.r.companyName), mail].filter(Boolean).join(" · ")}</span>
                          </span>
                        </Link>
                      );
                    })}
                  </div>
                </section>
              )}
              {tab !== "person" && (
                list.length === 0 ? <div className="ic-card"><EmptyState compact icon={<SearchIcon />} title={t("noResultsTab")} /></div> : (
                  <section className={`ic-card ${s.results}`} aria-label={t("results")}>
                    {list.map((h) => (
                      <Link key={`${h.kind}-${h.id}`} href={href(h)} className={s.result}>
                        <span className={s.resultTile} style={{ background: `hsl(var(${TILE[h.kind]}))` }} aria-hidden="true"><PathIcon d={ICON[h.kind]} size={16} /></span>
                        <span className={s.resultText}>
                          <span className={s.resultTitle}>{title(h)}</span>
                          {h.summary && <span className={s.snippet}><Highlighted text={h.summary} /></span>}
                          <span className="ic-label">{meta(h).filter(Boolean).join(" · ")}</span>
                        </span>
                      </Link>
                    ))}
                  </section>
                )
              )}
            </>
          )}
        </main>

        <aside className={`ic-card ${s.filters}`} aria-label={t("filters")}>
          <h2 className={s.filtersTitle}>{t("filters")}</h2>
          <label className={s.filterField}>{t("date")}
            <select className="ic-select" value={range} onChange={(e) => setRange(e.target.value as typeof range)}>
              <option value="any">{t("anyTime")}</option>
              <option value="7">{t("lastDays", { days: 7 })}</option>
              <option value="30">{t("lastDays", { days: 30 })}</option>
              <option value="365">{t("lastYear")}</option>
            </select>
          </label>
          <label className={s.filterField}>{t("fromOwner")}
            <input className="ic-input" value={who} onChange={(e) => setWho(e.target.value)} placeholder={t("anyone")} />
          </label>
          <fieldset className={s.fieldset}>
            <legend className={s.legend}>{t("location")}</legend>
            {KINDS.map((k) => (
              <label key={k} className="ic-check">
                <input type="checkbox" checked={on[k]} onChange={(e) => setOn({ ...on, [k]: e.target.checked })} />
                <span style={{ flex: 1 }}>{t(`loc.${k}`)}</span>
                <span className="ic-label">{data ? totals(k) : ""}</span>
              </label>
            ))}
          </fieldset>
          <span className="ic-label">{t("filtersHint")}</span>
        </aside>
      </div>
    </div>
  );
}
