"use client";
// Aufgaben (Entwurf Tasks): links Ansichten und Listen, rechts Board (Spalten je Status) oder Liste.
import { AlertCircle, CalendarDays, Check, Filter, MoreHorizontal, Plus, Sun, User } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShell, useSuiteSearch } from "@/components/shell/ShellContext";
import { Avatar, EmptyState, ErrorState, Skeleton, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, Dialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import { dayKey, useFormatters } from "@/lib/format";
import { graph } from "@/lib/graph";
import type { TodoTaskList } from "@/lib/types";
import { COLUMNS, STATUSES, listShort, listTile, patchTask, refreshLists, refreshTasks, useAllTasks, useTaskLists, type Status, type TaskItem } from "./data";
import { TaskDialog } from "./TaskDialog";
import s from "./Tasks.module.css";

type View = { kind: "list"; id: string } | { kind: "myday" } | { kind: "assigned" };
type Tab = "board" | "list";
type Group = "status" | "due" | "importance";

export function TasksView() {
  const t = useTranslations("tasks");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const lists = useTaskLists();
  const all = useAllTasks(lists.data?.value, f.timeZone);
  const [view, setView] = useState<View>(() => {
    const v = params.get("view");
    if (v === "myday" || v === "assigned") return { kind: v };
    const l = params.get("list");
    return l ? { kind: "list", id: l } : { kind: "assigned" };
  });
  const [tab, setTab] = useState<Tab>(params.get("tab") === "list" ? "list" : "board");
  const [group, setGroup] = useState<Group>("status");
  const [query, setQuery] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [editing, setEditing] = useState<TaskItem | null>(null);
  const [creating, setCreating] = useState<{ status: Status; due?: string } | null>(null);
  const [newList, setNewList] = useState(false);
  const today = dayKey(f.now, f.timeZone);

  useSuiteSearch((q) => setQuery(q));

  // Erste Liste wählen, wenn keine gewählt ist
  useEffect(() => {
    const ls = lists.data?.value;
    if (!ls) return;
    if (view.kind === "list" && !ls.some((l) => l.id === view.id)) setView(ls[0] ? { kind: "list", id: ls[0].id } : { kind: "assigned" });
    if (!params.get("view") && !params.get("list") && ls[0] && view.kind === "assigned") setView({ kind: "list", id: (ls.find((l) => l.wellknownListName === "defaultList") ?? ls[0]).id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lists.data]);

  useEffect(() => {
    const q = new URLSearchParams();
    if (view.kind === "list") q.set("list", view.id); else q.set("view", view.kind);
    if (tab === "list") q.set("tab", "list");
    router.replace(`${pathname}?${q}`, { scroll: false });
  }, [view, tab, router, pathname]);

  const listsArr = lists.data?.value ?? [];
  const current = view.kind === "list" ? listsArr.find((l) => l.id === view.id) : undefined;
  const currentIndex = current ? listsArr.indexOf(current) : 0;
  const tasks = useMemo(() => {
    let v = all.data ?? [];
    if (view.kind === "list") v = v.filter((x) => x.listId === view.id);
    if (view.kind === "myday") v = v.filter((x) => x.dueKey === today || (x.dueKey && x.dueKey < today && x.status !== "completed"));
    if (view.kind === "assigned") v = v.filter((x) => x.status !== "completed");
    const q = query.trim().toLowerCase();
    if (q) v = v.filter((x) => x.title.toLowerCase().includes(q) || (x.body?.content ?? "").toLowerCase().includes(q) || (x.categories ?? []).some((c) => c.toLowerCase().includes(q)));
    return [...v].sort((a, b) => (a.dueKey ?? "9999").localeCompare(b.dueKey ?? "9999") || (a.title ?? "").localeCompare(b.title ?? ""));
  }, [all.data, view, query, today]);

  const counts = useMemo(() => {
    const v = all.data ?? [];
    return {
      myday: v.filter((x) => x.status !== "completed" && x.dueKey && x.dueKey <= today).length,
      assigned: v.filter((x) => x.status !== "completed").length,
    };
  }, [all.data, today]);

  async function setStatus(task: TaskItem, status: Status) {
    if (task.status === status) return;
    try {
      await patchTask(task, { status });
      void refreshTasks();
    } catch (e) { toast("error", (e as Error).message); }
  }
  async function quickAdd(title: string, status: Status, dueKey?: string) {
    const listId = view.kind === "list" ? view.id : (listsArr.find((l) => l.wellknownListName === "defaultList") ?? listsArr[0])?.id;
    if (!listId || !title.trim()) return;
    try {
      await graph(`/me/todo/lists/${encodeURIComponent(listId)}/tasks`, {
        method: "POST",
        body: { title: title.trim(), status, ...(dueKey ? { dueDateTime: { dateTime: `${dueKey}T00:00:00`, timeZone: f.timeZone } } : view.kind === "myday" ? { dueDateTime: { dateTime: `${today}T00:00:00`, timeZone: f.timeZone } } : {}) },
      });
      void refreshTasks();
    } catch (e) { toast("error", (e as Error).message); }
  }

  const heading = view.kind === "list" ? current?.displayName ?? "" : t(`views.${view.kind}`);
  const open = tasks.filter((x) => x.status !== "completed");
  const nextDue = open.map((x) => x.due).filter(Boolean).sort((a, b) => a!.getTime() - b!.getTime())[0];
  const viewIcon = { myday: <Sun />, assigned: <User /> };

  return (
    <div className={s.page}>
      <nav className={s.nav} aria-label={t("navLabel")}>
        {(["myday", "assigned"] as const).map((k) => (
          <button key={k} type="button" className={`ic-navitem ${view.kind === k ? "is-active" : ""}`} aria-current={view.kind === k ? "page" : undefined} onClick={() => setView({ kind: k })}>
            {viewIcon[k]}
            <span className="ic-ellipsis" style={{ flex: 1 }} title={t(`views.${k}`)}>{t(`views.${k}`)}</span>
            <span className="ic-count">{all.data ? f.number(counts[k]) : ""}</span>
          </button>
        ))}
        <span className={s.navHeading}>{t("lists")}</span>
        {lists.isLoading && [0, 1, 2].map((i) => <Skeleton key={i} h={22} style={{ margin: "7px 10px" }} />)}
        {listsArr.map((l, i) => (
          <button key={l.id} type="button" className={`ic-navitem ${view.kind === "list" && view.id === l.id ? "is-active" : ""}`} aria-current={view.kind === "list" && view.id === l.id ? "page" : undefined} onClick={() => setView({ kind: "list", id: l.id })}>
            <span className={s.listTile} style={{ background: listTile(i) }} aria-hidden="true">{listShort(l.displayName)}</span>
            <span className="ic-ellipsis" style={{ flex: 1 }}>{l.displayName}</span>
          </button>
        ))}
        <button type="button" className="ic-pane-link" onClick={() => setNewList(true)}>{t("newList")}</button>
      </nav>

      <main className={s.main}>
        <div className={s.header}>
          <div className={s.headRow}>
            {view.kind === "list" ? (
              <span className={s.bigTile} style={{ background: listTile(currentIndex) }} aria-hidden="true">{listShort(heading || "?")}</span>
            ) : (
              <span className={s.bigTile} style={{ background: "hsl(var(--primary-strong))" }} aria-hidden="true">{viewIcon[view.kind]}</span>
            )}
            <div style={{ flex: "1 1 220px", minWidth: 0 }}>
              <h1 className={s.title}>{heading}</h1>
              <span className="ic-label">
                {[t("taskCount", { count: tasks.length }), nextDue ? t("nextDue", { date: f.dateShort(nextDue) }) : null].filter(Boolean).join(" · ")}
              </span>
            </div>
            <button type="button" className="ic-btn ic-btn-primary" disabled={!listsArr.length} onClick={() => setCreating({ status: "notStarted" })}><Plus />{t("addTask")}</button>
            <button type="button" className="ic-btn ic-btn-secondary" aria-pressed={showFilter} onClick={() => setShowFilter((v) => !v)}><Filter />{tc("filter")}</button>
            {tab === "board" && (
              <label className={s.groupBy}>
                {t("groupBy")}
                <select className="ic-select" value={group} onChange={(e) => setGroup(e.target.value as Group)}>
                  <option value="status">{t("group.status")}</option>
                  <option value="due">{t("group.due")}</option>
                  <option value="importance">{t("group.importance")}</option>
                </select>
              </label>
            )}
            {current && <ListMenu list={current} onDeleted={() => setView({ kind: "assigned" })} />}
          </div>
          {showFilter && (
            <div className={s.filterRow}>
              <label htmlFor="task-filter" className="ic-sr">{tc("filter")}</label>
              <input id="task-filter" autoFocus className="ic-input" style={{ maxWidth: 360 }} placeholder={t("filterPlaceholder")} value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          )}
          <div role="tablist" aria-label={t("viewTabs")} className="ic-tabs ic-tabs-md">
            {(["board", "list"] as Tab[]).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} className="ic-tab" onClick={() => setTab(k)}>{t(`tabs.${k}`)}</button>
            ))}
          </div>
        </div>

        <div className={s.content}>
          {lists.error || all.error ? (
            <ErrorState error={lists.error ?? all.error} onRetry={() => { void lists.mutate(); void all.mutate(); }} />
          ) : !all.data ? (
            <SkeletonRows rows={6} />
          ) : !listsArr.length ? (
            <EmptyState title={t("noLists")} text={t("noListsHint")}><button type="button" className="ic-btn ic-btn-primary" onClick={() => setNewList(true)}>{t("newList")}</button></EmptyState>
          ) : tab === "board" ? (
            <Board tasks={tasks} group={group} today={today} onOpen={setEditing} onStatus={setStatus} onQuickAdd={quickAdd} showList={view.kind !== "list"} lists={listsArr} />
          ) : (
            <TaskList tasks={tasks} today={today} onOpen={setEditing} onStatus={setStatus} lists={listsArr} showList={view.kind !== "list"} />
          )}
        </div>
      </main>

      {(editing || creating) && (
        <TaskDialog
          task={editing ?? undefined}
          lists={listsArr}
          defaultListId={view.kind === "list" ? view.id : (listsArr.find((l) => l.wellknownListName === "defaultList") ?? listsArr[0])?.id}
          defaultStatus={creating?.status}
          defaultDue={creating?.due ?? (view.kind === "myday" ? today : undefined)}
          onClose={() => { setEditing(null); setCreating(null); }}
        />
      )}
      {newList && <NewListDialog onClose={() => setNewList(false)} onCreated={(l) => setView({ kind: "list", id: l.id })} />}
    </div>
  );
}

