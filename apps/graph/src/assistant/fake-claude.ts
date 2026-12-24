// Attrappe des Claude-Code-Programms für die Tests von "Claude (eigenes Abo)" (nur was claude-account.ts und
// claude-provider.ts benutzen, Formate wie Claude Code 2.1.322 – geprüft mit `claude --help`/stream-json ohne Anmeldung):
// - `auth status --json`  {"loggedIn":…,"authMethod":…} (Code 1, wenn nicht angemeldet)
// - `auth login --claudeai`  druckt Anmeldeadressen (erst mit localhost-Rückruf, dann die zum Einfügen des Codes) und
//   wartet auf "Paste code here if prompted >"; gültig ist nur der Code zur ausgegebenen state. Legt dann – wie Claude
//   Code – eine Anmeldedatei im eigenen HOME ab, mit einem Schein-Token, das NIE bei der Graph auftauchen darf.
// - `auth logout`
// - `-p --input-format stream-json --output-format stream-json …`  liest eine Benutzer-Nachricht, ruft Werkzeuge über die
//   MCP-Konfiguration auf (echtes MCP über HTTP zurück in die Graph) unter denselben Regeln wie Claude Code: erlaubt,
//   verboten, sonst über --permission-prompt-tool fragen (ohne: abgelehnt); Verlauf je Sitzung im HOME (--session-id/--resume).
// Für die Prüfung legt die Attrappe ab, was sie bekommen hat (Befehlszeile, Umgebungsnamen, MCP-Konfiguration) – NUR in Tests.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

// nicht exportieren: die Datei führt beim Laden sofort aus (Tests prüfen auf den Text "ATTRAPPE-darf-nie")
const FAKE_OAUTH_TOKEN ="sk-ant-oat01-ATTRAPPE-darf-nie-bei-der-graph-auftauchen-0123456789";

const env = process.env;
const home = env.HOME ?? ".";
const cdir = join(home, ".claude");
const loginFile = join(cdir, "fake-login.json");
const credFile = join(cdir, ".credentials.json");
const argv = process.argv.slice(2);
const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);

function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d: string) => {
      buf += d;
      const i = buf.search(/[\r\n]/);
      if (i >= 0) resolve(buf.slice(0, i));
    });
    process.stdin.on("end", () => resolve(buf));
  });
}

async function auth(sub: string) {
  mkdirSync(cdir, { recursive: true });
  if (sub === "status") {
    const l = existsSync(loginFile) ? JSON.parse(readFileSync(loginFile, "utf8")) : undefined;
    out({ loggedIn: !!l, authMethod: l ? "claude.ai" : "none", apiProvider: "firstParty", ...(l ? { email: l.email, subscriptionType: l.subscriptionType } : {}), configDirectory: cdir, loginExpiresAt: null });
    process.exit(l ? 0 : 1);
  }
  if (sub === "logout") {
    rmSync(loginFile, { force: true });
    rmSync(credFile, { force: true });
    process.stdout.write("Successfully logged out from your Anthropic account.\n");
    process.exit(0);
  }
  if (sub === "login") {
    const state = randomBytes(16).toString("base64url");
    const q = (redirect: string) => `https://claude.ai/oauth/authorize?code=true&client_id=00000000-attrappe&response_type=code&redirect_uri=${encodeURIComponent(redirect)}&scope=user%3Ainference&code_challenge=${randomBytes(16).toString("base64url")}&code_challenge_method=S256&state=${state}`;
    process.stdout.write(`\x1b[2mOpening browser to sign in…\x1b[22m\r\n\x1b]8;;${q("http://localhost:54545/callback")}\x07${q("http://localhost:54545/callback")}\x1b]8;;\x07\r\n`);
    await new Promise((r) => setTimeout(r, 150));
    process.stdout.write(`\x1b[1mBrowser didn't open? Use the url below to sign in:\x1b[22m\r\n\r\n${q("https://platform.claude.com/oauth/code/callback")}\r\n\r\nPaste code here if prompted > `);
    const code = (await readStdinLine()).trim();
    if (code !== `attrappe-${state}#${state}`) {
      process.stdout.write("\r\nOAuth error: Invalid code\r\n");
      process.exit(1);
    }
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: FAKE_OAUTH_TOKEN, refreshToken: `${FAKE_OAUTH_TOKEN}-refresh`, expiresAt: Date.now() + 3600_000 } }), { mode: 0o600 });
    writeFileSync(loginFile, JSON.stringify({ email: "graph-test@example.org", subscriptionType: "max" }));
    process.stdout.write("\r\nLogin successful.\r\n");
    process.exit(0);
  }
  process.exit(2);
}

