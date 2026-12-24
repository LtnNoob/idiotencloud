// Assistent; Pfade nach dem Schema der Chat-API von Microsoft Graph: /v1.0/copilot/…
// Nur delegiert (Benutzer-Token, keine Anwendungen) und nur mit einer lebenden Sitzung dieses Geräts in der Graph
// (die Web-Oberfläche übergibt sie nach der Anmeldung). Die Oberfläche spricht ausschliesslich hierüber mit opencode.
//   GET    /v1.0/copilot/status
//   GET    /v1.0/copilot/providers                      Katalog + eigener Stand (Schlüssel nur maskiert)
//   PUT    /v1.0/copilot/providers/{id}                 { apiKey | baseURL, models, apiKey? , label? } prüfen + verschlüsselt speichern
//   DELETE /v1.0/copilot/providers/{id}
//   GET    /v1.0/copilot/models                         Modelle der angebundenen Anbieter (aus opencode)
//   GET|PATCH /v1.0/copilot/settings                    { defaultModel, smallModel }
//   GET|POST  /v1.0/copilot/conversations               Verlauf (dauerhaft je Benutzer) / neue Unterhaltung
//   GET|PATCH|DELETE /v1.0/copilot/conversations/{id}
//   GET    /v1.0/copilot/conversations/{id}/messages
//   POST   /v1.0/copilot/conversations/{id}/chat            { message: { text }, model?, agent? } -> Antwort (wartet)
//   POST   /v1.0/copilot/conversations/{id}/chatOverStream  dasselbe als Server-Sent Events (Text-Stücke, Werkzeuge, Freigaben)
//   POST   /v1.0/copilot/conversations/{id}/cancel
//   POST   /v1.0/copilot/conversations/{id}/permissions/{pid}  { reply: once | always | reject }
// "Claude (eigenes Abo)" (assistant/claude-account.ts) – nur für sich selbst, nie in einer Vertretung (Claim impersonator):
//   GET    /v1.0/copilot/providers/claude-subscription/status          angemeldet? (nie Zugangsdaten)
//   POST   /v1.0/copilot/providers/claude-subscription/login           Anmeldung beginnen -> { url } (Anthropics Anmeldeseite)
//   POST   /v1.0/copilot/providers/claude-subscription/login/complete  { code } (Code von Anthropics Seite, einmal an Claude Code)
//   DELETE /v1.0/copilot/providers/claude-subscription/login           angefangene Anmeldung verwerfen
//   DELETE /v1.0/copilot/providers/claude-subscription                 abmelden (claude auth logout)
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate, requireTrustedClient, type Caller } from "../auth.js";
import { config } from "../config.js";
import { BadRequest, GraphError, NotFound, spracheDerAnfrage } from "../errors.js";
import { touchUserActivity } from "../lib/sessions.js";
import { grantAccessToken } from "../mcp/grants.js";
import { grantTicket } from "../mcp/pending.js";
import { approvalDetails } from "../mcp/tools.js";
import type { ClaudeStatus } from "./claude-account.js";
import { MCP_NAME } from "./config.js";
import { assistantHub, type Caller4Hub, type Instance, type OcEvent } from "./hub.js";
import type { ProviderView } from "./keys.js";

const CLAUDE_ID = "claude-subscription";

const TAG = "Assistant";
const SES = /^ses[A-Za-z0-9_-]{1,120}$/;
const PER = /^per[A-Za-z0-9_-]{1,120}$/;
// Die Modell-Kennung beginnt nie mit "-" (sie geht beim Claude-Abo als Wert von --model an `claude`) und nie mit "/"
const MODEL = /^[a-z0-9][a-z0-9._-]{0,80}\/[\w.:@+][\w.:/@+-]{0,199}$/i;
const STREAM_MAX_MS = 20 * 60_000;

const iso = (ms: unknown) => (typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : null);

