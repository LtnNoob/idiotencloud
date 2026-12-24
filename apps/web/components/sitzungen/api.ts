"use client";
// Meine Sitzungen (Graph /v1.0/me/companions/…) – ausschliesslich über die BFF-Durchreiche. Die Graph vermittelt nur
// zum Begleiter auf dem eigenen Rechner; dort läuft das unveränderte Claude Code mit dem eigenen Login.
import { GRAPH_BASE, GraphError, type GraphErrorBody } from "@/lib/graph";

export interface Device {
  id: string;
  displayName: string;
  platform: string;
  version: string | null;
  online: boolean;
  activeRuns: number;
  lastSeenDateTime: string | null;
  createdDateTime: string;
}
export interface SessionMeta { id: string; title: string; firstPrompt: string | null; gitBranch: string | null; lastModifiedDateTime: string; sizeBytes: number; openOnComputer?: boolean }
export interface ContextInfo { tokens: number; model: string | null }
export interface History { value: HistoryMessage[]; truncated: boolean; context?: ContextInfo | null }
export interface Attachment { mediaType: string; data: string; preview: string; name: string }
export interface Project { id: string; name: string; path: string; sessions: SessionMeta[]; lastModifiedDateTime: string | null }
export interface Projects { value: Project[]; claude: { available: boolean; version: string | null } | null }
export interface ImageRef { ref: string; mediaType: string }
/** Hintergrundaufgabe eines Werkzeug-Schritts (run_in_background); Status aus der Meldung von Claude Code */
export interface Background { taskId: string; status: string; summary: string }
export interface TaskNote { taskId: string; toolUseId: string | null; status: string; summary: string }
export type HistoryPart =
  | { type: "text"; text: string }
  | { type: "image"; ref: string; mediaType: string }
  | ({ type: "task" } & TaskNote)
  | { type: "tool"; id: string; name: string; input: Record<string, string>; output?: string; ok?: boolean; images?: ImageRef[]; background?: Background };

/** Zwischenstand einer Hintergrundaufgabe (Ausgabedatei auf dem Rechner, nur das Ende) */
export const taskOutputPath = (deviceId: string, projectId: string, sessionId: string, taskId: string) =>
  `${companionPath(deviceId)}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/output`;

/** Adresse eines Bilds aus dem Verlauf (über die Durchreiche, vom Rechner nachgeladen) */
export const imageUrl = (deviceId: string, projectId: string, sessionId: string, ref: string) =>
  `${GRAPH_BASE}${companionPath(deviceId)}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(ref)}`;
export interface HistoryMessage { role: "user" | "assistant"; time: string | null; parts: HistoryPart[] }
export interface RunInfo { id: string; projectId: string; sessionId: string | null; state: "starting" | "running" | "done" | "error" | "cancelled"; createdDateTime: string | null; endedDateTime: string | null; pendingPermissions: number }
export interface PairingCode { code: string; expiresDateTime: string; serverUrl: string }
export interface Question { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] }
/** Freigabe-Frage; bei Rückfragen (AskUserQuestion) mit `questions`, bei Plänen (ExitPlanMode) mit `plan`; `rule` = Regel für "immer erlauben" */
export interface Permission {
  id: string; tool: string; input: Record<string, string>; rule?: string | null; questions?: Question[]; plan?: string;
  /** die Frage, wie sie ankam: die Antwort unterschreibt den Hash davon mit (frageHash) – gebunden an das Angezeigte */
  raw: Record<string, unknown>;
}
/** bestätigter Browser auf einem Rechner (Liste des Begleiters) */
export interface TrustedKey { kid: string; name: string; addedDateTime: string | null }
/** Schlüssel eines neuen Browsers, der auf Freigabe wartet (nur in der Graph zwischengelagert, nicht vertraut) */
export interface PendingKey { kid: string; key: string; name: string; createdDateTime: string }
export interface KeysInfo { supported: boolean; required: boolean; value: TrustedKey[]; pending: PendingKey[] }
export type PermissionMode = "auto" | "default" | "acceptEdits" | "plan";
export type Decision = "allow" | "allowAlways" | "deny";

