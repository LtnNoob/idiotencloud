// VTODO <-> Graph todoTask
import { randomUUID } from "node:crypto";
import type { DavObject } from "./backend.js";
import { BadRequest } from "../errors.js";
import { escapeText, newComp, prop, removeProps, setProp, setText, textVal, val, type Comp } from "./ical.js";
import { objectId } from "./ids.js";
import { readTime, timeProp, type ITime } from "./recurrence.js";
import { categoriesOf, mainAlarm } from "./event.js";
import { graphToUtc, icalUtc, toGraphDt, toIana } from "./tz.js";

// Status: iCal STATUS kennt nur NEEDS-ACTION, IN-PROCESS, COMPLETED, CANCELLED. Die beiden Graph-Status ohne
// Gegenstück stehen verlustfrei in X-IDIOTENCLOUD-STATUS neben dem passenden STATUS, den andere CalDAV-Programme
// verstehen: waitingOnOthers neben IN-PROCESS (läuft, wartet auf andere), deferred neben NEEDS-ACTION (offen,
// zurückgestellt – nicht CANCELLED, sonst blenden andere Programme die Aufgabe aus).
// Ändert ein anderes Programm STATUS (z. B. auf COMPLETED), passt die X-Eigenschaft nicht mehr dazu und zählt nicht:
// es gilt dann der Status des anderen Programms. Ältere Einträge mit CANCELLED lesen sich weiter als deferred.
const STATUS_IN: Record<string, string> = { "NEEDS-ACTION": "notStarted", "IN-PROCESS": "inProgress", COMPLETED: "completed", CANCELLED: "deferred" };
const STATUS_OUT: Record<string, string> = { notStarted: "NEEDS-ACTION", inProgress: "IN-PROCESS", completed: "COMPLETED", deferred: "NEEDS-ACTION", waitingOnOthers: "IN-PROCESS" };
export const X_STATUS = "X-IDIOTENCLOUD-STATUS";
/** Graph-Status, die nur über X_STATUS gehen, mit dem STATUS, zu dem sie gehören */
const EXTRA_BASE: Record<string, string> = { waitingOnOthers: "IN-PROCESS", deferred: "NEEDS-ACTION" };
export const TASK_STATUSES = ["notStarted", "inProgress", "completed", "waitingOnOthers", "deferred"];

export function taskStatus(vt: Comp): string {
  const base = (val(vt, "STATUS") ?? "NEEDS-ACTION").toUpperCase();
  const extra = val(vt, X_STATUS);
  if (extra && EXTRA_BASE[extra] === base) return extra;
  return STATUS_IN[base] ?? "notStarted";
}
const iso = (t?: ITime) => (t ? new Date(t.ms).toISOString().replace(/\.\d{3}Z$/, "Z") : null);