async function hubCaller(req: FastifyRequest): Promise<{ caller: Caller; hc: Caller4Hub }> {
  const caller = await authenticate(req);
  if (caller.app) throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
  // Der Assistent gehört zur Oberfläche: Anbieter-Schlüssel, eigene Modell-Endpunkte (lesen alle Prompts mit), Claude-Abo
  // und Unterhaltungen sind mit dem Token eines angebundenen MCP-Clients (Connector) nicht erreichbar.
  requireTrustedClient(caller);
  const sid = typeof caller.claims.sid === "string" && caller.claims.sid ? caller.claims.sid : undefined;
  if (!sid) throw new GraphError(403, "accessDenied", "copilot.notSignedIn");
  const language = spracheDerAnfrage(req);
  return { caller, hc: { id: caller.id, sid, name: caller.name, email: caller.email, language } };
}

/** Vertretung (Keycloak "als Benutzer anmelden", Claim impersonator) */
const impersonating = (c: Caller) => c.claims?.impersonator !== undefined;

/** Claude-Anmeldung: nur die Person selbst – keine Anwendung, keine Vertretung; nur wenn eingerichtet */
async function claudeCaller(req: FastifyRequest) {
  const r = await hubCaller(req);
  if (impersonating(r.caller)) throw new GraphError(403, "ErrorAccessDenied", "copilot.claudeImpersonation");
  const account = assistantHub().claude;
  if (!account) throw new GraphError(503, "serviceNotAvailable", "copilot.claudeNotConfigured");
  return { ...r, account };
}

const claudeView = (s: ClaudeStatus) => ({ loggedIn: s.loggedIn, authMethod: s.authMethod ?? null, subscriptionType: s.subscriptionType ?? null, email: s.email ?? null });

/** In einer Vertretung nie mit dem Claude-Abo der Person arbeiten (Nutzung für andere ist ausgeschlossen) */
async function guardImpersonation(caller: Caller, userId: string) {
  if (!impersonating(caller)) return;
  const account = assistantHub().claude;
  if (account && (await account.status(userId)).loggedIn) throw new GraphError(403, "ErrorAccessDenied", "copilot.claudeImpersonation");
}

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (b === undefined || b === null || b === "") return {};
  if (typeof b !== "object" || Array.isArray(b)) throw BadRequest("request.bodyNotObject");
  return b as Record<string, unknown>;
}

const sessionId = (v: unknown) => {
  if (typeof v !== "string" || !SES.test(v)) throw NotFound("copilot.conversationNotFound");
  return v;
};

/** Antwort von opencode prüfen (Fehler nie mit Inhalten aus opencode an den Aufrufer, nur Status). */
async function oc<T>(r: Response, notFound: Parameters<typeof NotFound>[0] = "copilot.conversationNotFound"): Promise<T> {
  if (r.status === 404) throw NotFound(notFound);
  if (!r.ok) throw new GraphError(502, "serviceNotAvailable", "copilot.upstream", { status: r.status });
  const t = await r.text();
  return (t ? JSON.parse(t) : undefined) as T;
}

interface OcSession { id: string; title?: string; parentID?: string; time?: { created?: number; updated?: number } }
const conversation = (s: OcSession) => ({
  id: s.id,
  title: s.title ?? "",
  createdDateTime: iso(s.time?.created),
  lastModifiedDateTime: iso(s.time?.updated ?? s.time?.created),
});

const toolName = (t: string) => (t.startsWith(`${MCP_NAME}_`) ? t.slice(MCP_NAME.length + 1) : t);
function errorText(e: unknown): string | undefined {
  if (!e || typeof e !== "object") return undefined;
  const x = e as { name?: string; data?: { message?: string } };
  return x.data?.message || x.name || "error";
}

interface OcPart { id: string; type: string; text?: string; synthetic?: boolean; ignored?: boolean; tool?: string; messageID?: string; state?: { status?: string; title?: string; error?: string; input?: unknown } }
function part(p: OcPart) {
  if (p.type === "text" && !p.ignored && !p.synthetic) return { type: "text", id: p.id, text: p.text ?? "" };
  if (p.type === "reasoning") return { type: "reasoning", id: p.id, text: p.text ?? "" };
  if (p.type === "tool") {
    return { type: "tool", id: p.id, tool: toolName(p.tool ?? ""), status: p.state?.status ?? "pending", title: p.state?.title ?? "", ...(p.state?.error ? { error: String(p.state.error).slice(0, 500) } : {}) };
  }
  return undefined;
}

