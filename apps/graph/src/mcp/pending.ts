// Freigabe auf dem Server: Werkzeuge mit Außenwirkung (mcp/tools.ts, klasse "aussen") führt /mcp für Aufrufer ohne eigene
// vertrauenswürdige Freigabe (Connector für claude.ai/Claude Desktop/Claude Code, selbst registrierte MCP-Clients) nicht
// aus, sondern legt einen Freigabe-Vorgang an. Die Person sieht ihn in der Oberfläche ("Freigaben", routes/approvals.ts)
// mit dem vollen Inhalt und erlaubt oder lehnt ab. Erlaubt sie, führt DER SERVER genau die gespeicherten Argumente aus –
// mit dem Token der bestätigenden Web-Sitzung, nicht der Client noch einmal. Anlass: eine in einer Mail oder Datei
// versteckte Anweisung (Prompt-Injektion) konnte über einen angeschlossenen Client im Namen der Person senden.
// - Ablage: KvStore, Namensraum "mcp-freigaben", Schlüssel <Benutzer>/<Vorgang>; Argumente sind nach dem Anlegen fest.
// - send_draft: gezeigt wird der geladene Entwurf; sein Hash wird mitgeführt und beim Bestätigen neu gebildet – weicht er
//   ab (Entwurf nachträglich geändert), wird nichts gesendet.
// - Entscheidung genau einmal (putIfAbsent als Sperre): doppeltes Bestätigen führt nicht doppelt aus.
// - "Für diesen Client nicht mehr fragen" gibt es bewusst nicht.
// - Freigabe-Scheine (grantTicket/useTicket): Nachweis des eingebauten Assistenten mit Claude Code, dass die Person genau
//   diesen Aufruf in der Unterhaltung erlaubt hat (mcp/approval.ts) – einmalig, an Person, Unterhaltung, Werkzeug und
//   Argumente gebunden, nur in diesem Prozess.
// Greppbar: "mcp-freigabe angelegt|erlaubt|abgelehnt|ausgeführt|fehlgeschlagen|verweigert". Inhalte werden nie protokolliert.
import { createHash, randomBytes } from "node:crypto";
import { GraphError, NotFound } from "../errors.js";
import { kv } from "../lib/store.js";
import { mcpLog } from "./grants.js";
import { innerRequest } from "./inner.js";
import { TOOLS, type ToolContext, type ToolDef, type ToolResult } from "./tools.js";

const NS = "mcp-freigaben";
const LOCK_NS = "mcp-freigaben-entscheid";
/** So lange wartet ein Vorgang auf die Person */
export const APPROVAL_TTL_MS = 15 * 60_000;
/** So lange bleibt ein Vorgang (auch erledigt) in der Liste */
const KEEP_S = 24 * 3600;
/** wartende Vorgänge je Person – ein Client soll die Liste nicht fluten */
export const MAX_PENDING = 20;
/** erledigte Vorgänge in der Liste */
const MAX_DONE = 20;
/** Text je Feld in der Anzeige (der gespeicherte Auftrag bleibt vollständig) */
const MAX_FIELD = 20_000;
const MAX_RESULT = 4000;
export const APPROVAL_ID = /^apr_[A-Za-z0-9_-]{16,64}$/;

export type ApprovalState = "pending" | "approved" | "declined" | "expired" | "executed" | "failed";

export interface ApprovalField {
  /** to, cc, bcc, subject, body … – die Oberfläche übersetzt bekannte Namen */
  name: string;
  value: string;
}

export interface ApprovalClient {
  /** Keycloak-Client des Tokens (azp) */
  id: string;
  name?: string;
}

export interface ApprovalRecord {
  id: string;
  userId: string;
  tool: string;
  /** geprüfte Argumente des Aufrufs – genau diese werden ausgeführt */
  arguments: Record<string, unknown>;
  summary: ApprovalField[];
  /** ein Feld der Anzeige wurde gekürzt */
  truncated?: boolean;
  client: ApprovalClient;
  createdDateTime: string;
  expiresDateTime: string;
  state: ApprovalState;
  decidedDateTime?: string;
  /** contentChanged: der gezeigte Inhalt stimmte beim Bestätigen nicht mehr */
  reason?: "contentChanged";
  result?: { text: string; isError: boolean };
  /** Hash des angezeigten Inhalts, wenn er nicht in den Argumenten steht (send_draft) */
  contentHash?: string;
}