export function graphTask(vt: Comp, ctx: { path: string; obj: DavObject; tz: { label: string; iana: string } }) {
  const due = readTime(prop(vt, "DUE"));
  const done = readTime(prop(vt, "COMPLETED"));
  const alarm = mainAlarm(vt);
  const trig = alarm && prop(alarm, "TRIGGER");
  const reminder = trig && trig.params.VALUE === "DATE-TIME" ? readTime(trig) : undefined;
  const prio = Number(val(vt, "PRIORITY") ?? 0);
  const created = readTime(prop(vt, "CREATED")) ?? readTime(prop(vt, "DTSTAMP"));
  const modified = readTime(prop(vt, "LAST-MODIFIED")) ?? created;
  const etag = ctx.obj.etag.replace(/^W\//, "").replace(/"/g, "");
  return {
    "@odata.etag": `W/"${etag}"`,
    id: objectId(ctx.path, ctx.obj.name),
    title: textVal(vt, "SUMMARY") ?? "",
    body: { content: textVal(vt, "DESCRIPTION") ?? "", contentType: "text" },
    importance: prio >= 1 && prio <= 4 ? "high" : prio >= 6 ? "low" : "normal",
    status: taskStatus(vt),
    isReminderOn: !!reminder,
    hasAttachments: false,
    categories: categoriesOf(vt),
    createdDateTime: iso(created),
    lastModifiedDateTime: iso(modified),
    bodyLastModifiedDateTime: iso(modified),
    dueDateTime: due ? toGraphDt(due.ms, ctx.tz) : null,
    reminderDateTime: reminder ? toGraphDt(reminder.ms, ctx.tz) : null,
    completedDateTime: done ? toGraphDt(done.ms, ctx.tz) : null,
  };
}
export type GraphTask = ReturnType<typeof graphTask>;

type DtTz = { dateTime?: string; timeZone?: string } | null;
export interface TaskInput {
  title?: string; body?: { content?: string } | null; importance?: string; status?: string;
  dueDateTime?: DtTz; reminderDateTime?: DtTz; isReminderOn?: boolean; completedDateTime?: DtTz; categories?: string[];
}
const t = (dt: { dateTime?: string; timeZone?: string }): ITime => ({ ms: graphToUtc(dt), tz: toIana(dt.timeZone), allDay: false });

export function applyTaskInput(vt: Comp, b: TaskInput) {
  if ("title" in b) setText(vt, "SUMMARY", b.title ?? "");
  if ("body" in b) setText(vt, "DESCRIPTION", b.body?.content ?? "");
  if (b.importance) setProp(vt, "PRIORITY", b.importance === "high" ? "1" : b.importance === "low" ? "9" : "5");
  if ("dueDateTime" in b) { removeProps(vt, "DUE"); if (b.dueDateTime) vt.props.push(timeProp("DUE", t(b.dueDateTime))); }
  if (b.status !== undefined && !TASK_STATUSES.includes(b.status)) throw BadRequest("request.invalidValue", { name: "status" });
  if (b.status) {
    setProp(vt, "STATUS", STATUS_OUT[b.status] ?? "NEEDS-ACTION");
    setProp(vt, X_STATUS, EXTRA_BASE[b.status] ? b.status : undefined);
    if (b.status === "completed") {
      if (!prop(vt, "COMPLETED") && !b.completedDateTime) setProp(vt, "COMPLETED", icalUtc(Date.now()));
      setProp(vt, "PERCENT-COMPLETE", "100");
    } else { removeProps(vt, "COMPLETED"); removeProps(vt, "PERCENT-COMPLETE"); }
  }
  if (b.completedDateTime) setProp(vt, "COMPLETED", icalUtc(graphToUtc(b.completedDateTime)));
  if ("reminderDateTime" in b || "isReminderOn" in b) {
    const cur = mainAlarm(vt);
    const curTrig = cur && prop(cur, "TRIGGER");
    const when = b.reminderDateTime ? graphToUtc(b.reminderDateTime) : curTrig?.params.VALUE === "DATE-TIME" ? readTime(curTrig)!.ms : undefined;
    const on = b.isReminderOn ?? (b.reminderDateTime ? true : !!cur);
    vt.comps = vt.comps.filter((c) => c.name !== "VALARM");
    if (on && when !== undefined) {
      vt.comps.push(newComp("VALARM", [
        { name: "ACTION", params: {}, value: "DISPLAY" },
        { name: "DESCRIPTION", params: {}, value: "Erinnerung" },
        { name: "TRIGGER", params: { VALUE: "DATE-TIME" }, value: icalUtc(when) },
      ]));
    }
  }
  if (b.categories) setProp(vt, "CATEGORIES", b.categories.map(escapeText).join(",") || undefined);
  const now = icalUtc(Date.now());
  setProp(vt, "DTSTAMP", now);
  setProp(vt, "LAST-MODIFIED", now);
}

export function newTask(b: TaskInput): { cal: Comp; vt: Comp; uid: string } {
  const uid = randomUUID();
  const vt = newComp("VTODO", [
    { name: "UID", params: {}, value: uid },
    { name: "CREATED", params: {}, value: icalUtc(Date.now()) },
    { name: "STATUS", params: {}, value: "NEEDS-ACTION" },
  ]);
  applyTaskInput(vt, b);
  const cal = newComp("VCALENDAR", [
    { name: "VERSION", params: {}, value: "2.0" },
    { name: "PRODID", params: {}, value: "-//IdiotenCloud//Graph//DE" },
  ], [vt]);
  return { cal, vt, uid };
}