interface OcMessage { info: Record<string, any>; parts: OcPart[] }
function message(m: OcMessage) {
  const i = m.info;
  const model = i.role === "assistant" ? (i.providerID ? `${i.providerID}/${i.modelID}` : undefined) : i.model ? `${i.model.providerID}/${i.model.modelID}` : undefined;
  const tokens = i.tokens ? { input: i.tokens.input ?? 0, output: i.tokens.output ?? 0, reasoning: i.tokens.reasoning ?? 0, total: i.tokens.total ?? (i.tokens.input ?? 0) + (i.tokens.output ?? 0) + (i.tokens.reasoning ?? 0) } : undefined;
  return {
    id: i.id,
    role: i.role,
    createdDateTime: iso(i.time?.created),
    completedDateTime: iso(i.time?.completed),
    ...(model ? { model } : {}),
    ...(i.agent ? { agent: i.agent } : {}),
    ...(tokens ? { tokens } : {}),
    ...(i.error ? { error: errorText(i.error) } : {}),
    parts: m.parts.map(part).filter((x) => !!x),
  };
}

function promptBody(b: Record<string, unknown>) {
  const msg = b.message as { text?: unknown } | undefined;
  const text = typeof msg?.text === "string" ? msg.text : typeof b.text === "string" ? b.text : undefined;
  if (!text || !text.trim() || text.length > 100_000) throw BadRequest("request.missingOrInvalid", { name: "message.text" });
  const out: Record<string, unknown> = { parts: [{ type: "text", text }] };
  if (b.model !== undefined) {
    if (typeof b.model !== "string" || !MODEL.test(b.model)) throw BadRequest("request.missingOrInvalid", { name: "model" });
    const k = b.model.indexOf("/");
    out.model = { providerID: b.model.slice(0, k), modelID: b.model.slice(k + 1) };
  }
  if (b.agent !== undefined) {
    if (b.agent !== "build" && b.agent !== "plan") throw BadRequest("request.missingOrInvalid", { name: "agent" });
    out.agent = b.agent;
  } else out.agent = "build";
  return out;
}