export type LiveItem =
  | { kind: "user"; key: string; text: string; images?: string[] }
  | { kind: "text" | "thinking"; key: string; text: string }
  | { kind: "tool"; key: string; id: string; name: string; input: Record<string, string>; output?: string; ok?: boolean; parent?: string; imageCount?: number; background?: Background }
  | ({ kind: "task"; key: string } & TaskNote)
  | { kind: "notice"; key: string; tone: "error" | "info"; text: string }
  | { kind: "result"; key: string; ok: boolean; durationMs: number | null; turns: number | null; denials: number; text: string | null };

export interface Live {
  runId: string;
  sessionId: string | null;
  projectId: string;
  state: RunInfo["state"];
  items: LiveItem[];
  permissions: Permission[];
  lastSeq: number;
  context?: ContextInfo;
  contextWindow?: number;
}

/** Bild für die Nachricht vorbereiten: auf höchstens 1568 px (so verkleinert Claude ohnehin) und als JPEG, ausser kleine PNG/GIF/WebP */
export async function prepareImage(file: File): Promise<Attachment> {
  const preview = URL.createObjectURL(file);
  const img = new Image();
  img.src = preview;
  await img.decode();
  const max = 1568;
  const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const keep = scale === 1 && file.size <= 1_500_000 && ["image/png", "image/gif", "image/webp", "image/jpeg"].includes(file.type);
  let blob: Blob = file;
  if (!keep) {
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext("2d");
    if (!g) throw new Error("canvas");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    blob = await new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("toBlob"))), "image/jpeg", 0.85));
  }
  const data = await new Promise<string>((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => fail(r.error);
    r.readAsDataURL(blob);
  });
  return { mediaType: keep ? file.type : "image/jpeg", data, preview, name: file.name || "Bild" };
}

/** Kontext lesbar: 143 200 -> "143k" */
export const kTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export const companionPath = (deviceId: string) => `/me/companions/${encodeURIComponent(deviceId)}`;

/** Ereignisse eines Laufs lesen (SSE über die Durchreiche) ab seq `after`; endet mit dem Lauf oder beim Abbruch. */
export async function runEvents(deviceId: string, runId: string, after: number, onEvent: (event: string, data: any, seq: number) => void, signal?: AbortSignal): Promise<void> {
  const res = await fetch(`${GRAPH_BASE}${companionPath(deviceId)}/runs/${encodeURIComponent(runId)}/events?after=${after}`, {
    headers: { accept: "text/event-stream" }, credentials: "same-origin", signal,
  });
  if (!res.ok || !res.body) {
    const j = (await res.json().catch(() => ({}))) as GraphErrorBody;
    throw new GraphError(res.status, j.error?.code ?? `http${res.status}`, j.error?.message ?? res.statusText, j.error?.innerError?.["request-id"]);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      const id = Number(/^id: (\d+)$/m.exec(frame)?.[1] ?? 0);
      if (!ev || !data) continue;
      try { onEvent(ev, JSON.parse(data), id); } catch { /* unlesbares Ereignis */ }
    }
  }
}

