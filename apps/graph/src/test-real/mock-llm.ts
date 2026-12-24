// Attrappe eines Modell-Anbieters (OpenAI-kompatibel: GET /v1/models, POST /v1/chat/completions mit Streaming), damit der
// Weg Oberfläche -> Graph -> opencode (ECHT) -> Anbieter -> MCP -> Graph ohne fremden Schlüssel geprüft werden kann.
// Das "Modell" folgt einem festen Ablauf: Fragen nach Mails beantwortet es mit einem Aufruf von graph_list_messages und
// fasst danach das Werkzeug-Ergebnis zusammen (Betreff und Absender); "sende …" ruft graph_send_mail an die eigene
// Adresse; sonst Echo. Kein Schlüssel nötig (Authorization wird ignoriert, nie protokolliert).
// Start eigenständig: node dist/test-real/mock-llm.js [port]  (gibt "mock-llm lauscht auf <port>" aus)
import { createServer, type Server } from "node:http";

type Msg = { role: string; content?: unknown; tool_calls?: unknown[] };
const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? "").join("") : "";

export interface MockLlm {
  server: Server;
  port: number;
  calls: { tools: string[]; last: string }[];
  close(): Promise<void>;
}

function summarize(toolText: string): string {
  let j: { value?: { subject?: string; from?: { emailAddress?: { name?: string; address?: string } }; receivedDateTime?: string }[] } | undefined;
  try { j = JSON.parse(toolText); } catch { /* kein JSON */ }
  const v = j?.value ?? [];
  if (!v.length) return toolText.startsWith("Graph ") ? `Das hat nicht geklappt: ${toolText}` : "Im Posteingang liegen keine Mails.";
  const lines = v.map((m) => `- **${m.subject ?? "(ohne Betreff)"}** von ${m.from?.emailAddress?.name || m.from?.emailAddress?.address || "?"}`);
  return `Deine letzten ${v.length} Mails:\n\n${lines.join("\n")}`;
}

export function startMockLlm(port = 0, host = "127.0.0.1", self = "graph-test@wolke.example"): Promise<MockLlm> {
  const calls: MockLlm["calls"] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && /\/models$/.test(url.pathname)) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model", owned_by: "igraph" }] }));
    }
    if (req.method !== "POST" || !/\/chat\/completions$/.test(url.pathname)) { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Msg[]; tools?: { function: { name: string } }[]; stream?: boolean; model: string };
    const tools = (body.tools ?? []).map((t) => t.function.name);
    const msgs = body.messages;
    const last = msgs[msgs.length - 1];
    const lastUser = [...msgs].reverse().find((m) => m.role === "user");
    const userText = textOf(lastUser?.content);
    calls.push({ tools, last: last.role });

    let reply: { text?: string; tool?: { name: string; args: unknown } };
    if (last.role === "tool") {
      const name = [...msgs].reverse().find((m) => m.role === "assistant" && m.tool_calls)?.tool_calls as { function: { name: string } }[] | undefined;
      const toolText = textOf(last.content);
      reply = { text: name?.[0]?.function.name === "graph_send_mail" ? `Erledigt: ${toolText.slice(0, 200)}` : summarize(toolText) };
    } else if (!tools.length) {
      reply = { text: userText.slice(0, 40) || "Unterhaltung" }; // Titel o. Ä.
    } else if (/sende/i.test(userText) && tools.includes("graph_send_mail")) {
      reply = { tool: { name: "graph_send_mail", args: { to: [self], subject: "Gruß vom Assistenten", body: "Diese Mail hat der IdiotenCloud-Assistent geschickt." } } };
    } else if (/mail/i.test(userText) && tools.includes("graph_list_messages")) {
      reply = { tool: { name: "graph_list_messages", args: { top: 5 } } };
    } else {
      reply = { text: `Echo: ${userText}` };
    }

    const id = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (delta: unknown, finish: string | null, extra: Record<string, unknown> = {}) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
    const usage = { usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } };
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      const message = reply.tool
        ? { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }
        : { role: "assistant", content: reply.text };
      return res.end(JSON.stringify({ id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, message, finish_reason: reply.tool ? "tool_calls" : "stop" }], ...usage }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(chunk({ role: "assistant", content: "" }, null));
    if (reply.tool) {
      res.write(chunk({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: reply.tool.name, arguments: "" } }] }, null));
      res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(reply.tool.args) } }] }, null));
      res.write(chunk({}, "tool_calls", usage));
    } else {
      for (const piece of (reply.text ?? "").match(/[\s\S]{1,16}/g) ?? []) {
        res.write(chunk({ content: piece }, null));
        await new Promise((r) => setTimeout(r, 15));
      }
      res.write(chunk({}, "stop", usage));
    }
    res.end("data: [DONE]\n\n");
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const p = (server.address() as { port: number }).port;
      resolve({ server, port: p, calls, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

// eigenständig gestartet (Oberflächen-Durchgang auf dem Entwicklungsserver)
if (process.argv[1] && /mock-llm\.js$/.test(process.argv[1])) {
  const port = Number(process.argv[2] ?? 0);
  const m = await startMockLlm(port, "127.0.0.1", process.env.MOCK_LLM_SELF ?? "graph-test@wolke.example");
  console.log(`mock-llm lauscht auf ${m.port}`);
}