/** Angaben zu einer Freigabe-Frage nachladen (mcp/tools.ts approvalDetails); undefined = nicht ermittelbar */
type Details = (tool: string, input: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;

/**
 * Offene Freigabe-Fragen von opencode je Prozess: Werkzeug und genau die Argumente, die der Person gezeigt wurden. Sagt
 * sie "einmal", stellt die Graph dafür einen Schein aus (mcp/pending.ts); /mcp sendet nur mit ihm. Ein übernommener
 * opencode-Prozess kann damit nichts senden, was die Person nicht in dieser Form gesehen und erlaubt hat.
 */
const gefragt = new WeakMap<Instance, Map<string, { tool: string; args: Record<string, unknown> }>>();
function merken(i: Instance, pid: unknown, tool: string, args: Record<string, unknown>) {
  if (typeof pid !== "string") return;
  let m = gefragt.get(i);
  if (!m) gefragt.set(i, (m = new Map()));
  if (m.size >= 200) m.delete(m.keys().next().value as string);
  m.set(pid, { tool, args });
}

/**
 * Ereignisse einer Unterhaltung als SSE an den Aufrufer, bis opencode sie als erledigt meldet.
 * release gibt den Platz der Antwort frei (hub.beginTurn), details lädt nach, was eine Freigabe-Frage zeigen muss.
 */
function streamTurn(req: FastifyRequest, reply: FastifyReply, i: Instance, id: string, prompt: Record<string, unknown>, release: () => void, details: Details, language: string) {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "request-id": req.id, connection: "keep-alive" });
  let open = true;
  const send = (event: string, data: unknown) => { if (open) raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  const roles = new Map<string, string>();
  const pending = new Map<string, OcEvent[]>();
  const kinds = new Map<string, string>();
  let busySeen = false;
  let finished = false;
  /** letzte Eingabe je Werkzeug in dieser Antwort (für Freigabe-Fragen, die selbst keine Eingabe tragen) */
  const toolInputs = new Map<string, Record<string, unknown>>();
  /** Eingabe je Werkzeug-Aufruf (callID), falls die Frage den Aufruf nennt */
  const callInputs = new Map<string, Record<string, unknown>>();
  i.busy++;

  const emitPart = (ev: OcEvent) => {
    const p = ev.properties as Record<string, any>;
    if (ev.type === "message.part.updated") {
      const x = part(p.part as OcPart);
      kinds.set(p.part.id, p.part.type);
      if (x) send("part", { messageId: p.part.messageID, ...x });
    } else if (ev.type === "message.part.delta") {
      const k = kinds.get(p.partID);
      if (p.field === "text" && (k === "text" || k === "reasoning")) send("delta", { messageId: p.messageID, partId: p.partID, kind: k, delta: p.delta });
    }
  };
  const finish = (reason: "done" | "error" | "timeout", extra: Record<string, unknown> = {}) => {
    if (finished) return;
    finished = true;
    i.busy = Math.max(0, i.busy - 1);
    i.lastUsed = Date.now();
    i.events.off("event", onEvent);
    i.proc.off("exit", onExit);
    clearTimeout(timer);
    release();
    send(reason === "done" ? "done" : "error", extra);
    if (open) raw.end();
    open = false;
  };
  const onEvent = (ev: OcEvent) => {
    const p = ev.properties as Record<string, any>;
    const sid = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
    if (sid !== id) return;
    switch (ev.type) {
      case "message.updated": {
        const info = p.info as Record<string, any>;
        roles.set(info.id, info.role);
        if (info.role === "assistant") {
          send("message", message({ info, parts: [] }));
          for (const e of pending.get(info.id) ?? []) emitPart(e);
        }
        pending.delete(info.id);
        return;
      }
      case "message.part.updated":
      case "message.part.delta": {
        if (p.part?.type === "tool" && typeof p.part.tool === "string" && p.part.state?.input && typeof p.part.state.input === "object") {
          toolInputs.set(toolName(p.part.tool), p.part.state.input as Record<string, unknown>);
          if (typeof p.part.callID === "string") callInputs.set(p.part.callID, p.part.state.input as Record<string, unknown>);
        }
        const mid = p.part?.messageID ?? p.messageID;
        const role = roles.get(mid);
        if (role === "assistant") emitPart(ev);
        else if (role === undefined) pending.set(mid, [...(pending.get(mid) ?? []), ev].slice(-500));
        return;
      }
      case "permission.asked": {
        const tool = toolName(String(p.permission ?? ""));
        const meta = (p.metadata && typeof p.metadata === "object" ? p.metadata : {}) as Record<string, unknown>;
        const ask = (input: Record<string, unknown>) => send("permission", { id: p.id, tool, patterns: p.patterns ?? [], input });
        // Argumente des Aufrufs: aus dem Werkzeug-Teil davor (opencode fragt bei MCP-Werkzeugen ohne eigene Angaben)
        const args = (typeof p.tool?.callID === "string" ? callInputs.get(p.tool.callID) : undefined) ?? toolInputs.get(tool) ?? meta;
        merken(i, p.id, tool, args);
        if (tool !== "send_draft" || Array.isArray(meta.to)) { ask(Object.keys(meta).length ? meta : args); return; } // mit Empfängern: schon nachgeladen (Freigabe der Graph für Claude Code)
        // send_draft nennt nur eine Kennung: zeigen, an wen der Entwurf geht und was drinsteht
        const known = typeof meta.id === "string" ? meta : { ...meta, ...(toolInputs.get(tool) ?? {}) };
        const unloaded = { ...known, note: language.startsWith("de") ? "Der Entwurf ließ sich nicht laden – Empfänger und Inhalt sind unbekannt." : "The draft could not be loaded – recipients and content are unknown." };
        void details(tool, known).then((x) => ask(x ?? unloaded), () => ask(unloaded));
        return;
      }
      case "permission.replied":
        send("permissionReplied", { id: p.requestID ?? p.permissionID ?? p.id, reply: p.reply ?? p.response });
        return;
      case "session.error":
        send("error", { message: errorText(p.error) ?? "error" });
        return;
      case "session.status":
        if (p.status?.type === "busy") busySeen = true;
        if (p.status?.type === "retry") send("retry", { attempt: p.status.attempt, message: String(p.status.message ?? "").slice(0, 500) });
        if (p.status?.type === "idle" && busySeen) finish("done");
        return;
      case "session.idle":
        finish("done");
        return;
    }
  };
  const timer = setTimeout(() => finish("timeout", { message: "timeout" }), STREAM_MAX_MS);
  // Prozess weg (abgemeldet, Einstellungen geändert, abgestürzt): die Antwort endet, der Platz wird frei
  const onExit = () => finish("error", { message: "stopped" });
  i.proc.once("exit", onExit);
  i.events.on("event", onEvent);
  // Abbruch durch den Aufrufer: die Antwort läuft weiter und landet im Verlauf
  raw.on("close", () => { open = false; });
  const keepAlive = setInterval(() => { if (open) raw.write(": ping\n\n"); else clearInterval(keepAlive); }, 15_000);
  keepAlive.unref();

  void (async () => {
    try {
      const r = await i.call("POST", `/session/${id}/prompt_async`, prompt);
      await r.body?.cancel().catch(() => undefined);
      if (r.status === 404) return finish("error", { message: "conversationNotFound" });
      if (!r.ok) return finish("error", { message: `opencode HTTP ${r.status}` });
      send("accepted", { conversationId: id });
    } catch (e) {
      finish("error", { message: (e as Error).message });
    }
  })();
}

