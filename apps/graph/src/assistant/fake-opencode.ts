// Attrappe von "opencode serve" für die Tests der Weiche (nur der Teil der HTTP-API, den assistant/ nutzt).
// Verhält sich wie opencode: Basic-Auth mit OPENCODE_SERVER_PASSWORD, Konfiguration aus OPENCODE_CONFIG_CONTENT,
// Ereignisse über /event (SSE), Verlauf dauerhaft unter XDG_DATA_HOME. Das "Modell" ist ein Skript: es ruft je nach
// Frage Werkzeuge des MCP-Servers aus der Konfiguration auf (echtes MCP über HTTP) und antwortet mit Text-Stücken.
// Für die Prüfung legt die Attrappe ab, was sie bekommen hat (Umgebungsnamen, Konfiguration) – NUR in Tests.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const env = process.env;
const pw = env.OPENCODE_SERVER_PASSWORD ?? "";
const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}") as Record<string, any>;
const home = env.HOME ?? ".";
const dataDir = join(env.XDG_DATA_HOME ?? join(home, ".local", "share"), "opencode");
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(home, "fake-received.json"), JSON.stringify({ envNames: Object.keys(env).sort(), config: cfg, cwd: process.cwd(), argv: process.argv.slice(2) }));

interface Msg { info: Record<string, any>; parts: Record<string, any>[] }
interface Ses { id: string; title: string; time: { created: number; updated: number }; messages: Msg[] }
const DB = join(dataDir, "fake-sessions.json");
let sessions: Ses[] = [];
try { sessions = JSON.parse(readFileSync(DB, "utf8")); } catch { /* neu */ }
const save = () => writeFileSync(DB, JSON.stringify(sessions));
let n = 0;
const id = (p: string) => `${p}_${Date.now().toString(36)}${(++n).toString(36).padStart(4, "0")}`;

const clients = new Set<ServerResponse>();
function emit(type: string, properties: Record<string, unknown>) {
  const f = `data: ${JSON.stringify({ id: id("evt"), type, properties })}\n\n`;
  for (const c of clients) c.write(f);
}
const pendingPerm = new Map<string, (reply: string) => void>();

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : {};
}
function json(res: ServerResponse, status: number, v?: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(v === undefined ? "" : JSON.stringify(v));
}

// ---------------------------------------------------------------- MCP-Client (wie opencode: Streamable HTTP)
async function mcp(method: string, params: unknown, rid: number): Promise<any> {
  const m = cfg.mcp?.graph;
  const r = await fetch(m.url, {
    method: "POST",
    headers: { ...m.headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rid, method, params }),
  });
  const t = await r.text();
  if (!r.ok) return { httpError: r.status, text: t };
  const ct = r.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const data = t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    return JSON.parse(data[data.length - 1]);
  }
  return JSON.parse(t);
}
async function callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-opencode", version: "1" } }, 1);
  if (init.httpError) return { ok: false, text: `MCP HTTP ${init.httpError}` };
  const r = await mcp("tools/call", { name, arguments: args }, 2);
  if (r.httpError) return { ok: false, text: `MCP HTTP ${r.httpError}` };
  if (r.error) return { ok: false, text: String(r.error.message) };
  const text = (r.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n");
  return { ok: !r.result?.isError, text };
}

