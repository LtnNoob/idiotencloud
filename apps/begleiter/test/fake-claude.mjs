#!/usr/bin/env node
// Attrappe für `claude -p … --output-format stream-json` (Tests; spricht nie mit Anthropic).
// Verhalten nach Stichwort in der Nachricht (stdin):
//   WERKZEUG  fragt über das Freigabe-Werkzeug (echtes MCP über HTTP aus --mcp-config) und meldet das Ergebnis
//   LANGSAM   schreibt ein Stück Text und wartet bis zum Abbruch (SIGINT)
//   FEHLER    endet mit Code 1 und Meldung auf stderr
//   sonst     antwortet "Hallo Welt" in zwei Stücken
// FAKE_CLAUDE_LOG=<datei>: Befehlszeile (ohne Umgebung) als JSON-Zeile anhängen.
import { appendFileSync, readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const wert = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + "\n");
if (argv.includes("--version")) { console.log("9.9.9 (Claude Code Attrappe)"); process.exit(0); }
if (argv.includes("--dangerously-skip-permissions") || wert("--permission-mode") === "bypassPermissions") { console.error("verboten"); process.exit(9); }
if (!argv.includes("-p") || wert("--output-format") !== "stream-json" || !argv.includes("--verbose")) { console.error("falsche Schalter"); process.exit(8); }

const sessionId = wert("--session-id") ?? wert("--resume");
const out = (o) => process.stdout.write(JSON.stringify({ session_id: sessionId, ...o }) + "\n");
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const prompt = Buffer.concat(chunks).toString("utf8");

out({ type: "system", subtype: "init", cwd: process.cwd(), tools: ["Bash", "Read"], mcp_servers: [{ name: "idiotencloud_fern", status: "connected" }], model: "claude-attrappe", permissionMode: wert("--permission-mode") ?? "default", claude_code_version: "9.9.9" });

async function mcp(cfg, method, params, id = 1) {
  const srv = Object.values(cfg.mcpServers)[0];
  const r = await fetch(srv.url, { method: "POST", headers: { ...srv.headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const t = await r.text();
  if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const d = t.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
    return JSON.parse(d[d.length - 1]);
  }
  return JSON.parse(t);
}

const mid = "msg_" + Math.random().toString(36).slice(2);
if (prompt.includes("FEHLER")) {
  console.error("Attrappe: kaputt");
  process.exit(1);
} else if (prompt.includes("WERKZEUG")) {
  const cfg = JSON.parse(readFileSync(wert("--mcp-config"), "utf8"));
  const tool = wert("--permission-prompt-tool");
  if (!tool?.startsWith("mcp__")) process.exit(7);
  await mcp(cfg, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
  const list = await mcp(cfg, "tools/list", {}, 2);
  const name = tool.split("__")[2];
  if (!list.result.tools.some((t) => t.name === name)) process.exit(6);
  out({ type: "assistant", message: { id: mid, role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls -la", description: "Dateien zeigen" } }] }, parent_tool_use_id: null });
  const r = await mcp(cfg, "tools/call", { name, arguments: { tool_name: "Bash", input: { command: "ls -la" }, tool_use_id: "toolu_1" } }, 3);
  const d = JSON.parse(r.result.content[0].text);
  const erlaubt = d.behavior === "allow";
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: erlaubt ? "datei-a\ndatei-b" : d.message, is_error: !erlaubt } ] }, parent_tool_use_id: null });
  out({ type: "assistant", message: { id: mid + "b", role: "assistant", content: [{ type: "text", text: erlaubt ? "Zwei Dateien." : "Nicht erlaubt." }] }, parent_tool_use_id: null });
  out({ type: "result", subtype: "success", is_error: false, result: erlaubt ? "Zwei Dateien." : "Nicht erlaubt.", duration_ms: 12, num_turns: 2, permission_denials: erlaubt ? [] : [{ tool_name: "Bash" }] });
} else if (prompt.includes("LANGSAM")) {
  out({ type: "stream_event", event: { type: "message_start", message: { id: mid } }, parent_tool_use_id: null });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ich arbeite " } }, parent_tool_use_id: null });
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => undefined, 1000);
} else {
  out({ type: "stream_event", event: { type: "message_start", message: { id: mid } }, parent_tool_use_id: null });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hallo " } }, parent_tool_use_id: null });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Welt" } }, parent_tool_use_id: null });
  out({ type: "assistant", message: { id: mid, role: "assistant", content: [{ type: "text", text: "Hallo Welt" }] }, parent_tool_use_id: null });
  out({ type: "result", subtype: "success", is_error: false, result: "Hallo Welt", duration_ms: 5, num_turns: 1, permission_denials: [] });
}