/** Ereignis in den Live-Zustand einarbeiten (unveränderlich, für React-State). */
export function applyRunEvent(l: Live, event: string, d: any, seq: number): Live {
  const next: Live = { ...l, lastSeq: Math.max(l.lastSeq, seq) };
  const items = [...l.items];
  const upsert = (key: string, f: (old: LiveItem | undefined) => LiveItem) => {
    const i = items.findIndex((x) => x.key === key);
    if (i >= 0) items[i] = f(items[i]); else items.push(f(undefined));
  };
  switch (event) {
    case "run":
      if (d.sessionId) next.sessionId = d.sessionId;
      next.state = d.state;
      return next;
    case "init":
      if (d.sessionId) next.sessionId = d.sessionId;
      next.state = "running";
      return next;
    case "delta": {
      const key = `${d.kind}:${d.messageId}:${d.index}`;
      upsert(key, (o) => ({ kind: d.kind === "thinking" ? "thinking" : "text", key, text: (o && "text" in o ? o.text : "") + String(d.text ?? "") }));
      break;
    }
    case "text":
    case "thinking": {
      const key = `${event}:${d.messageId}:${d.index}`;
      upsert(key, () => ({ kind: event as "text" | "thinking", key, text: String(d.text ?? "") }));
      break;
    }
    case "tool":
      upsert(`tool:${d.id}`, (o) => ({ kind: "tool", key: `tool:${d.id}`, id: d.id, name: d.name, input: d.input ?? {}, parent: d.parent, ...(o && o.kind === "tool" ? { output: o.output, ok: o.ok, imageCount: o.imageCount, background: o.background } : {}) }));
      break;
    case "toolResult":
      upsert(`tool:${d.id}`, (o) => {
        const background = typeof d.taskId === "string" ? { taskId: d.taskId, status: "running", summary: "" } : undefined;
        return o && o.kind === "tool"
          ? { ...o, output: d.output, ok: d.ok, imageCount: d.images ?? 0, background: o.background ?? background }
          : { kind: "tool", key: `tool:${d.id}`, id: d.id, name: "", input: {}, output: d.output, ok: d.ok, imageCount: d.images ?? 0, background };
      });
      break;
    case "task": {
      // Hintergrundaufgabe fertig: Status am Werkzeug-Schritt und eigene Zeile
      const note: TaskNote = { taskId: String(d.taskId ?? ""), toolUseId: typeof d.toolUseId === "string" ? d.toolUseId : null, status: String(d.status ?? "completed"), summary: String(d.summary ?? "") };
      for (let i = 0; i < items.length; i++) {
        const x = items[i];
        if (x.kind === "tool" && (x.id === note.toolUseId || x.background?.taskId === note.taskId)) items[i] = { ...x, background: { taskId: note.taskId, status: note.status, summary: note.summary } };
      }
      items.push({ kind: "task", key: `task:${seq}`, ...note });
      break;
    }
    case "permission":
      next.permissions = [...l.permissions.filter((p) => p.id !== d.id), {
        id: d.id, tool: d.tool, input: d.input ?? {}, rule: typeof d.rule === "string" ? d.rule : null,
        ...(Array.isArray(d.questions) && d.questions.length ? { questions: d.questions as Question[] } : {}),
        ...(typeof d.plan === "string" ? { plan: d.plan } : {}),
        raw: d,
      }];
      return { ...next, items };
    case "permissionReplied":
    case "permissionClosed":
      next.permissions = l.permissions.filter((p) => p.id !== d.id);
      return { ...next, items };
    case "result":
      items.push({ kind: "result", key: `result:${seq}`, ok: !!d.ok, durationMs: d.durationMs ?? null, turns: d.turns ?? null, denials: d.denials ?? 0, text: d.text ?? null });
      if (typeof d.contextWindow === "number" && d.contextWindow > 0) next.contextWindow = d.contextWindow;
      break;
    case "usage":
      if (typeof d.context === "number") next.context = { tokens: d.context, model: typeof d.model === "string" ? d.model : null };
      return { ...next, items };
    case "error":
      items.push({ kind: "notice", key: `error:${seq}`, tone: "error", text: String(d.message ?? d.code ?? "error") });
      break;
    case "retry":
      items.push({ kind: "notice", key: `retry:${seq}`, tone: "info", text: String(d.error ?? "") });
      break;
    case "end":
      next.state = d.reason === "done" ? "done" : d.reason === "cancelled" ? "cancelled" : "error";
      next.permissions = [];
      if (d.reason !== "done" && d.reason !== "cancelled" && d.reason !== "error") items.push({ kind: "notice", key: `end:${seq}`, tone: "error", text: String(d.reason) });
      break;
    default:
      return next;
  }
  return { ...next, items };
}

/** Kurzbeschreibung eines Werkzeug-Schritts (Befehl, Datei, Muster …). */
export function toolSummary(input: Record<string, string>): string {
  for (const k of ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"]) if (input[k]) return input[k].split("\n")[0].slice(0, 160);
  const first = Object.values(input)[0];
  return first ? first.split("\n")[0].slice(0, 160) : "";
}