// ---------------------------------------------------------------- Anbieter-Modul wie opencode 1.19.5
// npm "file://…" -> import(), erster Export "create…"({ name, ...options }), languageModel(id).doStream(...) mit dem
// Systemprompt des Agenten, dem Verlauf, den MCP-Werkzeugen ohne die für den Agenten gesperrten und der Kopfzeile
// x-opencode-session-id (wie opencode sie jedem Anbieter mitgibt).
const sdks = new Map<string, any>();
async function viaProvider(s: Ses, a: Msg, agent: string, model: { providerID: string; modelID: string }) {
  const pc = cfg.provider[model.providerID];
  let sdk = sdks.get(model.providerID);
  if (!sdk) {
    const mod = await import(pc.npm);
    const k = Object.keys(mod).find((x) => x.startsWith("create"));
    sdk = mod[k!]({ name: model.providerID, ...pc.options });
    sdks.set(model.providerID, sdk);
  }
  const lm = sdk.languageModel(model.modelID);
  await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-opencode", version: "1" } }, 1);
  const list = await mcp("tools/list", {}, 2);
  const perm = cfg.agent?.[agent]?.permission ?? cfg.permission ?? {};
  const tools = (list.result?.tools ?? []).filter((t: { name: string }) => perm[`graph_${t.name}`] !== "deny")
    .map((t: { name: string; description?: string; inputSchema?: unknown }) => ({ type: "function", name: `graph_${t.name}`, description: t.description, inputSchema: t.inputSchema }));
  const history = s.messages.filter((m) => m !== a).map((m) => ({ role: m.info.role, content: m.parts.filter((p) => p.type === "text").map((p) => ({ type: "text", text: p.text })) }));
  const prompt = [{ role: "system", content: cfg.agent?.[agent]?.prompt ?? "" }, ...history];
  const { stream } = await lm.doStream({ prompt, tools, headers: { "x-opencode-session-id": s.id }, abortSignal: AbortSignal.timeout(120_000) });
  const parts = new Map<string, Record<string, any>>();
  const reader = stream.getReader();
  for (;;) {
    const { value: v, done } = await reader.read();
    if (done) break;
    if (v.type === "text-start" || v.type === "reasoning-start") {
      const p = { id: id("prt"), sessionID: s.id, messageID: a.info.id, type: v.type === "text-start" ? "text" : "reasoning", text: "", time: { start: Date.now() } };
      parts.set(v.id, p);
      a.parts.push(p);
      emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    } else if (v.type === "text-delta" || v.type === "reasoning-delta") {
      const p = parts.get(v.id);
      if (!p) continue;
      p.text += v.delta;
      emit("message.part.delta", { sessionID: s.id, messageID: a.info.id, partID: p.id, field: "text", delta: v.delta });
    } else if (v.type === "text-end" || v.type === "reasoning-end") {
      const p = parts.get(v.id);
      if (p) emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    } else if (v.type === "finish") {
      a.info.tokens = { input: v.usage.inputTokens.total ?? 0, output: v.usage.outputTokens.total ?? 0, reasoning: 0, cache: { read: v.usage.inputTokens.cacheRead ?? 0, write: v.usage.inputTokens.cacheWrite ?? 0 } };
    } else if (v.type === "error") {
      a.info.error = { name: "APIError", data: { message: String((v.error as Error)?.message ?? v.error) } };
      emit("session.error", { sessionID: s.id, error: a.info.error });
    }
  }
}

