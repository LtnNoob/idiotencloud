// Freigabe-Werkzeug für `claude --permission-prompt-tool`: ein kleiner MCP-Server (Streamable HTTP, nur JSON-Antworten)
// auf 127.0.0.1, den claude über --mcp-config erreicht. Je Lauf eigener Pfad und eigenes Geheimnis (Kopf
// Authorization), andere lokale Benutzer kommen nicht an fremde Läufe.
// Vertrag (geprüft am Programmtext von Claude Code 2.1.39): Eingabe { tool_name, input, tool_use_id? };
// Antwort als Text-Inhalt mit JSON { behavior: "allow", updatedInput } oder { behavior: "deny", message }.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

export const SERVER_NAME = "idiotencloud_fern";
export const WERKZEUG = "freigabe";
export const WERKZEUG_VOLL = `mcp__${SERVER_NAME}__${WERKZEUG}`;

const TOOL = {
  name: WERKZEUG,
  description: "Interne Freigabe-Abfrage des IdiotenCloud-Begleiters (wird von Claude Code selbst benutzt, nicht direkt aufrufen).",
  inputSchema: {
    type: "object",
    properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } },
    required: ["tool_name", "input"],
  },
};

const gleich = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class FreigabeServer {
  constructor() {
    this.laeufe = new Map();
    this.server = createServer((req, res) => this.anfrage(req, res).catch(() => { try { res.writeHead(500).end(); } catch { /* */ } }));
    this.server.keepAliveTimeout = 0;
    this.server.requestTimeout = 0; // eine Freigabe-Frage darf lange offen sein
    this.server.headersTimeout = 30_000;
  }

  async start() {
    await new Promise((ok, fail) => { this.server.once("error", fail); this.server.listen(0, "127.0.0.1", ok); });
    this.port = this.server.address().port;
  }

  close() { return new Promise((ok) => this.server.close(() => ok())); }

  /** Lauf anmelden; frage(werkzeug, eingabe, toolUseId) -> Promise<{allow:boolean, message?, updatedInput?}>. Liefert MCP-Konfiguration. */
  anmelden(runId, frage) {
    const geheimnis = randomBytes(24).toString("base64url");
    this.laeufe.set(runId, { geheimnis, frage });
    return {
      mcpServers: {
        [SERVER_NAME]: { type: "http", url: `http://127.0.0.1:${this.port}/mcp/${runId}`, headers: { Authorization: `Bearer ${geheimnis}` } },
      },
    };
  }

  abmelden(runId) { this.laeufe.delete(runId); }

  async anfrage(req, res) {
    const m = /^\/mcp\/([0-9a-f-]{36})$/.exec(req.url ?? "");
    const lauf = m ? this.laeufe.get(m[1]) : undefined;
    const auth = String(req.headers.authorization ?? "");
    if (!lauf || !auth.startsWith("Bearer ") || !gleich(auth.slice(7), lauf.geheimnis)) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "GET" || req.method === "DELETE") { res.writeHead(405, { allow: "POST" }).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const teile = [];
    let n = 0;
    for await (const c of req) { n += c.length; if (n > 4 * 1024 * 1024) { res.writeHead(413).end(); return; } teile.push(c); }
    let msg;
    try { msg = JSON.parse(Buffer.concat(teile).toString("utf8")); } catch { return this.json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    // Freigabe-Fragen können Minuten offen sein: als SSE antworten (Kopf sofort, Pings), damit keine Frist des
    // HTTP-Clients in claude greift (z. B. headersTimeout/bodyTimeout von 300 s)
    if (!Array.isArray(msg) && msg?.method === "tools/call" && String(req.headers.accept ?? "").includes("text/event-stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
      try {
        const a = await this.methode(lauf, msg);
        res.end(`event: message\ndata: ${JSON.stringify(a)}\n\n`);
      } finally { clearInterval(ping); }
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    const antworten = [];
    for (const x of batch) {
      const a = await this.methode(lauf, x);
      if (a) antworten.push(a);
    }
    if (!antworten.length) { res.writeHead(202).end(); return; }
    this.json(res, 200, Array.isArray(msg) ? antworten : antworten[0]);
  }

  json(res, status, body) {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
    res.end(s);
  }

  async methode(lauf, x) {
    if (!x || typeof x !== "object" || x.jsonrpc !== "2.0") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    const ok = (result) => ({ jsonrpc: "2.0", id: x.id, result });
    if (x.id === undefined || x.id === null) return undefined; // Benachrichtigung (notifications/initialized …)
    switch (x.method) {
      case "initialize":
        return ok({ protocolVersion: typeof x.params?.protocolVersion === "string" ? x.params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: "1" } });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: [TOOL] });
      case "tools/call": {
        if (x.params?.name !== WERKZEUG) return { jsonrpc: "2.0", id: x.id, error: { code: -32602, message: "unknown tool" } };
        const a = x.params.arguments ?? {};
        const input = a.input && typeof a.input === "object" ? a.input : {};
        let d;
        try { d = await lauf.frage(String(a.tool_name ?? ""), input, typeof a.tool_use_id === "string" ? a.tool_use_id : undefined); } catch { d = { allow: false, message: "Freigabe nicht möglich." }; }
        // updatedInput: z. B. AskUserQuestion mit den gewählten Antworten ({ questions, answers }), sonst die Eingabe unverändert
        const neu = d.updatedInput && typeof d.updatedInput === "object" ? d.updatedInput : input;
        const antwort = d.allow ? { behavior: "allow", updatedInput: neu } : { behavior: "deny", message: d.message || "In der IdiotenCloud abgelehnt." };
        return ok({ content: [{ type: "text", text: JSON.stringify(antwort) }] });
      }
      default:
        return { jsonrpc: "2.0", id: x.id, error: { code: -32601, message: "method not found" } };
    }
  }
}
