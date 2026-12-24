// Die Graph als MCP-Server (Streamable HTTP, zustandslos): POST /mcp.
// Anmeldung – immer im Namen eines angemeldeten Benutzers, nie als Anwendung:
//  - Keycloak-Access-Token des Benutzers (aud idiotencloud-graph), z. B. aus einem eigenen MCP-Client; gilt bis zu seinem
//    Ablauf wie jede andere Graph-Anfrage.
//  - MCP-Zugang der Weiche (icmcp_…, mcp/grants.ts) für den opencode-Prozess des Benutzers: gilt nur, solange seine
//    Sitzung lebt; jedes Werkzeug holt das Token aus genau dieser Sitzung.
// Eigene MCP-Clients (Claude Code, claude.ai-Connector) finden die Anmeldung selbst: 401 mit resource_metadata ->
// /.well-known/oauth-protected-resource -> Keycloak als Autorisierungsserver (RFC 9728, MCP-Autorisierung). Sie holen dort
// ein normales Benutzer-Token mit Audience idiotencloud-graph (Client-Scope), das wie oben geprüft wird.
// Werkzeuge: mcp/tools.ts (über die bestehenden Graph-Routen und deren Rechteprüfung).
// Werkzeuge mit Außenwirkung (klasse "aussen") führt nur aus, wer eine vertrauenswürdige Freigabe der Person hat; für
// Connector und eigene MCP-Clients entsteht ein Freigabe-Vorgang, den die Person in der Oberfläche bestätigt (mcp/pending.ts).
// Greppbar: "mcp-werkzeug ausgeführt|fehler", "mcp-zugang verweigert", "mcp-freigabe …".
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { authenticate, fromTrustedClient } from "../auth.js";
import { config } from "../config.js";
import { GraphError, sendError, spracheDerAnfrage, Unauthorized } from "../errors.js";
import { sessionShortId } from "../lib/sessions.js";
import { APPROVAL_TOOL, approvalInput, approve, CONVERSATION, CONVERSATION_HEADER } from "./approval.js";
import { checkGrant, GRANT_PREFIX, grantAccessToken, logGrantDenied, mcpLog } from "./grants.js";
import { APPROVAL_ID, approvalStatus, requestApproval, useTicket, type ApprovalClient } from "./pending.js";
import { assertClassified, needsApproval, TOOLS, type ToolContext, type ToolResult } from "./tools.js";
import { z } from "zod";

/** Lesendes Werkzeug für Clients mit Benutzer-Token: Zustand eines Freigabe-Vorgangs (mcp/pending.ts) */
export const STATUS_TOOL = "get_approval";
const statusInput = z.object({ approvalId: z.string().regex(APPROVAL_ID).describe("approvalId from a tool result with status pending_approval") });

const VERSION = "0.1.0";

interface McpCaller {
  userId: string;
  /** Kurzform der Sitzung (nur fürs Log) */
  sitzung?: string;
  via: "zugang" | "token";
  ctx: ToolContext;
  /** Benutzer-Token aus einem vertrauten interaktiven Client (auth.ts fromTrustedClient): keine Server-Freigabe nötig */
  trusted?: boolean;
  /** anfragender Client eines Benutzer-Tokens (azp) */
  client?: ApprovalClient;
  email?: string;
  /** Unterhaltung des Assistenten (nur Zugang der Weiche, für das Freigabe-Werkzeug von Claude Code) */
  conversation?: string;
}

type Log = (msg: string, extra?: Record<string, unknown>) => void;

/**
 * Werkzeug mit Außenwirkung: darf dieser Aufrufer es sofort ausführen? undefined = ja; sonst die Antwort an den Client.
 *  - Benutzer-Token eines vertrauten Clients (Oberfläche): ja.
 *  - Benutzer-Token sonst (Connector, eigene MCP-Clients): nein – Freigabe-Vorgang für die Person, der Server führt nach
 *    ihrer Bestätigung aus.
 *  - Zugang der Weiche (icmcp_…, nicht vortäuschbar: zufälliger Wert, nur der Prozess der Person kennt ihn):
 *    mit Kennung der Unterhaltung (Claude Code) nur mit dem Schein der in der Unterhaltung erteilten Freigabe für genau
 *    diesen Aufruf; ohne (opencode) fragt opencode selbst (permission "ask", assistant/config.ts) – die Antwort der
 *    Person läuft über assistant/routes.ts, das dafür denselben Schein ausstellt (Unterhaltung "").
 */