const key = (userId: string, id: string) => `${userId}/${id}`;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("base64url");

/** JSON mit sortierten Schlüsseln (gleicher Inhalt = gleiche Zeichenkette) */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Zustand unter Berücksichtigung des Ablaufs */
export const stateOf = (r: ApprovalRecord, now = Date.now()): ApprovalState =>
  r.state === "pending" && Date.parse(r.expiresDateTime) <= now ? "expired" : r.state;

// ---------------------------------------------------------------- Anzeige: was hinausgeht

const adr = (xs: unknown): string[] =>
  (Array.isArray(xs) ? xs : []).map((x) => (typeof x === "string" ? x : (x as { emailAddress?: { address?: unknown } } | null)?.emailAddress?.address)).filter((x): x is string => typeof x === "string" && !!x);

interface Shown {
  fields: ApprovalField[];
  truncated: boolean;
  hash?: string;
}

function fields(list: [string, unknown][]): { fields: ApprovalField[]; truncated: boolean } {
  let truncated = false;
  const out: ApprovalField[] = [];
  for (const [name, v] of list) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) continue;
    let value = Array.isArray(v) ? v.map(String).join(", ") : typeof v === "string" ? v : JSON.stringify(v);
    if (value.length > MAX_FIELD) { value = value.slice(0, MAX_FIELD); truncated = true; }
    out.push({ name, value });
  }
  return { fields: out, truncated };
}

async function get(ctx: ToolContext, url: string, headers?: Record<string, string>) {
  const r = await innerRequest(await ctx.token(), "GET", url, { language: ctx.language, headers });
  return r.status >= 400 ? undefined : r.json<Record<string, unknown>>();
}

/** Entwurf laden: Anzeige als Text, Hash über den unveränderten Inhalt (auch HTML, Empfänger, Anhänge). */
async function shownDraft(ctx: ToolContext, id: string, me?: string): Promise<Shown | undefined> {
  const url = `/v1.0/me/messages/${encodeURIComponent(id)}`;
  const raw = await get(ctx, url);
  const txt = await get(ctx, url, { prefer: 'outlook.body-content-type="text"' });
  if (!raw || !txt) return undefined;
  let attachments: { name: string; size: number; contentType: string }[] = [];
  if (raw.hasAttachments === true) {
    const a = await get(ctx, `${url}/attachments`);
    if (!a || !Array.isArray(a.value)) return undefined; // Anhänge nicht ermittelbar: nichts, was man zeigen könnte
    attachments = (a.value as Record<string, unknown>[]).map((x) => ({ name: String(x.name ?? ""), size: Number(x.size ?? 0), contentType: String(x.contentType ?? "") }));
  }
  const body = (raw.body ?? {}) as { contentType?: unknown; content?: unknown };
  const from = adr([raw.from])[0];
  const content = {
    from, to: adr(raw.toRecipients), cc: adr(raw.ccRecipients), bcc: adr(raw.bccRecipients), replyTo: adr(raw.replyTo),
    subject: String(raw.subject ?? ""), contentType: String(body.contentType ?? ""), body: String(body.content ?? ""), attachments,
  };
  const f = fields([
    ["from", from ?? me], ["to", content.to], ["cc", content.cc], ["bcc", content.bcc], ["replyTo", content.replyTo],
    ["subject", content.subject],
    ["body", String((txt.body as { content?: unknown } | undefined)?.content ?? "")],
    ["format", /html/i.test(content.contentType) ? "HTML" : undefined],
    ["attachments", attachments.map((a) => `${a.name} (${a.size} B)`)],
    ["draftId", id],
  ]);
  return { ...f, hash: sha(canon(content)) };
}

/** Antwort: an wen sie geht, steht in der ursprünglichen Mail */
async function shownReply(ctx: ToolContext, a: Record<string, unknown>, me?: string): Promise<Shown | undefined> {
  const m = await get(ctx, `/v1.0/me/messages/${encodeURIComponent(String(a.id))}?$select=id,subject,from,replyTo,toRecipients,ccRecipients`);
  if (!m) return undefined;
  const sender = adr(m.replyTo).length ? adr(m.replyTo) : adr([m.from]);
  const others = a.replyAll ? [...adr(m.toRecipients), ...adr(m.ccRecipients)].filter((x) => x.toLowerCase() !== (me ?? "").toLowerCase() && !sender.includes(x)) : [];
  return fields([["from", me], ["to", sender], ["cc", others], ["inReplyTo", String(m.subject ?? "")], ["replyAll", a.replyAll ? "✓" : undefined], ["body", a.comment]]);
}