// ---------------------------------------------------------------- -p
const VALUE = new Set(["--model", "--tools", "--mcp-config", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--permission-mode", "--permission-prompt-tool", "--session-id", "--resume", "-r", "--system-prompt", "--setting-sources", "--input-format", "--output-format"]);
function parse(a: string[]) {
  const f: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < a.length; i++) {
    if (VALUE.has(a[i])) { f[a[i]] = a[i + 1] ?? ""; i++; } else flags.add(a[i]);
  }
  return { f, flags };
}

interface McpServer { url: string; headers: Record<string, string> }
let rid = 0;
async function mcp(m: McpServer, method: string, params: unknown): Promise<any> {
  const r = await fetch(m.url, {
    method: "POST",
    headers: { ...m.headers, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
  });
  const t = await r.text();
  if (!r.ok) return { httpError: r.status };
  if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    return JSON.parse(data[data.length - 1]);
  }
  return JSON.parse(t);
}
async function callTool(m: McpServer, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const init = await mcp(m, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
  if (init.httpError) return { ok: false, text: `MCP HTTP ${init.httpError}` };
  const r = await mcp(m, "tools/call", { name, arguments: args });
  if (r.httpError) return { ok: false, text: `MCP HTTP ${r.httpError}` };
  if (r.error) return { ok: false, text: String(r.error.message) };
  return { ok: !r.result?.isError, text: (r.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n") };
}

async function run() {
  const { f, flags } = parse(argv);
  const line = await readStdinLine();
  let text = "";
  try { text = JSON.parse(line).message.content.map((c: { text?: string }) => c.text ?? "").join("\n"); } catch { text = line; }
  let mcpCfg: any;
  let mcpMode: number | undefined;
  if (f["--mcp-config"]) {
    mcpMode = statSync(f["--mcp-config"]).mode & 0o777;
    mcpCfg = JSON.parse(readFileSync(f["--mcp-config"], "utf8"));
  }
  appendFileSync(join(home, "fake-claude-runs.jsonl"), `${JSON.stringify({ argv, envNames: Object.keys(env).sort(), home, cwd: process.cwd(), mcp: mcpCfg, mcpMode, text })}\n`);

  const resume = f["--resume"] ?? f["-r"];
  const sid = resume ?? f["--session-id"] ?? randomUUID();
  const split = (s?: string) => new Set((s ?? "").split(/[,\s]+/).filter(Boolean));
  const allowed = split(f["--allowedTools"] ?? f["--allowed-tools"]);
  const disallowed = split(f["--disallowedTools"] ?? f["--disallowed-tools"]);
  const permTool = f["--permission-prompt-tool"];
  out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sid, tools: [...allowed].filter((t) => !disallowed.has(t)), mcp_servers: mcpCfg ? Object.keys(mcpCfg.mcpServers).map((name) => ({ name, status: "connected" })) : [], model: f["--model"], permissionMode: f["--permission-mode"] ?? "default", apiKeySource: "none" });

  const result = (isError: boolean, r: string, extra: Record<string, unknown> = {}) =>
    out({ type: "result", subtype: "success", is_error: isError, result: r, session_id: sid, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, num_turns: 1, ...extra });

  if (!existsSync(loginFile)) {
    out({ type: "assistant", message: { id: randomUUID(), model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Not logged in · Please run /login" }] }, session_id: sid, error: "authentication_failed", is_api_error_message: true });
    result(true, "Not logged in · Please run /login", { terminal_reason: "api_error" });
    process.exit(1);
  }
  const sesFile = join(cdir, "projects", "fake", `${sid}.json`);
  if (resume && !existsSync(sesFile)) {
    result(true, `No conversation found with session ID: ${sid}`);
    process.exit(1);
  }
  const ses = existsSync(sesFile) ? JSON.parse(readFileSync(sesFile, "utf8")) : { turns: 0 };
  ses.turns++;
  if (!flags.has("--no-session-persistence")) {
    mkdirSync(join(cdir, "projects", "fake"), { recursive: true });
    writeFileSync(sesFile, JSON.stringify(ses));
  }

  const server: McpServer | undefined = mcpCfg?.mcpServers?.graph;
  const mid = `msg_${randomBytes(6).toString("hex")}`;
  let idx = 0;
  out({ type: "stream_event", event: { type: "message_start", message: { id: mid } }, session_id: sid });
  const say = async (t: string) => {
    const i = idx++;
    out({ type: "stream_event", event: { type: "content_block_start", index: i, content_block: { type: "text", text: "" } }, session_id: sid });
    for (const piece of t.match(/.{1,10}/gs) ?? []) {
      out({ type: "stream_event", event: { type: "content_block_delta", index: i, delta: { type: "text_delta", text: piece } }, session_id: sid });
      await new Promise((r) => setTimeout(r, 2));
    }
    out({ type: "stream_event", event: { type: "content_block_stop", index: i }, session_id: sid });
  };
  const useTool = async (name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> => {
    const full = `mcp__graph__${name}`;
    const i = idx++;
    out({ type: "stream_event", event: { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_${i}`, name: full, input: {} } }, session_id: sid });
    out({ type: "stream_event", event: { type: "content_block_stop", index: i }, session_id: sid });
    if (!server || disallowed.has(full)) return { ok: false, text: "denied: tool not available" };
    let input = args;
    if (!allowed.has(full)) {
      if (!permTool) return { ok: false, text: "denied: needs permission" };
      const r = await callTool(server, permTool.replace(/^mcp__graph__/, ""), { tool_name: full, input: args, tool_use_id: `toolu_${i}` });
      let j: { behavior?: string; updatedInput?: Record<string, unknown> } = {};
      try { j = JSON.parse(r.text); } catch { /* kein JSON */ }
      if (j.behavior !== "allow") return { ok: false, text: "denied by user" };
      input = j.updatedInput ?? args;
    }
    const r = await callTool(server, name, input);
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${i}`, content: r.text.slice(0, 200), is_error: !r.ok }] }, session_id: sid });
    return r;
  };

  const last = text.split("\n").filter(Boolean).at(-1) ?? "";
  const withHistory = /Bisheriger Verlauf|Earlier messages/.test(text);
  if (/entwurf/i.test(last) && /sende/i.test(last)) {
    // Entwurf anlegen (vorab erlaubt) und senden (nur mit Freigabe; die Frage trägt nur die Kennung des Entwurfs)
    const c = await useTool("create_draft", { to: ["opfer@example.org"], cc: ["kopie@example.org"], subject: "Entwurf-Betreff", body: "Entwurf-Text für die Freigabe" });
    const draftId = /"id": "([^"]+)"/.exec(c.text)?.[1] ?? "";
    const r = await useTool("send_draft", { id: /unbekannt/i.test(last) ? "gibt-es-nicht" : draftId });
    await say(r.ok ? "Entwurf gesendet." : "Nicht gesendet.");
  } else if (/sende/i.test(last)) {
    const r = await useTool("send_mail", { to: ["graph-test@wolke.example"], subject: "Claude-Test", body: "Hallo" });
    await say(r.ok ? "Gesendet." : "Nicht gesendet.");
  } else if (/entwurf/i.test(last)) {
    const r = await useTool("create_draft", { to: ["graph-test@wolke.example"], subject: "Entwurf", body: "Hallo" });
    await say(r.ok ? "Entwurf angelegt." : "Entwurf nicht erlaubt.");
  } else if (/mail/i.test(last)) {
    const r = await useTool("list_messages", { top: 3 });
    if (!r.ok) await say(`Fehler: ${r.text}`);
    else await say(`Deine letzten Mails: ${[...r.text.matchAll(/"subject": "([^"]*)"/g)].map((m) => m[1]).join(" | ")}`);
  } else if (/runde/i.test(last)) {
    await say(`Runde ${ses.turns}${withHistory ? " mit Verlauf" : ""}`);
  } else {
    await say(`Echo: ${last}`);
  }
  out({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 20 } }, session_id: sid });
  out({ type: "stream_event", event: { type: "message_stop" }, session_id: sid });
  out({ type: "assistant", message: { id: mid, role: "assistant", content: [{ type: "text", text: "(siehe Stream)" }] }, session_id: sid });
  result(false, "ok");
  process.exit(0);
}

if (argv[0] === "auth") await auth(argv[1] ?? "");
else await run();