function dueTone(key: string | undefined, today: string, done: boolean): "late" | "soon" | "ok" {
  if (!key || done) return "ok";
  if (key < today) return "late";
  const d = (Date.parse(key) - Date.parse(today)) / 86400000;
  return d <= 2 ? "soon" : "ok";
}

function TaskCard({ task, today, onOpen, onStatus, listName }: { task: TaskItem; today: string; onOpen: (t: TaskItem) => void; onStatus: (t: TaskItem, s: Status) => void; listName?: string }) {
  const t = useTranslations("tasks");
  const f = useFormatters();
  const { user } = useShell();
  const done = task.status === "completed";
  const tone = dueTone(task.dueKey, today, done);
  return (
    <article
      className={s.card}
      draggable
      onDragStart={(e) => { e.dataTransfer.setData("text/x-ic-task", `${task.listId}\n${task.id}`); e.dataTransfer.effectAllowed = "move"; }}
      data-done={done || undefined}
    >
      {(task.categories?.[0] || listName) && (
        <span className={s.label} data-cat={hash(task.categories?.[0] ?? listName ?? "") % 4}>{task.categories?.[0] ?? listName}</span>
      )}
      <div className={s.cardTitleRow}>
        <button type="button" className={s.check} role="checkbox" aria-checked={done} aria-label={done ? t("markOpen", { title: task.title }) : t("markDone", { title: task.title })} onClick={() => onStatus(task, done ? "notStarted" : "completed")}>
          {done && <Check />}
        </button>
        <button type="button" className={s.cardTitle} onClick={() => onOpen(task)}>{task.title}</button>
      </div>
      <div className={s.cardMeta}>
        {task.due && (
          <span className={s.due} data-tone={tone}>
            <CalendarDays aria-hidden="true" />
            {new Intl.DateTimeFormat(f.locale, { weekday: "short", day: "numeric", month: "short", timeZone: f.timeZone }).format(task.due)}
          </span>
        )}
        {task.importance === "high" && <span className={s.important} title={t("importance.high")}><AlertCircle aria-hidden="true" /><span className="ic-sr">{t("importance.high")}</span></span>}
        {task.status === "deferred" && <span className={s.deferred}>{t("status.deferred")}</span>}
        <span style={{ flex: 1 }} />
        <Avatar name={user.name} email={user.email} size={26} />
      </div>
    </article>
  );
}