/**
 * Für Menschen lesbare Zusammenfassung eines Aufrufs. undefined = nicht ermittelbar (Entwurf/Mail liess sich nicht laden):
 * dann gibt es nichts, was die Person freigeben könnte.
 */
export async function describeCall(ctx: ToolContext, tool: string, a: Record<string, unknown>, me?: string): Promise<Shown | undefined> {
  switch (tool) {
    case "send_mail":
      return fields([["from", me], ["to", a.to], ["cc", a.cc], ["subject", a.subject], ["body", a.body], ["format", a.html ? "HTML" : undefined]]);
    case "send_draft":
      return typeof a.id === "string" && a.id ? shownDraft(ctx, a.id, me) : undefined;
    case "reply_to_message":
      return shownReply(ctx, a, me);
    case "create_event":
      return fields([["organizer", me], ["subject", a.subject], ["start", a.start], ["end", a.end], ["timeZone", a.timeZone], ["allDay", a.isAllDay ? "✓" : undefined], ["location", a.location], ["attendees", a.attendees], ["body", a.body]]);
    default:
      // Werkzeug ohne eigene Darstellung: alle Argumente, wie sie sind
      return fields(Object.keys(a).sort().map((k) => [k, a[k]]));
  }
}

// ---------------------------------------------------------------- Ablage

async function load(userId: string, id: string): Promise<ApprovalRecord | undefined> {
  if (!APPROVAL_ID.test(id)) return undefined;
  const r = await kv().get<ApprovalRecord>(NS, key(userId, id));
  return r && r.userId === userId ? r : undefined;
}
const save = (r: ApprovalRecord) => kv().put<ApprovalRecord>(NS, key(r.userId, r.id), r, KEEP_S);

/** Vorgänge einer Person: wartende zuerst (älteste oben), dann die letzten erledigten. */
export async function listApprovals(userId: string): Promise<ApprovalRecord[]> {
  const all = (await kv().list<ApprovalRecord>(NS, `${userId}/`)).map((e) => e.value).filter((r) => r.userId === userId);
  const pending = all.filter((r) => stateOf(r) === "pending").sort((a, b) => a.createdDateTime.localeCompare(b.createdDateTime));
  const done = all.filter((r) => stateOf(r) !== "pending").sort((a, b) => (b.decidedDateTime ?? b.expiresDateTime).localeCompare(a.decidedDateTime ?? a.expiresDateTime)).slice(0, MAX_DONE);
  return [...pending, ...done];
}

export async function pendingCount(userId: string): Promise<number> {
  return (await kv().list<ApprovalRecord>(NS, `${userId}/`)).filter((e) => e.value.userId === userId && stateOf(e.value) === "pending").length;
}

/** Darstellung für die Oberfläche (ohne die rohen Argumente und ohne Hash) */
export function approvalView(r: ApprovalRecord) {
  return {
    id: r.id,
    tool: r.tool,
    state: stateOf(r),
    client: r.client,
    createdDateTime: r.createdDateTime,
    expiresDateTime: r.expiresDateTime,
    decidedDateTime: r.decidedDateTime ?? null,
    reason: r.reason ?? null,
    summary: r.summary,
    truncated: !!r.truncated,
    result: r.result ?? null,
  };
}

// ---------------------------------------------------------------- Antworten an den MCP-Client

const reply = (o: Record<string, unknown>, isError = false): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(o, null, 1) }], ...(isError ? { isError: true } : {}) });

const WAIT_TEXT =
  'NOT executed yet. This action needs the user\'s confirmation on the server. Tell the user to open IdiotenCloud, go to "Freigaben" (Approvals), check the content and confirm or decline it there. ' +
  "After the user says it is done, call get_approval with this approvalId to read the outcome. Do NOT call the tool again for the same action – the server executes exactly the stored request once the user confirms.";

