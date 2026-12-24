// Werkzeuge des MCP-Servers: die wichtigsten Graph-Vorgänge im Namen des Benutzers. Jedes Werkzeug ruft die bestehende
// Graph-Route über eine innere Anfrage (mcp/inner.ts) – dieselbe Anmeldung, dieselbe Rechteprüfung, dieselben Dienste.
// Ausgaben werden bereinigt: keine Tokens, Passwörter, vorab berechtigten Download-Adressen; lange Ausgaben gekürzt.
import { z } from "zod";
import { innerRequest, type InnerResponse } from "./inner.js";

export interface ToolContext {
  /** Access-Token des Benutzers (bei jedem Aufruf frisch aus der Sitzung bzw. das Token des Aufrufers) */
  token(): Promise<string>;
  /** Sprache für Fehlermeldungen der Graph */
  language?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface ToolResult {
  [x: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

const MAX_TEXT = 40_000;
const SECRET_KEY = /(token|password|passwd|secret|credential|apikey|api_key|@microsoft\.graph\.downloadUrl)/i;
const NOISE_KEY = /^@odata\.(context|etag)$/;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g;

/** Geheimnisse und Rauschen aus einer Graph-Antwort entfernen (rekursiv). */
export function scrub(v: unknown, depth = 0): unknown {
  if (depth > 20) return "…";
  if (typeof v === "string") return v.replace(JWT, "***");
  if (Array.isArray(v)) return v.map((x) => scrub(x, depth + 1));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (NOISE_KEY.test(k)) continue;
      out[k] = SECRET_KEY.test(k) ? "***" : scrub(x, depth + 1);
    }
    return out;
  }
  return v;
}

function text(v: unknown): ToolResult {
  let s = typeof v === "string" ? v : JSON.stringify(scrub(v), null, 1);
  if (s.length > MAX_TEXT) s = `${s.slice(0, MAX_TEXT)}\n… (gekürzt / truncated)`;
  return { content: [{ type: "text", text: s }] };
}
function fail(r: InnerResponse): ToolResult {
  const j = r.json<{ error?: { code?: string; message?: string } }>();
  const msg = j?.error ? `${j.error.code ?? "error"}: ${j.error.message ?? ""}` : `HTTP ${r.status}`;
  return { content: [{ type: "text", text: `Graph ${r.status} ${msg}` }], isError: true };
}

const q = (o: Record<string, string | number | undefined>) => {
  const p = Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join("&")}` : "";
};
const seg = (s: string) => encodeURIComponent(s);
const recipients = (xs: string[] | undefined) => (xs ?? []).map((address) => ({ emailAddress: { address } }));
/** Pfad im Laufwerk ("/Ordner/Datei.txt") -> Graph-Adressierung root:/…: */
const drivePath = (p: string) => `/v1.0/me/drive/root:${p.split("/").filter(Boolean).map(seg).join("/").replace(/^/, "/")}:`;

/** Postfach: das eigene oder ein weiteres E-Mail-Konto (accountId aus list_external_mail_accounts) */
const mailBase = (a: Record<string, unknown>) => (a.accountId ? `/v1.0/me/externalMailAccounts/${seg(String(a.accountId))}` : "/v1.0/me");
const accountId = z.string().max(64).regex(/^[A-Za-z0-9-]+$/).optional().describe("Id of an additional mail account (list_external_mail_accounts); omit for the user's own mailbox");

const MSG_LIST = "id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview";
const MSG_ONE = "id,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,body,hasAttachments,conversationId,isRead";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
async function call(ctx: ToolContext, method: Method, url: string, body?: unknown, headers?: Record<string, string>) {
  return innerRequest(await ctx.token(), method, url, { body, language: ctx.language, headers });
}
async function json(ctx: ToolContext, method: Method, url: string, body?: unknown, headers?: Record<string, string>): Promise<ToolResult> {
  const r = await call(ctx, method, url, body, headers);
  if (r.status >= 400) return fail(r);
  if (r.status === 202 || r.status === 204 || !r.body.length) return text({ ok: true, status: r.status });
  return text(r.json() ?? r.body.toString("utf8"));
}

/**
 * Einstufung eines Werkzeugs – ausdrücklich je Werkzeug, nie aus dem Namen abgeleitet:
 *  - "lesend": liest nur.
 *  - "eigen":  schreibt nur im eigenen Bereich der Person, nichts verlässt ihn (Entwurf, Aufgabe, Termin ohne Teilnehmer).
 *  - "aussen": Außenwirkung oder zerstörend (Mail senden, Einladungen, Löschen, Teilen, Weiterleitungs-/Abwesenheits-
 *              regeln). Für Aufrufer ohne eigene vertrauenswürdige Freigabe führt /mcp das nicht aus, sondern legt einen
 *              Freigabe-Vorgang an (mcp/pending.ts).
 */
export type ToolKlasse = "lesend" | "eigen" | "aussen";

export interface ToolDef {
  name: string;
  klasse: ToolKlasse;
  /** nur bei "aussen": die Außenwirkung hängt an den Argumenten (false = dieser Aufruf bleibt im eigenen Bereich) */
  aussenWenn?(a: Record<string, unknown>): boolean;
  title: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  readOnly: boolean;
  /** schickt etwas im Namen des Benutzers nach außen: opencode fragt vorher den Benutzer (assistant/config.ts) */
  outward?: boolean;
  run(ctx: ToolContext, a: Record<string, unknown>): Promise<ToolResult>;
}

const top = (max: number, dflt: number) => z.number().int().min(1).max(max).default(dflt).describe(`Number of items (1-${max})`);
const addresses = z.array(z.string().email()).max(50);

const TEXTUAL = /^(text\/|application\/(json|xml|x-yaml|yaml|csv|javascript|x-sh|sql|toml)|.*\+xml$|.*\+json$)/i;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|ya?ml|ini|conf|cfg|log|html?|css|js|ts|tsx|jsx|py|sh|ps1|sql|toml|ics|vcf|eml)$/i;
const MAX_FILE = 1024 * 1024;

export const TOOLS: ToolDef[] = [
  {
    name: "get_profile",
    klasse: "lesend",
    title: "My profile",
    description: "Profile of the signed-in user (name, mail address, job title). Use to know who 'me' is.",
    input: z.object({}),
    readOnly: true,
    run: (c) => json(c, "GET", "/v1.0/me"),
  },
  {
    name: "list_external_mail_accounts",
    klasse: "lesend",
    title: "Additional mail accounts",
    description: "Additional mail accounts the user has connected (Gmail, GMX, own IMAP server …) with id, address and connection status. Pass the id as accountId to list_mail_folders, list_messages or get_message.",
    input: z.object({}),
    readOnly: true,
    run: async (c) => {
      const r = await call(c, "GET", "/v1.0/me/externalMailAccounts");
      if (r.status >= 400) return fail(r);
      // nur, was zum Lesen nötig ist: keine Servernamen, Benutzernamen oder Zugangsdaten
      const list = (r.json<{ value?: Record<string, unknown>[] }>()?.value ?? []).map((a) => ({
        id: a.id, displayName: a.displayName, emailAddress: a.emailAddress, status: a.status, lastError: (a.lastError as { message?: string } | null)?.message ?? null,
      }));
      return text({ value: list });
    },
  },
  {
    name: "list_mail_folders",
    klasse: "lesend",
    title: "Mail folders",
    description: "Mail folders of the user with item and unread counts. Well-known names: inbox, drafts, sentitems, deleteditems, junkemail, archive.",
    input: z.object({ accountId }),
    readOnly: true,
    run: (c, a) => json(c, "GET", `${mailBase(a)}/mailFolders?$top=100`),
  },
  {
    name: "list_messages",
    klasse: "lesend",
    title: "List mails",
    description: "Newest mails in a folder (default inbox). Optional KQL search (from:, subject:, received>=2026-01-01, free words) or only unread. Returns id, subject, sender, date and a preview; use get_message for the full text.",
    input: z.object({
      folder: z.string().max(200).default("inbox").describe("Folder id or well-known name (inbox, sentitems, drafts, archive …)"),
      top: top(50, 10),
      search: z.string().max(500).optional().describe("KQL search, e.g. 'from:anna subject:report'"),
      unreadOnly: z.boolean().default(false),
      accountId,
    }),
    readOnly: true,
    run: (c, a) => {
      const search = a.search as string | undefined;
      const query = q({
        $top: a.top as number,
        $select: MSG_LIST,
        ...(search ? { $search: `"${search.replace(/"/g, "'")}"` } : { $orderby: "receivedDateTime desc" }),
        ...(a.unreadOnly ? { $filter: "isRead eq false" } : {}),
      });
      return json(c, "GET", `${mailBase(a)}/mailFolders/${seg(String(a.folder))}/messages${query}`);
    },
  },
  {
    name: "get_message",
    klasse: "lesend",
    title: "Read mail",
    description: "Full mail (sender, recipients, date, plain-text body) by id from list_messages or search. For a mail of an additional account pass the same accountId as for list_messages.",
    input: z.object({ id: z.string().min(1).max(2000), accountId }),
    readOnly: true,
    run: (c, a) => json(c, "GET", `${mailBase(a)}/messages/${seg(String(a.id))}${q({ $select: MSG_ONE })}`, undefined, { prefer: 'outlook.body-content-type="text"' }),
  },
  {
    name: "create_draft",
    klasse: "eigen",
    title: "Draft mail",
    description: "Create a mail draft in the drafts folder (not sent). Returns the draft id for send_draft.",
    input: z.object({
      to: addresses.min(1),
      cc: addresses.optional(),
      subject: z.string().max(998),
      body: z.string().max(200_000),
      html: z.boolean().default(false).describe("body is HTML instead of plain text"),
    }),
    readOnly: false,
    run: (c, a) => json(c, "POST", "/v1.0/me/messages", {
      subject: a.subject, body: { contentType: a.html ? "html" : "text", content: a.body },
      toRecipients: recipients(a.to as string[]), ccRecipients: recipients(a.cc as string[] | undefined),
    }),
  },
  {
    name: "send_draft",
    klasse: "aussen",
    title: "Send draft",
    description: "Send an existing draft by id. Sends mail on behalf of the user.",
    input: z.object({ id: z.string().min(1).max(2000) }),
    readOnly: false,
    outward: true,
    run: (c, a) => json(c, "POST", `/v1.0/me/messages/${seg(String(a.id))}/send`),
  },
  {
    name: "send_mail",
    klasse: "aussen",
    title: "Send mail",
    description: "Send a new mail on behalf of the user (saved to sent items).",
    input: z.object({
      to: addresses.min(1),
      cc: addresses.optional(),
      subject: z.string().max(998),
      body: z.string().max(200_000),
      html: z.boolean().default(false),
    }),
    readOnly: false,
    outward: true,
    run: (c, a) => json(c, "POST", "/v1.0/me/sendMail", {
      message: {
        subject: a.subject, body: { contentType: a.html ? "html" : "text", content: a.body },
        toRecipients: recipients(a.to as string[]), ccRecipients: recipients(a.cc as string[] | undefined),
      },
      saveToSentItems: true,
    }),
  },
  {
    name: "reply_to_message",
    klasse: "aussen",
    title: "Reply to mail",
    description: "Reply (or reply all) to a mail with a comment. Sends mail on behalf of the user.",
    input: z.object({ id: z.string().min(1).max(2000), comment: z.string().max(200_000), replyAll: z.boolean().default(false) }),
    readOnly: false,
    outward: true,
    run: (c, a) => json(c, "POST", `/v1.0/me/messages/${seg(String(a.id))}/${a.replyAll ? "replyAll" : "reply"}`, { comment: a.comment }),
  },
  {
    name: "list_events",
    klasse: "lesend",
    title: "Calendar",
    description: "Events of the user's calendar between start and end (ISO 8601, e.g. 2026-11-03T00:00:00). Times are returned in the given time zone.",
    input: z.object({
      start: z.string().min(10).max(40),
      end: z.string().min(10).max(40),
      timeZone: z.string().max(64).default("Europe/Berlin"),
      top: top(100, 30),
    }),
    readOnly: true,
    run: (c, a) => json(c, "GET", `/v1.0/me/calendarView${q({ startDateTime: a.start as string, endDateTime: a.end as string, $top: a.top as number, $orderby: "start/dateTime", $select: "id,subject,start,end,location,organizer,isAllDay,attendees,bodyPreview" })}`, undefined, { prefer: `outlook.timezone="${String(a.timeZone).replace(/"/g, "")}"` }),
  },
  {
    name: "create_event",
    klasse: "aussen",
    title: "Create event",
    description: "Create an event in the user's calendar. With attendees, invitations are sent on behalf of the user.",
    input: z.object({
      subject: z.string().min(1).max(255),
      start: z.string().min(10).max(40).describe("Local start, e.g. 2026-11-04T10:00:00"),
      end: z.string().min(10).max(40),
      timeZone: z.string().max(64).default("Europe/Berlin"),
      location: z.string().max(255).optional(),
      body: z.string().max(100_000).optional(),
      attendees: addresses.optional(),
      isAllDay: z.boolean().default(false),
    }),
    readOnly: false,
    outward: true,
    // Einladungen gehen nur mit Teilnehmern hinaus; ohne sie ist es ein Eintrag im eigenen Kalender
    aussenWenn: (a) => Array.isArray(a.attendees) && a.attendees.length > 0,
    run: (c, a) => json(c, "POST", "/v1.0/me/events", {
      subject: a.subject,
      start: { dateTime: a.start, timeZone: a.timeZone },
      end: { dateTime: a.end, timeZone: a.timeZone },
      isAllDay: a.isAllDay,
      ...(a.location ? { location: { displayName: a.location } } : {}),
      ...(a.body ? { body: { contentType: "text", content: a.body } } : {}),
      ...(a.attendees ? { attendees: (a.attendees as string[]).map((address) => ({ emailAddress: { address }, type: "required" })) } : {}),
    }),
  },
  {
    name: "list_contacts",
    klasse: "lesend",
    title: "Contacts",
    description: "Contacts of the user (name, mail addresses, phones, company).",
    input: z.object({ top: top(200, 50) }),
    readOnly: true,
    run: (c, a) => json(c, "GET", `/v1.0/me/contacts${q({ $top: a.top as number, $select: "id,displayName,emailAddresses,businessPhones,mobilePhone,companyName,jobTitle" })}`),
  },
  {
    name: "list_task_lists",
    klasse: "lesend",
    title: "Task lists",
    description: "To-do lists of the user (ids for list_tasks and create_task).",
    input: z.object({}),
    readOnly: true,
    run: (c) => json(c, "GET", "/v1.0/me/todo/lists"),
  },
  {
    name: "list_tasks",
    klasse: "lesend",
    title: "Tasks",
    description: "Tasks in a to-do list; by default only open ones.",
    input: z.object({ listId: z.string().min(1).max(500), includeCompleted: z.boolean().default(false), top: top(200, 50) }),
    readOnly: true,
    run: (c, a) => json(c, "GET", `/v1.0/me/todo/lists/${seg(String(a.listId))}/tasks${q({ $top: a.top as number, ...(a.includeCompleted ? {} : { $filter: "status ne 'completed'" }) })}`),
  },
  {
    name: "create_task",
    klasse: "eigen",
    title: "Create task",
    description: "Create a task in a to-do list.",
    input: z.object({
      listId: z.string().min(1).max(500),
      title: z.string().min(1).max(255),
      dueDate: z.string().max(40).optional().describe("Due date, e.g. 2026-11-10"),
      body: z.string().max(100_000).optional(),
    }),
    readOnly: false,
    run: (c, a) => json(c, "POST", `/v1.0/me/todo/lists/${seg(String(a.listId))}/tasks`, {
      title: a.title,
      ...(a.dueDate ? { dueDateTime: { dateTime: `${String(a.dueDate).slice(0, 10)}T00:00:00`, timeZone: "UTC" } } : {}),
      ...(a.body ? { body: { contentType: "text", content: a.body } } : {}),
    }),
  },
  {
    name: "update_task",
    klasse: "eigen",
    title: "Update task",
    description: "Change title or status of a task (status: notStarted, inProgress, completed).",
    input: z.object({
      listId: z.string().min(1).max(500),
      taskId: z.string().min(1).max(500),
      title: z.string().min(1).max(255).optional(),
      status: z.enum(["notStarted", "inProgress", "completed", "waitingOnOthers", "deferred"]).optional(),
    }),
    readOnly: false,
    run: (c, a) => json(c, "PATCH", `/v1.0/me/todo/lists/${seg(String(a.listId))}/tasks/${seg(String(a.taskId))}`, {
      ...(a.title ? { title: a.title } : {}), ...(a.status ? { status: a.status } : {}),
    }),
  },
  {
    name: "list_files",
    klasse: "lesend",
    title: "Files",
    description: "Files and folders in the user's drive: root by default, or a folder path like /Documents/Projects.",
    input: z.object({ path: z.string().max(2000).default("/"), top: top(200, 100) }),
    readOnly: true,
    run: (c, a) => {
      const p = String(a.path ?? "/");
      const base = p.replace(/\/+$/, "") === "" ? "/v1.0/me/drive/root" : drivePath(p);
      return json(c, "GET", `${base}/children${q({ $top: a.top as number, $select: "id,name,size,folder,file,lastModifiedDateTime,webUrl" })}`);
    },
  },
  {
    name: "read_file",
    klasse: "lesend",
    title: "Read file",
    description: "Text content of a file in the user's drive (by item id or path, at most 1 MB, text formats only).",
    input: z.object({ itemId: z.string().max(2000).optional(), path: z.string().max(2000).optional() }),
    readOnly: true,
    run: async (c, a) => {
      if (!a.itemId && !a.path) return { content: [{ type: "text", text: "itemId or path is required" }], isError: true };
      const base = a.itemId ? `/v1.0/me/drive/items/${seg(String(a.itemId))}` : drivePath(String(a.path));
      const meta = await call(c, "GET", base);
      if (meta.status >= 400) return fail(meta);
      const m = meta.json<{ name?: string; size?: number; file?: { mimeType?: string }; folder?: unknown }>() ?? {};
      if (m.folder) return { content: [{ type: "text", text: `${m.name} is a folder; use list_files.` }], isError: true };
      if ((m.size ?? 0) > MAX_FILE) return { content: [{ type: "text", text: `${m.name}: ${m.size} bytes is larger than 1 MB.` }], isError: true };
      if (!TEXTUAL.test(m.file?.mimeType ?? "") && !TEXT_EXT.test(m.name ?? "")) {
        return { content: [{ type: "text", text: `${m.name} (${m.file?.mimeType ?? "unknown type"}) is not a text file.` }], isError: true };
      }
      const r = await call(c, "GET", `${base}/content`);
      if (r.status >= 400) return fail(r);
      return text(`# ${m.name}\n\n${r.body.toString("utf8")}`);
    },
  },
  {
    name: "search",
    klasse: "lesend",
    title: "Search",
    description: "Search across the user's mails, events and files (Microsoft Search syntax: free words, from:, subject:).",
    input: z.object({
      query: z.string().min(1).max(500),
      entityTypes: z.array(z.enum(["message", "event", "driveItem"])).min(1).default(["message", "event", "driveItem"]),
      size: top(50, 10),
    }),
    readOnly: true,
    run: (c, a) => json(c, "POST", "/v1.0/search/query", {
      requests: [{ entityTypes: a.entityTypes, query: { queryString: a.query }, from: 0, size: a.size }],
    }),
  },
];

