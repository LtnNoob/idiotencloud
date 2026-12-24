"use client";
// Aufgaben (Microsoft To Do über SOGo-VTODO): Listen und Aufgaben aller Listen.
import { useMemo } from "react";
import useSWR, { mutate } from "swr";
import { dayKey } from "@/lib/format";
import { graph, graphAll, graphDate, useGraph, type GraphError, type Page } from "@/lib/graph";
import type { TodoTask, TodoTaskList } from "@/lib/types";

export type Status = NonNullable<TodoTask["status"]>;
// Board wie im Entwurf mit vier Spalten; "Zurückgestellt" (deferred) steht bei "Zu erledigen" mit eigener Marke.
export const COLUMNS: { key: string; statuses: Status[]; set: Status }[] = [
  { key: "notStarted", statuses: ["notStarted", "deferred"], set: "notStarted" },
  { key: "inProgress", statuses: ["inProgress"], set: "inProgress" },
  { key: "waitingOnOthers", statuses: ["waitingOnOthers"], set: "waitingOnOthers" },
  { key: "completed", statuses: ["completed"], set: "completed" },
];
/** Alle Status von Microsoft To Do (Auswahl in Liste und Dialog) */
export const STATUSES: Status[] = ["notStarted", "inProgress", "waitingOnOthers", "deferred", "completed"];

export interface TaskItem extends TodoTask { listId: string; due?: Date; dueKey?: string }

const LIST_TILES = ["--tile-mail", "--tile-note", "--tile-doc", "--tile-teal", "--tile-amber", "--tile-sheet", "--tile-slide", "--tile-slate"];
export function listTile(index: number) { return `hsl(var(${LIST_TILES[index % LIST_TILES.length]}))`; }

/** Kürzel einer Liste ("Mail Cutover" -> "MC") */
export function listShort(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? "?").slice(0, 2);
  return s.toLocaleUpperCase();
}

export function useTaskLists() {
  return useGraph<Page<TodoTaskList>>("/me/todo/lists?$top=200");
}

export function useAllTasks(lists: TodoTaskList[] | undefined, timeZone: string) {
  const ids = (lists ?? []).map((l) => l.id);
  const q = useSWR<TaskItem[], GraphError>(lists ? ["todo", ...ids] : null, async () => {
    const parts = await Promise.all(ids.map(async (id) => (await graphAll<TodoTask>(`/me/todo/lists/${encodeURIComponent(id)}/tasks?$top=500`)).map((t) => ({ ...t, listId: id }))));
    return parts.flat();
  }, { keepPreviousData: true });
  const data = useMemo(() => q.data?.map((t) => {
    const due = graphDate(t.dueDateTime);
    return { ...t, due, dueKey: due ? dayKey(due, timeZone) : undefined };
  }), [q.data, timeZone]);
  return { ...q, data };
}

export const refreshTasks = () => mutate((k) => Array.isArray(k) && k[0] === "todo");
export const refreshLists = () => mutate((k) => typeof k === "string" && k.startsWith("/me/todo/lists"));

export const taskPath = (t: { listId: string; id: string }) => `/me/todo/lists/${encodeURIComponent(t.listId)}/tasks/${encodeURIComponent(t.id)}`;

export async function patchTask(t: { listId: string; id: string }, body: Record<string, unknown>) {
  return graph(taskPath(t), { method: "PATCH", body });
}