function statusFor(r: ApprovalRecord): Record<string, unknown> {
  const state = stateOf(r);
  const base = { approvalId: r.id, tool: r.tool, expiresDateTime: r.expiresDateTime };
  switch (state) {
    case "pending":
      return { status: "pending_approval", ...base, message: WAIT_TEXT };
    case "approved":
      return { status: "approved", ...base, message: "The user confirmed; the server is executing the request. Call get_approval again in a moment. Do not call the tool again." };
    case "executed":
      return { status: "executed", ...base, result: r.result?.text ?? "", message: "The user confirmed and the server executed the stored request. Do not call the tool again." };
    case "failed":
      return { status: "failed", ...base, result: r.result?.text ?? "", message: "The user confirmed, but the execution failed (see result). Nothing else was done. Tell the user; a corrected request needs a new confirmation." };
    case "declined":
      return {
        status: "declined", ...base,
        message: r.reason === "contentChanged"
          ? "Not executed: the content changed after the request was shown to the user. Tell the user; a new request needs a new confirmation."
          : "The user declined. Nothing was executed. Do not retry; ask the user what to change instead.",
      };
    default:
      return { status: "expired", ...base, message: "Nobody confirmed in time. Nothing was executed. Ask the user whether to request it again." };
  }
}

export interface ApprovalAsk {
  userId: string;
  /** Mail-Adresse der Person (Anzeige "Von") */
  email?: string;
  client: ApprovalClient;
  tool: ToolDef;
  args: Record<string, unknown>;
  /** Anmeldung des anfragenden Clients (zum Nachladen der Anzeige) */
  ctx: ToolContext;
}

/** Freigabe-Vorgang anlegen und dem Client sagen, dass die Person bestätigen muss (kein Fehler: nicht blind wiederholen). */
export async function requestApproval(q: ApprovalAsk): Promise<ToolResult> {
  const log = { benutzer: q.userId, werkzeug: q.tool.name, client: q.client.id };
  const open = (await kv().list<ApprovalRecord>(NS, `${q.userId}/`)).map((e) => e.value).filter((r) => r.userId === q.userId && stateOf(r) === "pending");
  // derselbe Client fragt dasselbe noch einmal: der wartende Vorgang gilt, kein zweiter
  const same = open.find((r) => r.tool === q.tool.name && r.client.id === q.client.id && canon(r.arguments) === canon(q.args));
  if (same) return reply(statusFor(same));
  if (open.length >= MAX_PENDING) {
    mcpLog("mcp-freigabe verweigert", { ...log, grund: "zu viele wartende vorgänge", max: MAX_PENDING });
    return reply({ status: "too_many_pending_approvals", message: `Not executed and not queued: ${MAX_PENDING} requests are already waiting for the user's confirmation in IdiotenCloud ("Freigaben"). Ask the user to decide those first. Do not retry before that.` }, true);
  }
  const shown = await describeCall(q.ctx, q.tool.name, q.args, q.email).catch(() => undefined);
  if (!shown) {
    mcpLog("mcp-freigabe verweigert", { ...log, grund: "inhalt nicht ermittelbar" });
    return reply({ status: "not_requested", message: "Not executed: the draft or message this refers to could not be loaded, so the user cannot be asked to confirm it. Check the id." }, true);
  }
  const now = Date.now();
  const r: ApprovalRecord = {
    id: `apr_${randomBytes(18).toString("base64url")}`,
    userId: q.userId,
    tool: q.tool.name,
    arguments: q.args,
    summary: shown.fields,
    ...(shown.truncated ? { truncated: true } : {}),
    client: q.client,
    createdDateTime: new Date(now).toISOString(),
    expiresDateTime: new Date(now + APPROVAL_TTL_MS).toISOString(),
    state: "pending",
    ...(shown.hash ? { contentHash: shown.hash } : {}),
  };
  await save(r);
  mcpLog("mcp-freigabe angelegt", { ...log, vorgang: r.id });
  return reply(statusFor(r));
}

/** Zustand eines Vorgangs für den Client, der ihn angelegt hat (lesendes Werkzeug get_approval). */
export async function approvalStatus(userId: string, clientId: string, id: string): Promise<ToolResult> {
  const r = await load(userId, id);
  if (!r || r.client.id !== clientId) return reply({ status: "unknown", message: "No such approval request (unknown id, or older than a day)." }, true);
  return reply(statusFor(r));
}