export async function copilotRoutes(app: FastifyInstance) {
  const schema = (summary: string) => ({ schema: { summary, tags: [TAG], security: [{ bearer: [] }] } });
  const hub = () => assistantHub();

  app.get("/v1.0/copilot/status", schema("Assistant status"), async (req) => {
    const { caller, hc } = await hubCaller(req);
    const h = hub();
    const claudeOn = !!h.claude && !impersonating(caller) && (await h.claude.status(hc.id)).loggedIn;
    const providers = (await h.keys.view(hc.id)).filter((p) => p.connected).length + (claudeOn ? 1 : 0);
    const settings = await h.keys.settings(hc.id);
    let mcp: string | undefined;
    if (h.running(hc.id)) {
      try {
        const i = await h.ensure(hc);
        const s = await oc<Record<string, { status?: string }>>(await i.call("GET", "/mcp"));
        mcp = s?.[MCP_NAME]?.status;
      } catch { mcp = "unknown"; }
    }
    return { available: true, running: h.running(hc.id), connectedProviders: providers, defaultModel: settings.defaultModel ?? null, mcp: mcp ?? null };
  });

  // Anleitung "Mit Claude verbinden": öffentliche MCP-Adresse und Client für claude.ai (unabhängig von opencode)
  app.get("/v1.0/copilot/connector", schema("MCP connector for own clients (Claude Code, claude.ai)"), async (req) => {
    const caller = await authenticate(req);
    if (caller.app) throw new GraphError(403, "ErrorAccessDenied", "auth.delegatedOnly");
    return { mcpUrl: `${config.publicUrl.replace(/\/+$/, "")}/mcp`, claudeClientId: config.mcpClaudeClientId, scopes: config.mcpScopes };
  });

  app.get("/v1.0/copilot/providers", schema("Providers and own credentials (masked)"), async (req) => {
    const { caller, hc } = await hubCaller(req);
    const h = hub();
    const value: ProviderView[] = await h.keys.view(hc.id);
    const claude = value.find((p) => p.id === CLAUDE_ID);
    if (claude) {
      claude.available = !!h.claude;
      if (h.claude && !impersonating(caller)) {
        const st = await h.claude.status(hc.id);
        claude.connected = st.loggedIn;
        claude.account = claudeView(st);
      }
    }
    return { value };
  });

  // ---------------------------------------------------------------- Claude (eigenes Abo)
  app.get(`/v1.0/copilot/providers/${CLAUDE_ID}/status`, schema("Own Claude sign-in (via Claude Code)"), async (req) => {
    const { hc, account } = await claudeCaller(req);
    return claudeView(await account.status(hc.id));
  });

  app.post(`/v1.0/copilot/providers/${CLAUDE_ID}/login`, schema("Start signing in to Claude (Anthropic's own sign-in page)"), async (req) => {
    const { caller, hc, account } = await claudeCaller(req);
    await touchUserActivity(caller);
    return account.startLogin(hc.id);
  });

  app.post(`/v1.0/copilot/providers/${CLAUDE_ID}/login/complete`, schema("Finish signing in with the code from Anthropic's page"), async (req) => {
    const { hc, account } = await claudeCaller(req);
    const st = await account.completeLogin(hc.id, body(req).code);
    await hub().invalidate(hc.id);
    return claudeView(st);
  });

  app.delete(`/v1.0/copilot/providers/${CLAUDE_ID}/login`, schema("Discard a started Claude sign-in"), async (req, reply) => {
    const { hc, account } = await claudeCaller(req);
    await account.cancelLogin(hc.id);
    return reply.code(204).send();
  });

  app.delete(`/v1.0/copilot/providers/${CLAUDE_ID}`, schema("Sign out of Claude (claude auth logout)"), async (req, reply) => {
    const { hc, account } = await claudeCaller(req);
    await account.logout(hc.id);
    await hub().keys.clearModels(hc.id, CLAUDE_ID);
    await hub().invalidate(hc.id);
    return reply.code(204).send();
  });

  app.put<{ Params: { id: string } }>("/v1.0/copilot/providers/:id", schema("Test and store a provider credential"), async (req) => {
    const { hc } = await hubCaller(req);
    const v = await hub().keys.save(hc.id, req.params.id, body(req));
    await hub().invalidate(hc.id);
    return v;
  });

  app.delete<{ Params: { id: string } }>("/v1.0/copilot/providers/:id", schema("Remove a provider credential"), async (req, reply) => {
    const { hc } = await hubCaller(req);
    if (!(await hub().keys.remove(hc.id, req.params.id))) throw NotFound("copilot.providerNotConnected");
    await hub().invalidate(hc.id);
    return reply.code(204).send();
  });

  app.get("/v1.0/copilot/settings", schema("Assistant settings"), async (req) => {
    const { hc } = await hubCaller(req);
    const s = await hub().keys.settings(hc.id);
    return { defaultModel: s.defaultModel ?? null, smallModel: s.smallModel ?? null };
  });

  app.patch("/v1.0/copilot/settings", schema("Change assistant settings"), async (req) => {
    const { hc } = await hubCaller(req);
    const b = body(req);
    const s = await hub().keys.settings(hc.id);
    for (const k of ["defaultModel", "smallModel"] as const) {
      if (b[k] === undefined) continue;
      if (b[k] === null || b[k] === "") { s[k] = undefined; continue; }
      if (typeof b[k] !== "string" || !MODEL.test(b[k] as string)) throw BadRequest("request.missingOrInvalid", { name: k });
      s[k] = b[k] as string;
    }
    await hub().keys.saveSettings(hc.id, s);
    await hub().invalidate(hc.id);
    return { defaultModel: s.defaultModel ?? null, smallModel: s.smallModel ?? null };
  });

  app.get("/v1.0/copilot/models", schema("Models of the connected providers"), async (req) => {
    const { hc } = await hubCaller(req);
    const i = await hub().ensure(hc);
    const r = await oc<{ providers?: { id: string; name?: string; models?: Record<string, { id?: string; name?: string; limit?: { context?: number } }> }[]; default?: Record<string, string> }>(await i.call("GET", "/config/providers"));
    const value = (r?.providers ?? []).flatMap((p) =>
      Object.entries(p.models ?? {}).map(([mid, m]) => ({ id: `${p.id}/${m.id ?? mid}`, providerId: p.id, providerName: p.name ?? p.id, name: m.name ?? mid, contextLimit: m.limit?.context ?? null })),
    );
    value.sort((a, b) => a.providerName.localeCompare(b.providerName) || a.name.localeCompare(b.name));
    const s = await hub().keys.settings(hc.id);
    const first = Object.entries(r?.default ?? {})[0];
    return { value, defaultModel: s.defaultModel ?? (first ? `${first[0]}/${first[1]}` : null) };
  });

  app.get("/v1.0/copilot/conversations", schema("Own conversations (history)"), async (req) => {
    const { hc } = await hubCaller(req);
    const i = await hub().ensure(hc);
    const list = (await oc<OcSession[]>(await i.call("GET", "/session"))) ?? [];
    const value = list.filter((s) => !s.parentID).map(conversation);
    value.sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)));
    return { value };
  });

  app.post("/v1.0/copilot/conversations", schema("New conversation"), async (req, reply) => {
    const { hc } = await hubCaller(req);
    const b = body(req);
    const i = await hub().ensure(hc);
    const title = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 200) : undefined;
    const s = await oc<OcSession>(await i.call("POST", "/session", title ? { title } : {}));
    return reply.code(201).send(conversation(s));
  });

  app.get<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id", schema("One conversation"), async (req) => {
    const { hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const i = await hub().ensure(hc);
    return conversation(await oc<OcSession>(await i.call("GET", `/session/${id}`)));
  });

  app.patch<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id", schema("Rename a conversation"), async (req) => {
    const { hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const b = body(req);
    if (typeof b.title !== "string" || !b.title.trim()) throw BadRequest("request.missingOrInvalid", { name: "title" });
    const i = await hub().ensure(hc);
    return conversation(await oc<OcSession>(await i.call("PATCH", `/session/${id}`, { title: b.title.trim().slice(0, 200) })));
  });

  app.delete<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id", schema("Delete a conversation"), async (req, reply) => {
    const { hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const i = await hub().ensure(hc);
    await oc(await i.call("DELETE", `/session/${id}`));
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id/messages", schema("Messages of a conversation"), async (req) => {
    const { hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const i = await hub().ensure(hc);
    const list = (await oc<OcMessage[]>(await i.call("GET", `/session/${id}/message`))) ?? [];
    return { value: list.map(message) };
  });

  app.post<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id/chat", schema("Send a message and wait for the answer"), async (req) => {
    const { caller, hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const prompt = promptBody(body(req));
    await guardImpersonation(caller, hc.id);
    const i = await hub().ensure(hc);
    const release = hub().beginTurn(hc.id);
    i.busy++;
    try {
      const m = await oc<OcMessage>(await i.call("POST", `/session/${id}/message`, prompt, STREAM_MAX_MS));
      return message(m);
    } finally {
      release();
      i.busy = Math.max(0, i.busy - 1);
      i.lastUsed = Date.now();
    }
  });

  app.post<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id/chatOverStream", schema("Send a message, answer as server-sent events"), async (req, reply) => {
    const { caller, hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const prompt = promptBody(body(req));
    await guardImpersonation(caller, hc.id);
    const i = await hub().ensure(hc);
    await oc(await i.call("GET", `/session/${id}`));
    await touchUserActivity(caller);
    const release = hub().beginTurn(hc.id);
    const ctx = { token: () => grantAccessToken({ userId: hc.id, sid: hc.sid }), language: hc.language };
    streamTurn(req, reply, i, id, prompt, release, (tool, input) => approvalDetails(ctx, tool, input), hc.language);
    return reply;
  });

  app.post<{ Params: { id: string } }>("/v1.0/copilot/conversations/:id/cancel", schema("Stop the running answer"), async (req, reply) => {
    const { hc } = await hubCaller(req);
    const id = sessionId(req.params.id);
    const i = await hub().ensure(hc);
    hub().rejectApprovals(hc.id, id, "abgebrochen");
    await oc(await i.call("POST", `/session/${id}/abort`));
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string; pid: string } }>("/v1.0/copilot/conversations/:id/permissions/:pid", schema("Answer a permission request (e.g. before sending mail)"), async (req, reply) => {
    const { hc } = await hubCaller(req);
    sessionId(req.params.id);
    if (!PER.test(req.params.pid)) throw NotFound("copilot.permissionNotFound");
    const b = body(req);
    if (b.reply !== "once" && b.reply !== "always" && b.reply !== "reject") throw BadRequest("request.missingOrInvalid", { name: "reply" });
    // "Immer erlauben" gibt es beim Senden nicht: jede Mail und jede Einladung wird einzeln bestätigt. Sonst verschickte
    // nach einem "immer" eine in einer Mail versteckte Anweisung Mails ohne Rückfrage. Gilt für beide Wege (Freigabe der
    // Graph für Claude Code und opencodes eigene Freigabe).
    const answer = b.reply === "always" ? "once" : b.reply;
    if (hub().answerApproval(hc.id, req.params.pid, answer)) return reply.code(204).send();
    const i = await hub().ensure(hc);
    const g = gefragt.get(i)?.get(req.params.pid);
    gefragt.get(i)?.delete(req.params.pid);
    if (g && answer === "once") grantTicket(hc.id, "", g.tool, g.args);
    await oc(await i.call("POST", `/permission/${req.params.pid}/reply`, { reply: answer }), "copilot.permissionNotFound");
    return reply.code(204).send();
  });
}