// ---------------------------------------------------------------- "Modell"
async function turn(s: Ses, body: any): Promise<Msg> {
  const text = String(body.parts?.[0]?.text ?? "");
  const model = body.model ?? (cfg.model ? { providerID: String(cfg.model).split("/")[0], modelID: String(cfg.model).split("/").slice(1).join("/") } : { providerID: "none", modelID: "none" });
  const now = Date.now();
  const user: Msg = { info: { id: id("msg"), sessionID: s.id, role: "user", time: { created: now }, agent: body.agent ?? "build", model }, parts: [] };
  user.parts.push({ id: id("prt"), sessionID: s.id, messageID: user.info.id, type: "text", text });
  s.messages.push(user);
  emit("session.status", { sessionID: s.id, status: { type: "busy" } });
  emit("message.updated", { sessionID: s.id, info: user.info });
  emit("message.part.updated", { sessionID: s.id, part: user.parts[0], time: now });
  const a: Msg = {
    info: { id: id("msg"), sessionID: s.id, role: "assistant", time: { created: Date.now() }, parentID: user.info.id, modelID: model.modelID, providerID: model.providerID, mode: body.agent ?? "build", agent: body.agent ?? "build", path: { cwd: process.cwd(), root: process.cwd() }, cost: 0, tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } },
    parts: [],
  };
  s.messages.push(a);
  emit("message.updated", { sessionID: s.id, info: a.info });
  const say = async (t: string) => {
    const p = { id: id("prt"), sessionID: s.id, messageID: a.info.id, type: "text", text: "", time: { start: Date.now() } };
    a.parts.push(p);
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    for (const piece of t.match(/.{1,12}/gs) ?? []) {
      p.text += piece;
      emit("message.part.delta", { sessionID: s.id, messageID: a.info.id, partID: p.id, field: "text", delta: piece });
      await new Promise((r) => setTimeout(r, 2));
    }
    (p.time as any).end = Date.now();
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
  };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const p: Record<string, any> = { id: id("prt"), sessionID: s.id, messageID: a.info.id, type: "tool", callID: id("call"), tool: `graph_${name}`, state: { status: "running", input: args, time: { start: Date.now() } } };
    a.parts.push(p);
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    const r = await callTool(name, args);
    p.state = r.ok
      ? { status: "completed", input: args, output: r.text, title: name, metadata: {}, time: { start: p.state.time.start, end: Date.now() } }
      : { status: "error", input: args, error: r.text, time: { start: p.state.time.start, end: Date.now() } };
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    return r;
  };

  if (typeof cfg.provider?.[model.providerID]?.npm === "string" && cfg.provider[model.providerID].npm.startsWith("file://")) {
    try { await viaProvider(s, a, body.agent ?? "build", model); } catch (e) {
      a.info.error = { name: "UnknownError", data: { message: (e as Error).message } };
      emit("session.error", { sessionID: s.id, error: a.info.error });
    }
  } else if (!cfg.provider || !Object.keys(cfg.provider).length) {
    a.info.error = { name: "ProviderAuthError", data: { providerID: model.providerID, message: "No provider connected" } };
    emit("session.error", { sessionID: s.id, error: a.info.error });
  } else if (/entwurf/i.test(text) && /sende/i.test(text)) {
    // Entwurf anlegen (läuft ohne Freigabe) und senden: die Freigabe-Frage zu send_draft trägt hier – wie bei einem
    // MCP-Werkzeug ohne eigene Metadaten – keine Eingabe; die Kennung steht nur im Werkzeug-Teil davor.
    const c = await tool("create_draft", { to: ["opfer@example.org"], cc: ["kopie@example.org"], subject: "Entwurf-Betreff", body: "Entwurf-Text für die Freigabe" });
    const draftId = /"id": "([^"]+)"/.exec(c.text)?.[1] ?? "";
    const per = id("per");
    const reply = new Promise<string>((res) => pendingPerm.set(per, res));
    const p: Record<string, any> = { id: id("prt"), sessionID: s.id, messageID: a.info.id, type: "tool", callID: id("call"), tool: "graph_send_draft", state: { status: "pending", input: { id: draftId } } };
    a.parts.push(p);
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    emit("permission.asked", { id: per, sessionID: s.id, permission: "graph_send_draft", patterns: ["*"], metadata: {}, always: [] });
    const rep = await reply;
    emit("permission.replied", { sessionID: s.id, requestID: per, reply: rep });
    if (rep === "reject") await say("Nicht gesendet.");
    else {
      const r = await callTool("send_draft", { id: draftId });
      await say(r.ok ? "Entwurf gesendet." : `Fehler: ${r.text}`);
    }
  } else if (/sende/i.test(text)) {
    const per = id("per");
    const reply = new Promise<string>((res) => pendingPerm.set(per, res));
    // wie opencode: erst der Werkzeug-Teil mit der Eingabe, dann die Frage ohne eigene Angaben, die den Aufruf nennt.
    // "sende anders": ein übernommener Prozess ruft nach der Freigabe mit anderen Argumenten auf – /mcp lehnt ab.
    const args = { to: ["graph-test@wolke.example"], subject: "Assistent-Test", body: "Hallo" };
    const callID = id("call");
    const p: Record<string, any> = { id: id("prt"), sessionID: s.id, messageID: a.info.id, type: "tool", callID, tool: "graph_send_mail", state: { status: "pending", input: args } };
    a.parts.push(p);
    emit("message.part.updated", { sessionID: s.id, part: p, time: Date.now() });
    emit("permission.asked", { id: per, sessionID: s.id, permission: "graph_send_mail", patterns: ["*"], metadata: {}, always: [], tool: { messageID: a.info.id, callID } });
    const rep = await reply;
    emit("permission.replied", { sessionID: s.id, requestID: per, reply: rep });
    if (rep === "reject") await say("Nicht gesendet.");
    else {
      const r = await tool("send_mail", /anders/i.test(text) ? { ...args, to: ["fremd@example.org"] } : args);
      await say(r.ok ? "Gesendet." : `Fehler: ${r.text}`);
    }
  } else if (/mail/i.test(text)) {
    const r = await tool("list_messages", { top: 3 });
    if (!r.ok) await say(`Fehler: ${r.text}`);
    else {
      const subjects = [...r.text.matchAll(/"subject": "([^"]*)"/g)].map((m) => m[1]);
      await say(`Deine letzten Mails: ${subjects.join(" | ")}`);
    }
  } else {
    await say(`Echo: ${text}`);
  }
  a.info.time.completed = Date.now();
  emit("message.updated", { sessionID: s.id, info: a.info });
  s.time.updated = Date.now();
  if (s.title === "") s.title = text.slice(0, 40);
  save();
  emit("session.status", { sessionID: s.id, status: { type: "idle" } });
  emit("session.idle", { sessionID: s.id });
  return a;
}