function hash(s: string) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }

function Board({ tasks, group, today, onOpen, onStatus, onQuickAdd, showList, lists }: {
  tasks: TaskItem[]; group: Group; today: string; showList: boolean; lists: TodoTaskList[];
  onOpen: (t: TaskItem) => void; onStatus: (t: TaskItem, s: Status) => void; onQuickAdd: (title: string, s: Status, due?: string) => void;
}) {
  const t = useTranslations("tasks");
  const f = useFormatters();
  const [over, setOver] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const listName = (id: string) => (showList ? lists.find((l) => l.id === id)?.displayName : undefined);

  const cols = useMemo(() => {
    if (group === "status") return COLUMNS.map((c) => ({ key: c.key, label: t(`status.${c.key}`), items: tasks.filter((x) => c.statuses.includes(x.status ?? "notStarted")), status: c.set as Status }));
    if (group === "importance") return (["high", "normal", "low"] as const).map((k) => ({ key: k, label: t(`importance.${k}`), items: tasks.filter((x) => (x.importance ?? "normal") === k), status: undefined }));
    const week = new Date(Date.parse(today) + 7 * 86400000).toISOString().slice(0, 10);
    return [
      { key: "late", label: t("dueGroup.late"), items: tasks.filter((x) => x.dueKey && x.dueKey < today && x.status !== "completed"), status: undefined },
      { key: "today", label: t("dueGroup.today"), items: tasks.filter((x) => x.dueKey === today), status: undefined },
      { key: "week", label: t("dueGroup.week"), items: tasks.filter((x) => x.dueKey && x.dueKey > today && x.dueKey <= week), status: undefined },
      { key: "later", label: t("dueGroup.later"), items: tasks.filter((x) => !x.dueKey || x.dueKey > week || (x.dueKey < today && x.status === "completed")), status: undefined },
    ];
  }, [group, tasks, today, t]);

  const drop = (e: React.DragEvent, status?: Status) => {
    e.preventDefault();
    setOver(null);
    if (!status) return;
    const [listId, id] = e.dataTransfer.getData("text/x-ic-task").split("\n");
    const task = tasks.find((x) => x.id === id && x.listId === listId);
    if (task) onStatus(task, status);
  };

  return (
    <div className={s.board} style={{ ["--cols" as string]: cols.length }}>
      {cols.map((c) => (
        <section
          key={c.key}
          className={s.column}
          aria-labelledby={`col-${c.key}`}
          data-over={over === c.key || undefined}
          onDragOver={(e) => { if (c.status && e.dataTransfer.types.includes("text/x-ic-task")) { e.preventDefault(); setOver(c.key); } }}
          onDragLeave={() => setOver((o) => (o === c.key ? null : o))}
          onDrop={(e) => drop(e, c.status)}
        >
          <div className={s.colHead}>
            <h2 id={`col-${c.key}`} className={s.colTitle}>{c.label}</h2>
            <span className="ic-label">{f.number(c.items.length)}</span>
          </div>
          {c.status && (adding === c.key ? (
            <QuickAdd onDone={(title) => { setAdding(null); if (title) onQuickAdd(title, c.status!); }} />
          ) : (
            <button type="button" className={s.addTask} onClick={() => setAdding(c.key)}><Plus aria-hidden="true" />{t("addTaskShort")}</button>
          ))}
          {c.items.map((task) => <TaskCard key={`${task.listId}-${task.id}`} task={task} today={today} onOpen={onOpen} onStatus={onStatus} listName={listName(task.listId)} />)}
        </section>
      ))}
    </div>
  );
}

