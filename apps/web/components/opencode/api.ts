"use client";
// Assistent (opencode-Weiche der Graph, /v1.0/copilot/…) – ausschliesslich über die BFF-Durchreiche, nie direkt zu opencode.
import { GRAPH_BASE, GraphError, type GraphErrorBody } from "@/lib/graph";

export interface Conversation { id: string; title: string; createdDateTime: string | null; lastModifiedDateTime: string | null }
export type Part =
  | { type: "text"; id: string; text: string }
  | { type: "reasoning"; id: string; text: string }
  | { type: "tool"; id: string; tool: string; status: string; title: string; error?: string };
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  createdDateTime: string | null;
  completedDateTime?: string | null;
  model?: string;
  agent?: string;
  tokens?: { input: number; output: number; reasoning: number; total: number };
  error?: string;
  parts: Part[];
}
export interface Model { id: string; providerId: string; providerName: string; name: string; contextLimit: number | null }
export interface Status { available: boolean; running: boolean; connectedProviders: number; defaultModel: string | null; mcp: string | null }
export interface Subscription { allowed: boolean; built: boolean; reason: "termsProhibit" | "notBuilt" | "ok"; source: string; terms?: string; checked: string; via?: string }
/** Stand der eigenen Claude-Anmeldung (über Claude Code; nie Zugangsdaten) */
export interface ClaudeAccount { loggedIn: boolean; authMethod: string | null; subscriptionType: string | null; email: string | null }
export interface Provider {
  id: string;
  name: string;
  kind: "apiKey" | "endpoint" | "subscription";
  connected: boolean;
  keyHint?: string;
  baseURL?: string;
  models?: string[];
  label?: string;
  savedDateTime?: string;
  checked?: "ok" | "unchecked";
  keyUrl?: string;
  subscription?: Subscription;
  /** Abo-Anmeldung auf diesem Server eingerichtet */
  available?: boolean;
  account?: ClaudeAccount;
}
export interface PermissionRequest { id: string; tool: string; patterns: string[]; input: Record<string, unknown> }

export type StreamEvent =
  | { event: "accepted"; data: { conversationId: string } }
  | { event: "message"; data: ChatMessage }
  | { event: "part"; data: Part & { messageId: string } }
  | { event: "delta"; data: { messageId: string; partId: string; kind: "text" | "reasoning"; delta: string } }
  | { event: "permission"; data: PermissionRequest }
  | { event: "permissionReplied"; data: { id: string; reply: string } }
  | { event: "retry"; data: { attempt: number; message: string } }
  | { event: "error"; data: { message: string } }
  | { event: "done"; data: Record<string, never> };

/** Eine Nachricht senden und die Antwort als Ereignisse lesen (Server-Sent Events über die Durchreiche). */
export async function chatStream(
  conversationId: string,
  body: { message: { text: string }; model?: string; agent?: "build" | "plan" },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`${GRAPH_BASE}/copilot/conversations/${encodeURIComponent(conversationId)}/chatOverStream`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    signal,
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
      if (!ev || !data) continue;
      try { onEvent({ event: ev, data: JSON.parse(data) } as StreamEvent); } catch { /* unlesbares Ereignis */ }
    }
  }
}

/** Ereignis in eine laufende Antwort einarbeiten (unveränderlich, für React-State). */
export function applyEvent(m: ChatMessage | undefined, e: StreamEvent): ChatMessage | undefined {
  if (e.event === "message") return { ...e.data, parts: m && m.id === e.data.id ? m.parts : [] };
  if (!m) return m;
  if (e.event === "part" && e.data.messageId === m.id) {
    const { messageId: _, ...p } = e.data;
    const i = m.parts.findIndex((x) => x.id === p.id);
    // Text-Stücke kommen als delta; ein leeres Update überschreibt bereits gestreamten Text nicht
    if (i >= 0 && (p.type === "text" || p.type === "reasoning") && !p.text) return m;
    const parts = i >= 0 ? m.parts.map((x, j) => (j === i ? (p as Part) : x)) : [...m.parts, p as Part];
    return { ...m, parts };
  }
  if (e.event === "delta" && e.data.messageId === m.id) {
    const i = m.parts.findIndex((x) => x.id === e.data.partId);
    if (i < 0) return { ...m, parts: [...m.parts, { type: e.data.kind, id: e.data.partId, text: e.data.delta }] };
    return { ...m, parts: m.parts.map((x, j) => (j === i && (x.type === "text" || x.type === "reasoning") ? { ...x, text: x.text + e.data.delta } : x)) };
  }
  return m;
}