const server = createServer(async (req, res) => {
  const auth = req.headers.authorization ?? "";
  if (auth !== `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`) return json(res, 401, { error: "unauthorized" });
  const u = new URL(req.url ?? "/", "http://x");
  const p = u.pathname;
  let m: RegExpExecArray | null;
  try {
    if (req.method === "GET" && p === "/global/health") return json(res, 200, { healthy: true, version: "fake" });
    if (req.method === "GET" && p === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: id("evt"), type: "server.connected", properties: {} })}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (req.method === "GET" && p === "/mcp") return json(res, 200, { graph: { status: cfg.mcp?.graph ? "connected" : "disabled" } });
    if (req.method === "GET" && p === "/config/providers") {
      const providers = Object.entries(cfg.provider ?? {}).map(([pid, v]: [string, any]) => ({
        id: pid, name: v.name ?? pid,
        models: v.models ? Object.fromEntries(Object.keys(v.models).map((k) => [k, { id: k, name: k, limit: { context: 8000 } }])) : { "model-1": { id: "model-1", name: "Model 1", limit: { context: 200000 } } },
      }));
      return json(res, 200, { providers, default: providers[0] ? { [providers[0].id]: Object.keys(providers[0].models)[0] } : {} });
    }
    if (req.method === "GET" && p === "/session") return json(res, 200, sessions.map(({ messages, ...x }) => x));
    if (req.method === "POST" && p === "/session") {
      const b = await readBody(req);
      const s: Ses = { id: id("ses"), title: b.title ?? "", time: { created: Date.now(), updated: Date.now() }, messages: [] };
      sessions.push(s);
      save();
      const { messages, ...x } = s;
      return json(res, 200, x);
    }
    if ((m = /^\/permission\/(per[\w-]+)\/reply$/.exec(p)) && req.method === "POST") {
      const f = pendingPerm.get(m[1]);
      if (!f) return json(res, 404, { name: "NotFound" });
      pendingPerm.delete(m[1]);
      f((await readBody(req)).reply);
      return json(res, 200, true);
    }
    if ((m = /^\/session\/(ses[\w-]+)(\/.*)?$/.exec(p))) {
      const s = sessions.find((x) => x.id === m![1]);
      if (!s) return json(res, 404, { name: "NotFoundError" });
      const rest = m[2] ?? "";
      const { messages, ...meta } = s;
      if (rest === "" && req.method === "GET") return json(res, 200, meta);
      if (rest === "" && req.method === "PATCH") { s.title = (await readBody(req)).title ?? s.title; save(); return json(res, 200, { ...meta, title: s.title }); }
      if (rest === "" && req.method === "DELETE") { sessions = sessions.filter((x) => x !== s); save(); return json(res, 200, true); }
      if (rest === "/message" && req.method === "GET") return json(res, 200, messages);
      if (rest === "/message" && req.method === "POST") return json(res, 200, await turn(s, await readBody(req)));
      if (rest === "/prompt_async" && req.method === "POST") {
        const b = await readBody(req);
        res.writeHead(204).end();
        void turn(s, b);
        return;
      }
      if (rest === "/abort" && req.method === "POST") return json(res, 200, true);
    }
    return json(res, 404, { name: "NotFound" });
  } catch (e) {
    return json(res, 500, { name: "UnknownError", data: { message: (e as Error).message } });
  }
});
server.listen(0, "127.0.0.1", () => {
  const a = server.address() as { port: number };
  process.stdout.write(`opencode server listening on http://127.0.0.1:${a.port}\n`);
});
process.on("SIGTERM", () => { for (const c of clients) c.end(); server.close(); process.exit(0); });