function QuickAdd({ onDone }: { onDone: (title: string) => void }) {
  const t = useTranslations("tasks");
  const [v, setV] = useState("");
  return (
    <form className={s.quickAdd} onSubmit={(e) => { e.preventDefault(); onDone(v); }}>
      <label className="ic-sr" htmlFor="quick-task">{t("newTaskTitle")}</label>
      <input id="quick-task" autoFocus className="ic-input" value={v} placeholder={t("newTaskTitle")} onChange={(e) => setV(e.target.value)} onBlur={() => onDone(v)} onKeyDown={(e) => { if (e.key === "Escape") onDone(""); }} />
    </form>
  );
}

function TaskList({ tasks, today, onOpen, onStatus, lists, showList }: { tasks: TaskItem[]; today: string; onOpen: (t: TaskItem) => void; onStatus: (t: TaskItem, s: Status) => void; lists: TodoTaskList[]; showList: boolean }) {
  const t = useTranslations("tasks");
  const f = useFormatters();
  if (!tasks.length) return <EmptyState title={t("empty")} text={t("emptyHint")} />;
  return (
    <div className={`ic-card ${s.tableCard}`}>
      <div className="ic-table-wrap">
        <table className="ic-table">
          <thead>
            <tr>
              <th style={{ width: 40 }}><span className="ic-sr">{t("col.done")}</span></th>
              <th>{t("col.title")}</th>
              {showList && <th>{t("col.list")}</th>}
              <th>{t("col.due")}</th>
              <th>{t("col.importance")}</th>
              <th>{t("col.status")}</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => {
              const done = task.status === "completed";
              return (
                <tr key={`${task.listId}-${task.id}`} data-done={done || undefined} className={s.row}>
                  <td>
                    <button type="button" className={s.check} role="checkbox" aria-checked={done} aria-label={done ? t("markOpen", { title: task.title }) : t("markDone", { title: task.title })} onClick={() => onStatus(task, done ? "notStarted" : "completed")}>{done && <Check />}</button>
                  </td>
                  <td><button type="button" className={s.rowTitle} onClick={() => onOpen(task)}>{task.title}</button></td>
                  {showList && <td className="ic-muted">{lists.find((l) => l.id === task.listId)?.displayName}</td>}
                  <td><span className={s.due} data-tone={dueTone(task.dueKey, today, done)} hidden={!task.due}>{task.due ? f.date(task.due) : ""}</span></td>
                  <td className="ic-muted">{t(`importance.${task.importance ?? "normal"}`)}</td>
                  <td>
                    <label className="ic-sr" htmlFor={`st-${task.id}`}>{t("col.status")}</label>
                    <select id={`st-${task.id}`} className={`ic-select ${s.statusSelect}`} value={task.status ?? "notStarted"} onChange={(e) => onStatus(task, e.target.value as Status)}>
                      {STATUSES.map((k) => <option key={k} value={k}>{t(`status.${k}`)}</option>)}
                    </select>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ListMenu({ list, onDeleted }: { list: TodoTaskList; onDeleted: () => void }) {
  const t = useTranslations("tasks");
  const tc = useTranslations("common");
  const toast = useToast();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [rename, setRename] = useState(false);
  const [del, setDel] = useState(false);
  const isDefault = list.wellknownListName === "defaultList";
  return (
    <>
      <button ref={ref} type="button" className="ic-iconbtn" aria-label={t("listActions")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}><MoreHorizontal /></button>
      <Menu anchor={ref} open={open} onClose={() => setOpen(false)} align="end" label={t("listActions")}>
        <MenuItem onSelect={() => setRename(true)}>{t("renameList")}</MenuItem>
        <MenuItem danger disabled={isDefault} onSelect={() => setDel(true)}>{t("deleteList")}</MenuItem>
      </Menu>
      {rename && <NewListDialog list={list} onClose={() => setRename(false)} />}
      {del && (
        <ConfirmDialog title={t("deleteList")} text={t("deleteListConfirm", { name: list.displayName })} confirmLabel={tc("delete")} danger
          onConfirm={async () => { try { await graph(`/me/todo/lists/${encodeURIComponent(list.id)}`, { method: "DELETE" }); void refreshLists(); onDeleted(); } catch (e) { toast("error", (e as Error).message); } }}
          onClose={() => setDel(false)} />
      )}
    </>
  );
}

function NewListDialog({ list, onClose, onCreated }: { list?: TodoTaskList; onClose: () => void; onCreated?: (l: TodoTaskList) => void }) {
  const t = useTranslations("tasks");
  const tc = useTranslations("common");
  const toast = useToast();
  const [name, setName] = useState(list?.displayName ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try {
      if (list) await graph(`/me/todo/lists/${encodeURIComponent(list.id)}`, { method: "PATCH", body: { displayName: name.trim() } });
      else { const l = await graph<TodoTaskList>("/me/todo/lists", { method: "POST", body: { displayName: name.trim() } }); onCreated?.(l); }
      void refreshLists();
      onClose();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog title={list ? t("renameList") : t("newList")} onClose={onClose} width={420} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={busy || !name.trim()} onClick={save}>{list ? tc("save") : tc("create")}</button>
    </>}>
      <div className="ic-field">
        <label htmlFor="list-name">{t("listName")}</label>
        <input id="list-name" data-autofocus className="ic-input" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }} />
      </div>
    </Dialog>
  );
}
