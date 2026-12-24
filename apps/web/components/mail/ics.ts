// Minimaler iCalendar-Leser für Einladungen in Mails (text/calendar-Anhang).
import { zonedTime } from "@/lib/format";
import { toIanaZone } from "@/i18n/timezone";

export interface Invite {
  method: string;
  uid: string;
  summary: string;
  location: string;
  organizer: { name: string; address: string } | null;
  start?: Date;
  end?: Date;
  allDay: boolean;
  sequence: number;
}

function unfold(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "").split("\n");
}

function parseLine(l: string): { name: string; params: Record<string, string>; value: string } | undefined {
  const i = l.indexOf(":");
  if (i < 0) return undefined;
  const [name, ...ps] = l.slice(0, i).split(";");
  const params: Record<string, string> = {};
  for (const p of ps) {
    const [k, v = ""] = p.split("=");
    params[k.toUpperCase()] = v.replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: l.slice(i + 1) };
}

const unescape = (s: string) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

function time(value: string, params: Record<string, string>): { d: Date; allDay: boolean } | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, , z] = m;
  if (!h) return { d: new Date(Date.UTC(+y, +mo - 1, +d)), allDay: true };
  if (z) return { d: new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi)), allDay: false };
  const tz = toIanaZone(params.TZID) ?? "UTC";
  return { d: zonedTime(+y, +mo, +d, +h, +mi, tz), allDay: false };
}

export function parseInvite(text: string): Invite | undefined {
  const lines = unfold(text);
  let method = "";
  let inEvent = false;
  const ev: Partial<Invite> & { allDay: boolean } = { allDay: false };
  for (const raw of lines) {
    const p = parseLine(raw);
    if (!p) continue;
    if (p.name === "METHOD") method = p.value.trim().toUpperCase();
    if (p.name === "BEGIN" && p.value.trim() === "VEVENT") { if (ev.uid) break; inEvent = true; continue; }
    if (p.name === "END" && p.value.trim() === "VEVENT") { inEvent = false; continue; }
    if (!inEvent) continue;
    switch (p.name) {
      case "UID": ev.uid = p.value.trim(); break;
      case "SUMMARY": ev.summary = unescape(p.value); break;
      case "LOCATION": ev.location = unescape(p.value); break;
      case "SEQUENCE": ev.sequence = Number(p.value) || 0; break;
      case "ORGANIZER": ev.organizer = { name: p.params.CN ?? "", address: p.value.replace(/^mailto:/i, "") }; break;
      case "DTSTART": { const t = time(p.value, p.params); if (t) { ev.start = t.d; ev.allDay = t.allDay; } break; }
      case "DTEND": { const t = time(p.value, p.params); if (t) ev.end = t.d; break; }
    }
  }
  if (!ev.uid) return undefined;
  return { method: method || "REQUEST", uid: ev.uid, summary: ev.summary ?? "", location: ev.location ?? "", organizer: ev.organizer ?? null, start: ev.start, end: ev.end, allDay: ev.allDay, sequence: ev.sequence ?? 0 };
}