const KLASSEN: ReadonlySet<string> = new Set<ToolKlasse>(["lesend", "eigen", "aussen"]);

/**
 * Jedes Werkzeug braucht eine Einstufung, die zu seinen übrigen Angaben passt – sonst wird es nicht angeboten (wirft).
 * Gilt beim Laden dieser Datei für TOOLS und beim Registrieren am MCP-Server (mcp/route.ts).
 */
export function assertClassified(tools: readonly ToolDef[]): void {
  for (const t of tools) {
    if (!KLASSEN.has(t.klasse)) throw new Error(`MCP-Werkzeug ${t.name}: Einstufung (klasse) fehlt`);
    if ((t.klasse === "lesend") !== t.readOnly) throw new Error(`MCP-Werkzeug ${t.name}: klasse und readOnly widersprechen sich`);
    if ((t.klasse === "aussen") !== !!t.outward) throw new Error(`MCP-Werkzeug ${t.name}: klasse und outward widersprechen sich`);
    if (t.aussenWenn && t.klasse !== "aussen") throw new Error(`MCP-Werkzeug ${t.name}: aussenWenn nur bei klasse "aussen"`);
  }
}
assertClassified(TOOLS);

/** Braucht dieser Aufruf die Freigabe der Person? (a = geprüfte Argumente) */
export const needsApproval = (t: ToolDef, a: Record<string, unknown>): boolean =>
  t.klasse === "aussen" && (t.aussenWenn ? t.aussenWenn(a) : true);