// ---------------------------------------------------------------- Entscheidung der Person

const notPending = () => new GraphError(409, "conflict", "mcp.approvalNotPending");

/**
 * Entscheidung der Person aus der Oberfläche. Erlaubt: der Server führt die gespeicherten Argumente aus – ctx trägt das
 * Token der bestätigenden Web-Sitzung. Nur einmal je Vorgang; abgelaufene und schon entschiedene Vorgänge 409.
 */
export async function decideApproval(userId: string, id: string, allow: boolean, ctx: ToolContext): Promise<ApprovalRecord> {
  const r = await load(userId, id);
  if (!r) throw NotFound("mcp.approvalNotFound");
  if (stateOf(r) !== "pending") throw notPending();
  // Sperre: genau eine Entscheidung, auch bei gleichzeitigen Anfragen und mehreren Instanzen
  if (!(await kv().putIfAbsent(LOCK_NS, key(userId, id), { at: Date.now() }, KEEP_S))) throw notPending();
  const log = { benutzer: userId, werkzeug: r.tool, client: r.client.id, vorgang: r.id };
  r.decidedDateTime = new Date().toISOString();
  if (!allow) {
    r.state = "declined";
    await save(r);
    mcpLog("mcp-freigabe abgelehnt", log);
    return r;
  }
  const tool = TOOLS.find((t) => t.name === r.tool);
  if (r.contentHash !== undefined) {
    // der Inhalt steht nicht in den Argumenten (Entwurf): er muss noch der sein, den die Person gesehen hat
    const jetzt = await describeCall(ctx, r.tool, r.arguments).catch(() => undefined);
    if (!jetzt || jetzt.hash !== r.contentHash) {
      r.state = "declined";
      r.reason = "contentChanged";
      await save(r);
      mcpLog("mcp-freigabe abgelehnt", { ...log, grund: "inhalt geändert" });
      return r;
    }
  }
  r.state = "approved";
  await save(r);
  mcpLog("mcp-freigabe erlaubt", log);
  let out: { text: string; isError: boolean };
  try {
    if (!tool) throw new Error("tool no longer available");
    const res = await tool.run(ctx, r.arguments);
    out = { text: res.content.map((c) => c.text).join("\n").slice(0, MAX_RESULT), isError: !!res.isError };
  } catch (e) {
    out = { text: e instanceof GraphError ? `${e.status} ${e.code}: ${e.meldung(ctx.language ?? "en")}` : (e as Error).message, isError: true };
  }
  r.result = out;
  r.state = out.isError ? "failed" : "executed";
  await save(r);
  mcpLog(out.isError ? "mcp-freigabe fehlgeschlagen" : "mcp-freigabe ausgeführt", log);
  return r;
}

// ---------------------------------------------------------------- Freigabe-Scheine des eingebauten Assistenten (Claude Code)

const TICKET_TTL_MS = 5 * 60_000;
const tickets = new Map<string, number>();

function ticketKey(userId: string, conversation: string, tool: string, args: Record<string, unknown>): string {
  // Standardwerte wie beim Aufruf (zod), damit Frage und Aufruf denselben Schlüssel ergeben
  const p = TOOLS.find((t) => t.name === tool)?.input.safeParse(args);
  return sha(canon([userId, conversation, tool, p?.success ? p.data : args]));
}

/** Die Person hat in der Unterhaltung genau diesen Aufruf erlaubt (mcp/approval.ts). */
export function grantTicket(userId: string, conversation: string, tool: string, args: Record<string, unknown>): void {
  const now = Date.now();
  for (const [k, exp] of tickets) if (exp <= now) tickets.delete(k);
  tickets.set(ticketKey(userId, conversation, tool, args), now + TICKET_TTL_MS);
}

/** Schein einlösen (einmalig); false = für diesen Aufruf liegt keine Freigabe der Person vor. */
export function useTicket(userId: string, conversation: string, tool: string, args: Record<string, unknown>): boolean {
  const k = ticketKey(userId, conversation, tool, args);
  const exp = tickets.get(k);
  tickets.delete(k);
  return exp !== undefined && exp > Date.now();
}
