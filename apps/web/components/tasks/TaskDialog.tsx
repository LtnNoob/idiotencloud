"use client";
// Aufgabe anlegen/bearbeiten: Titel, Liste, Status, Fälligkeit, Wichtigkeit, Kategorien, Notiz; Löschen.
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorBox } from "@/components/ui/basics";
import { ConfirmDialog, Dialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph } from "@/lib/graph";
import type { TodoTaskList } from "@/lib/types";
import { STATUSES, refreshTasks, taskPath, type Status, type TaskItem } from "./data";
import s from "./Tasks.module.css";

export function TaskDialog({ task, lists, defaultListId, defaultStatus, defaultDue, onClose }: {
  task?: TaskItem;
  lists: TodoTaskList[];
  defaultListId?: string;
  defaultStatus?: Status;
  defaultDue?: string;
  onClose: () => void;
}) {
  const t = useTranslations("tasks");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const [title, setTitle] = useState(task?.title ?? "");
  const [listId, setListId] = useState(task?.listId ?? defaultListId ?? lists[0]?.id ?? "");
  const [status, setStatus] = useState<Status>(task?.status ?? defaultStatus ?? "notStarted");
  const [due, setDue] = useState(task?.dueKey ?? defaultDue ?? "");
  const [importance, setImportance] = useState(task?.importance ?? "normal");
  const [categories, setCategories] = useState((task?.categories ?? []).join(", "));
  const [note, setNote] = useState(task?.body?.content ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [del, setDel] = useState(false);

  async function save() {
    if (!title.trim()) return;
    setBusy(true);
    setError(null);
    const body = {
      title: title.trim(),
      status,
      importance,
      body: { content: note, contentType: "text" },
      dueDateTime: due ? { dateTime: `${due}T00:00:00`, timeZone: f.timeZone } : null,
      categories: categories.split(",").map((c) => c.trim()).filter(Boolean),
    };
    try {
      if (task && task.listId === listId) await graph(taskPath(task), { method: "PATCH", body });
      else {
        await graph(`/me/todo/lists/${encodeURIComponent(listId)}/tasks`, { method: "POST", body: { ...body, dueDateTime: body.dueDateTime ?? undefined } });
        if (task) await graph(taskPath(task), { method: "DELETE" });
      }
      void refreshTasks();
      toast("success", task ? t("toast.saved") : t("toast.created"));
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Dialog
        title={task ? t("dialog.editTitle") : t("dialog.newTitle")}
        onClose={onClose}
        width={560}
        footer={<>
          {task && <button type="button" className="ic-btn ic-btn-danger" style={{ marginInlineEnd: "auto" }} onClick={() => setDel(true)}>{tc("delete")}</button>}
          <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
          <button type="button" className="ic-btn ic-btn-primary" disabled={busy || !title.trim()} onClick={save}>{busy ? tc("saving") : task ? tc("save") : tc("create")}</button>
        </>}
      >
        <form className={s.form} onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <div className="ic-field">
            <label htmlFor="task-title">{t("dialog.title")}</label>
            <input id="task-title" data-autofocus className="ic-input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className={s.formRow}>
            <div className="ic-field">
              <label htmlFor="task-list">{t("dialog.list")}</label>
              <select id="task-list" className="ic-select" value={listId} onChange={(e) => setListId(e.target.value)}>
                {lists.map((l) => <option key={l.id} value={l.id}>{l.displayName}</option>)}
              </select>
            </div>
            <div className="ic-field">
              <label htmlFor="task-status">{t("col.status")}</label>
              <select id="task-status" className="ic-select" value={status} onChange={(e) => setStatus(e.target.value as Status)}>
                {STATUSES.map((k) => <option key={k} value={k}>{t(`status.${k}`)}</option>)}
              </select>
            </div>
          </div>
          <div className={s.formRow}>
            <div className="ic-field">
              <label htmlFor="task-due">{t("col.due")}</label>
              <input id="task-due" type="date" className="ic-input" value={due} onChange={(e) => setDue(e.target.value)} />
            </div>
            <div className="ic-field">
              <label htmlFor="task-imp">{t("col.importance")}</label>
              <select id="task-imp" className="ic-select" value={importance} onChange={(e) => setImportance(e.target.value as typeof importance)}>
                {(["low", "normal", "high"] as const).map((k) => <option key={k} value={k}>{t(`importance.${k}`)}</option>)}
              </select>
            </div>
          </div>
          <div className="ic-field">
            <label htmlFor="task-cat">{t("dialog.categories")}</label>
            <input id="task-cat" className="ic-input" value={categories} placeholder={t("dialog.categoriesHint")} onChange={(e) => setCategories(e.target.value)} />
          </div>
          <div className="ic-field">
            <label htmlFor="task-note">{t("dialog.note")}</label>
            <textarea id="task-note" className="ic-textarea" rows={5} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          {error ? <ErrorBox error={error} /> : null}
          <button type="submit" hidden />
        </form>
      </Dialog>
      {del && task && (
        <ConfirmDialog title={t("dialog.deleteTitle")} text={t("dialog.deleteConfirm", { title: task.title })} confirmLabel={tc("delete")} danger
          onConfirm={async () => { try { await graph(taskPath(task), { method: "DELETE" }); void refreshTasks(); toast("success", t("toast.deleted")); onClose(); } catch (e) { toast("error", (e as Error).message); } }}
          onClose={() => setDel(false)} />
      )}
    </>
  );
}