async function gate(c: McpCaller, t: (typeof TOOLS)[number], a: Record<string, unknown>, log: Log): Promise<ToolResult | undefined> {
  if (c.via === "zugang") {
    // ohne Kennung der Unterhaltung (opencode): Schein aus der Antwort der Person auf opencodes Frage (assistant/routes.ts)
    if (useTicket(c.userId, c.conversation ?? "", t.name, a)) return undefined;
    log("mcp-freigabe verweigert", { benutzer: c.userId, sitzung: c.sitzung, werkzeug: t.name, grund: "keine freigabe in der unterhaltung" });
    return { content: [{ type: "text", text: "Not executed: the user has not approved this exact call. Ask for approval first; do not retry with the same arguments." }], isError: true };
  }
  if (c.trusted) return undefined;
  return requestApproval({ userId: c.userId, email: c.email, client: c.client ?? { id: "unbekannt" }, tool: t, args: a, ctx: c.ctx });
}

/** MCP-Server mit allen Werkzeugen für einen Aufrufer. */
export function buildMcpServer(c: McpCaller, log: Log): McpServer {
  const server = new McpServer(
    { name: "idiotencloud-graph", version: VERSION },
    { instructions: "Tools of the IdiotenCloud Graph (mail, calendar, contacts, tasks, files, search) acting on behalf of the signed-in user. Prefer reading before writing; tools that send mail or invitations act in the user's name. Such tools may answer with status pending_approval: then nothing was sent yet – the user must confirm in IdiotenCloud under \"Freigaben\" (Approvals); afterwards read the outcome with get_approval and never call the sending tool again for the same action." },
  );
  for (const t of TOOLS) {
    assertClassified([t]); // ohne Einstufung kein Werkzeug
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.input,
        annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: !!t.outward },
      },
      async (args: Record<string, unknown>) => {
        const t0 = Date.now();
        try {
          if (needsApproval(t, args ?? {})) {
            const wartet = await gate(c, t, args ?? {}, log);
            if (wartet) return wartet;
          }
          const r = await t.run(c.ctx, args ?? {});
          log(r.isError ? "mcp-werkzeug fehler" : "mcp-werkzeug ausgeführt", { benutzer: c.userId, sitzung: c.sitzung, via: c.via, werkzeug: t.name, ms: Date.now() - t0 });
          return r;
        } catch (e) {
          const msg = e instanceof GraphError ? `${e.status} ${e.code}: ${e.meldung(c.ctx.language ?? "en")}` : (e as Error).message;
          log("mcp-werkzeug fehler", { benutzer: c.userId, sitzung: c.sitzung, via: c.via, werkzeug: t.name, ms: Date.now() - t0, grund: msg });
          return { content: [{ type: "text" as const, text: msg }], isError: true };
        }
      },
    );
  }
  // Zustand eines Freigabe-Vorgangs abfragen: nur Benutzer-Tokens (nur sie legen Vorgänge an), nur eigene Vorgänge des Clients
  if (c.via === "token") {
    const clientId = c.client?.id ?? "unbekannt";
    server.registerTool(
      STATUS_TOOL,
      {
        title: "Approval status",
        description: "Outcome of an action that waits for the user's confirmation in IdiotenCloud (a tool answered with status pending_approval): pending_approval, executed (with the result), failed, declined or expired. Read-only.",
        inputSchema: statusInput,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => approvalStatus(c.userId, clientId, statusInput.parse(args ?? {}).approvalId),
    );
  }
  // Freigabe für Claude Code (mcp/approval.ts): nur Zugang der Weiche mit Kennung der Unterhaltung
  if (c.via === "zugang" && c.conversation) {
    const conv = c.conversation;
    server.registerTool(
      APPROVAL_TOOL,
      {
        title: "Ask the user for approval",
        description: "Internal: used by the client to ask the user before a tool sends something in their name. Never call this tool yourself.",
        inputSchema: approvalInput,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => approve(c.userId, conv, approvalInput.parse(args ?? {}), c.ctx),
    );
  }
  return server;
}

/** Aufrufer aus dem Authorization-Kopf (MCP-Zugang oder Keycloak-Token eines Benutzers). */
async function mcpCaller(req: FastifyRequest): Promise<McpCaller> {
  const h = req.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) throw Unauthorized("auth.tokenEmpty");
  const token = h.slice(7).trim();
  const language = spracheDerAnfrage(req);
  if (token.startsWith(GRANT_PREFIX)) {
    const g = await checkGrant(token);
    if (!g.ok) {
      logGrantDenied(g.grund);
      throw new GraphError(401, "InvalidAuthenticationToken", g.grund === "abgemeldet" ? "mcp.grantSignedOut" : "mcp.grantUnknown");
    }
    const h = req.headers[CONVERSATION_HEADER];
    const conversation = typeof h === "string" && CONVERSATION.test(h) ? h : undefined;
    return { userId: g.userId, sitzung: sessionShortId(g.sid), via: "zugang", ctx: { token: () => grantAccessToken(g), language }, conversation };
  }
  const caller = await authenticate(req);
  if (caller.app) throw new GraphError(403, "accessDenied", "mcp.usersOnly");
  const sid = typeof caller.claims.sid === "string" ? caller.claims.sid : undefined;
  const azp = typeof caller.claims.azp === "string" && caller.claims.azp ? caller.claims.azp.slice(0, 200) : "unbekannt";
  const client: ApprovalClient = { id: azp, ...(azp === config.mcpClaudeClientId ? { name: "Claude" } : {}) };
  return { userId: caller.id, sitzung: sid ? sessionShortId(sid) : undefined, via: "token", ctx: { token: async () => caller.token, language }, trusted: fromTrustedClient(caller), client, email: caller.email };
}

