"use client";
// Nachrichtenliste: Reiter Relevant/Sonstige, Filter, Gruppen nach Datum, Unterhaltungen, Tastatur, Drag & Drop.
import { Check, ChevronDown, Flag, Mail as MailIcon, MailOpen, Menu as Menu2, Paperclip, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Avatar, EmptyState, ErrorState, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { Menu, MenuItem } from "@/components/ui/overlay";
import { dayKey, startOfDay, useFormatters } from "@/lib/format";
import type { Message } from "@/lib/types";
import { DRAG_TYPE } from "./FolderPane";
import { MAIL_ICONS } from "./folders";
import type { ListFilter } from "./useMail";
import s from "./Mail.module.css";

export type Inbox = "focused" | "other";

export interface ListItem { m: Message; count: number; ids: string[] }

export function groupConversations(list: Message[], on: boolean): ListItem[] {
  if (!on) return list.map((m) => ({ m, count: 1, ids: [m.id] }));
  const map = new Map<string, ListItem>();
  const out: ListItem[] = [];
  for (const m of list) {
    const k = m.conversationId ?? m.id;
    const hit = map.get(k);
    if (hit) { hit.count++; hit.ids.push(m.id); if (!m.isRead) hit.m = { ...hit.m, isRead: false }; continue; }
    const it = { m, count: 1, ids: [m.id] };
    map.set(k, it);
    out.push(it);
  }
  return out;
}

export function MessageList({ items, loading, error, onRetry, selected, onSelect, onOpen, tab, onTab, showTabs = true, filter, onFilter, searching, folderLabel, onFolders, sentLike, onToggleRead, onToggleFlag, onDelete, onLoadMore, hasMore, loadingMore, emptyTitle }: {
  items: ListItem[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  selected: string | null;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  tab: Inbox;
  onTab: (t: Inbox) => void;
  /** Reiter Relevant/Sonstige (nur Posteingang, nicht bei der Suche) */
  showTabs?: boolean;
  filter: ListFilter;
  onFilter: (f: ListFilter) => void;
  searching: string;
  folderLabel: string;
  /** Schmale Bildschirme: Ordnertitel als Knopf, öffnet die Ordnerleiste als Schublade */
  onFolders?: () => void;
  sentLike: boolean;
  onToggleRead: (m: Message) => void;
  onToggleFlag: (m: Message) => void;
  onDelete: (m: Message) => void;
  onLoadMore: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  emptyTitle?: string;
}) {
  const t = useTranslations("mail");
  const f = useFormatters();
  const listRef = useRef<HTMLDivElement>(null);
  const filterBtn = useRef<HTMLButtonElement>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const sentinel = useRef<HTMLDivElement>(null);

  // Nachladen, wenn das Listenende sichtbar wird
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasMore) return;
    const io = new IntersectionObserver((e) => { if (e[0]?.isIntersecting && !loadingMore) onLoadMore(); }, { root: listRef.current, rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loadingMore, onLoadMore]);

  const groups = useMemo(() => {
    const now = f.now;
    const today = dayKey(now, f.timeZone);
    const yesterday = dayKey(new Date(now.getTime() - 86400000), f.timeZone);
    const weekStartDay = f.week.firstDay % 7;
    const todayStart = startOfDay(now, f.timeZone);
    // Wochentag in der Zone des Benutzers (0 = Sonntag)
    const dow = Math.max(0, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(new Intl.DateTimeFormat("en-US", { timeZone: f.timeZone, weekday: "short" }).format(now)));
    const back = (dow - weekStartDay + 7) % 7;
    const weekStart = startOfDay(todayStart, f.timeZone, -back).getTime();
    const lastWeekStart = weekStart - 7 * 86400000;
    const out: { key: string; label: string; items: ListItem[] }[] = [];
    for (const it of items) {
      const d = it.m.receivedDateTime ? new Date(it.m.receivedDateTime) : now;
      const k = dayKey(d, f.timeZone);
      let key: string, label: string;
      if (k === today) { key = "today"; label = t("group.today"); }
      else if (k === yesterday) { key = "yesterday"; label = t("group.yesterday"); }
      else if (d.getTime() >= weekStart) { key = "week"; label = t("group.thisWeek"); }
      else if (d.getTime() >= lastWeekStart) { key = "lastweek"; label = t("group.lastWeek"); }
      else { key = k.slice(0, 7); label = new Intl.DateTimeFormat(f.locale, { month: "long", year: "numeric", timeZone: f.timeZone }).format(d); }
      const g = out[out.length - 1];
      if (g?.key === key) g.items.push(it);
      else out.push({ key, label, items: [it] });
    }
    return out;
  }, [items, f, t]);

  const flat = items.map((i) => i.m.id);
  const onKey = (e: KeyboardEvent) => {
    const i = selected ? flat.indexOf(selected) : -1;
    if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); const n = flat[Math.min(i + 1, flat.length - 1)]; if (n) { onSelect(n); focusRow(n); } }
    else if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); const n = flat[Math.max(i - 1, 0)]; if (n) { onSelect(n); focusRow(n); } }
    else if (e.key === "Home") { e.preventDefault(); if (flat[0]) { onSelect(flat[0]); focusRow(flat[0]); } }
    else if (e.key === "End") { e.preventDefault(); const n = flat[flat.length - 1]; if (n) { onSelect(n); focusRow(n); } }
    else if (e.key === "Enter" && selected) { e.preventDefault(); onOpen(selected); }
  };
  const focusRow = (id: string) => requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus());

  const empty = !loading && !error && items.length === 0;
  const filterLabels: Record<ListFilter, string> = { all: t("filter.all"), unread: t("filter.unread"), flagged: t("filter.flagged"), attachments: t("filter.attachments") };

  return (
    <section className={s.list} aria-label={t("list.label")}>
      <div className={s.listHead}>
        <h1 className={s.listTitle}>
          {onFolders ? (
            <button type="button" className={s.folderSwitch} aria-haspopup="dialog" aria-label={`${folderLabel} – ${t("folder.show")}`} onClick={onFolders}>
              <Menu2 aria-hidden="true" /><span className="ic-ellipsis">{folderLabel}</span><ChevronDown aria-hidden="true" />
            </button>
          ) : folderLabel}
        </h1>
        {showTabs ? (
          <div role="tablist" aria-label={t("list.views")} className={`ic-tabs ic-tabs-md ${s.listTabs}`}>
            <button type="button" role="tab" aria-selected={tab === "focused"} className="ic-tab" onClick={() => onTab("focused")}>{t("list.focused")}</button>
            <button type="button" role="tab" aria-selected={tab === "other"} className="ic-tab" onClick={() => onTab("other")}>{t("list.other")}</button>
          </div>
        ) : <span className={s.listTabs} />}
        <button ref={filterBtn} type="button" className={`ic-iconbtn ${filter !== "all" ? "is-link" : ""}`} aria-label={t("filter.label", { current: filterLabels[filter] })} title={filterLabels[filter]} aria-haspopup="menu" aria-expanded={filterOpen} onClick={() => setFilterOpen((v) => !v)}>
          <PathIcon d={MAIL_ICONS.filter} />
        </button>
        <Menu anchor={filterBtn} open={filterOpen} onClose={() => setFilterOpen(false)} align="end" label={t("filter.title")}>
          {(Object.keys(filterLabels) as ListFilter[]).map((k) => (
            <MenuItem key={k} icon={filter === k ? <Check /> : <span style={{ width: 14 }} />} onSelect={() => onFilter(k)}>{filterLabels[k]}</MenuItem>
          ))}
        </Menu>
      </div>
      {searching && <div className={s.searchInfo} role="status">{t("list.searchResults", { q: searching })}</div>}
      <div ref={listRef} className={s.listScroll} role="listbox" aria-label={folderLabel} tabIndex={-1} onKeyDown={onKey}>
        {error ? <ErrorState error={error} onRetry={onRetry} /> : loading && !items.length ? <SkeletonRows rows={8} avatar /> : null}
        {empty && (
          showTabs && tab === "other"
            ? <EmptyState compact icon={<MailOpen />} title={t("list.otherEmpty")} text={t("list.otherEmptyText")} />
            : <EmptyState compact icon={<MailIcon />} title={emptyTitle ?? (searching ? t("list.noResults") : t("list.empty"))} text={searching ? t("list.noResultsText") : filter !== "all" ? t("list.emptyFiltered") : undefined} />
        )}
        {groups.map((g) => (
          <div key={g.key} role="group" aria-label={g.label}>
            <div className={s.group}>{g.label}</div>
            {g.items.map(({ m, count }) => {
              const sel = m.id === selected;
              const who = sentLike ? (m.toRecipients ?? []).map((r) => r.emailAddress.name || r.emailAddress.address).join(", ") : m.from?.emailAddress.name || m.from?.emailAddress.address || "";
              const av = sentLike ? m.toRecipients?.[0]?.emailAddress : m.from?.emailAddress;
              const unread = !m.isRead;
              const flagged = m.flag?.flagStatus === "flagged";
              return (
                <div
                  key={m.id}
                  data-id={m.id}
                  role="option"
                  aria-selected={sel}
                  tabIndex={sel || (!selected && m === items[0]?.m) ? 0 : -1}
                  className={`${s.row} ${sel ? s.rowSelected : ""} ${unread ? s.rowUnread : ""}`}
                  draggable
                  onDragStart={(e) => { e.dataTransfer.setData(DRAG_TYPE, m.id); e.dataTransfer.effectAllowed = "move"; }}
                  onClick={() => onSelect(m.id)}
                  onDoubleClick={() => onOpen(m.id)}
                >
                  <Avatar name={av?.name} email={av?.address} size={32} />
                  <span className={s.rowText}>
                    <span className={s.rowLine}>
                      <span className={`ic-ellipsis ${s.rowFrom}`}>
                        {m.isDraft && <span className={s.draftTag}>{t("list.draft")} </span>}
                        {who || t("list.noRecipient")}
                      </span>
                      {count > 1 && <span className={s.convCount} aria-label={t("list.inConversation", { count })}>{count}</span>}
                    </span>
                    <span className={s.rowLine}>
                      <span className={`ic-ellipsis ${s.rowSubject}`}>{m.importance === "high" && <span className={s.important} aria-label={t("list.important")}>!</span>}{m.subject || t("noSubject")}</span>
                      {m.hasAttachments && <Paperclip className={s.rowIcon} aria-label={t("list.hasAttachments")} />}
                      {flagged && <Flag className={`${s.rowIcon} ${s.rowFlag}`} aria-label={t("flagged")} />}
                      {m.receivedDateTime && <time className={s.rowTime} dateTime={m.receivedDateTime}>{f.listDate(new Date(m.receivedDateTime))}</time>}
                    </span>
                    <span className={`ic-ellipsis ${s.rowPreview}`}>{m.bodyPreview || " "}</span>
                  </span>
                  <span className={s.rowActions} onClick={(e) => e.stopPropagation()}>
                    <button type="button" tabIndex={-1} className="ic-iconbtn ic-iconbtn-sm" aria-label={unread ? t("cmd.markRead") : t("cmd.markUnread")} title={unread ? t("cmd.markRead") : t("cmd.markUnread")} onClick={() => onToggleRead(m)}>{unread ? <MailOpen /> : <MailIcon />}</button>
                    <button type="button" tabIndex={-1} className="ic-iconbtn ic-iconbtn-sm" aria-label={flagged ? t("cmd.unflag") : t("cmd.flag")} title={flagged ? t("cmd.unflag") : t("cmd.flag")} onClick={() => onToggleFlag(m)}><Flag /></button>
                    <button type="button" tabIndex={-1} className="ic-iconbtn ic-iconbtn-sm" aria-label={t("cmd.delete")} title={t("cmd.delete")} onClick={() => onDelete(m)}><Trash2 /></button>
                  </span>
                </div>
              );
            })}
          </div>
        ))}
        {hasMore && <div ref={sentinel} className={s.more}>{loadingMore ? <SkeletonRows rows={2} avatar /> : <button type="button" className="ic-btn ic-btn-ghost" onClick={onLoadMore}>{t("list.loadMore")}</button>}</div>}
      </div>
    </section>
  );
}