/**
 * Was die Person vor einer Freigabe sehen muss. send_draft trägt nur die Kennung des Entwurfs – der Entwurf selbst
 * entstand ohne Freigabe (create_draft). Deshalb werden Empfänger (An/Cc/Bcc), Betreff und Textanfang nachgeladen und
 * unter denselben Namen gezeigt wie bei send_mail (to, cc, subject, body). undefined = der Entwurf liess sich nicht
 * laden: dann gibt es nichts, was die Person freigeben könnte.
 */
export async function approvalDetails(ctx: ToolContext, tool: string, input: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  if (tool !== "send_draft") return input;
  const id = typeof input.id === "string" ? input.id : "";
  if (!id) return undefined;
  const r = await call(ctx, "GET", `/v1.0/me/messages/${seg(id)}`, undefined, { prefer: 'outlook.body-content-type="text"' });
  if (r.status >= 400) return undefined;
  const m = r.json<Record<string, unknown>>();
  if (!m || typeof m !== "object") return undefined;
  const adr = (xs: unknown) =>
    (Array.isArray(xs) ? xs : []).map((x) => (x as { emailAddress?: { address?: unknown } } | null)?.emailAddress?.address).filter((x): x is string => typeof x === "string" && !!x);
  const body = typeof m.bodyPreview === "string" && m.bodyPreview ? m.bodyPreview : String((m.body as { content?: unknown } | undefined)?.content ?? "");
  const cc = adr(m.ccRecipients);
  const bcc = adr(m.bccRecipients);
  return {
    to: adr(m.toRecipients),
    ...(cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    subject: String(m.subject ?? ""),
    body: body.replace(/\s+/g, " ").trim().slice(0, 500),
    ...(m.hasAttachments === true ? { attachments: true } : {}),
    id,
  };
}