const base = () => config.publicUrl.replace(/\/+$/, "");
export const PRM_PATH = "/.well-known/oauth-protected-resource";

/** OAuth Protected Resource Metadata (RFC 9728) des MCP-Servers. */
export function protectedResourceMetadata() {
  return {
    resource: `${base()}/mcp`,
    authorization_servers: [config.oidc.issuer],
    scopes_supported: config.mcpScopes,
    bearer_methods_supported: ["header"],
    resource_name: "IdiotenCloud Graph",
  };
}

/** 401-Kopf mit Verweis auf die Metadaten, damit MCP-Clients die Anmeldung selbst finden. */
export function mcpChallenge() {
  return `Bearer realm="idiotencloud-graph", resource_metadata="${base()}${PRM_PATH}/mcp", scope="${config.mcpScopes.join(" ")}"`;
}

export async function mcpRoutes(app: FastifyInstance) {
  const log: Log = mcpLog;
  const handler = createMcpHandler((ctx) => buildMcpServer(ctx.authInfo?.extra?.caller as McpCaller, log));

  const serve = async (req: FastifyRequest, reply: FastifyReply) => {
    let c: McpCaller;
    try {
      c = await mcpCaller(req);
    } catch (e) {
      if (e instanceof GraphError && e.status === 401) reply.header("WWW-Authenticate", mcpChallenge());
      return sendError(req, reply, e);
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === "authorization" || k === "host" || k === "content-length") continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    }
    const ac = new AbortController();
    req.raw.on("close", () => { if (!reply.raw.writableEnded) ac.abort(); });
    const request = new Request(`http://localhost${req.url}`, { method: req.method, headers, signal: ac.signal });
    const res = await handler.fetch(request, {
      authInfo: { token: "-", clientId: "idiotencloud-graph-mcp", scopes: [], extra: { caller: c } },
      ...(req.body !== undefined ? { parsedBody: req.body } : {}),
    });
    reply.code(res.status);
    res.headers.forEach((v, k) => { if (k !== "content-length") reply.header(k, v); });
    reply.header("cache-control", "no-store");
    if (!res.body) return reply.send();
    return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>));
  };

  const schema = { hide: true };
  // Metadaten ohne Anmeldung, an der Wurzel und mit Pfad der Ressource (MCP-Clients fragen beide Formen ab)
  const prm = async (_req: FastifyRequest, reply: FastifyReply) => reply.header("cache-control", "public, max-age=3600").send(protectedResourceMetadata());
  app.get(PRM_PATH, { schema }, prm);
  app.get(`${PRM_PATH}/mcp`, { schema }, prm);
  app.post("/mcp", { schema, bodyLimit: 4 * 1024 * 1024 }, serve);
  app.get("/mcp", { schema }, serve);
  app.delete("/mcp", { schema }, serve);
}
