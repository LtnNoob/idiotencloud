// "Claude (eigenes Abo)" mit Attrappen: opencode-Attrappe lädt das echte Anbieter-Modul (file://, wie opencode 1.19.5),
// das die Claude-Code-Attrappe startet; MCP echt über HTTP zurück in die Graph.
// Geprüft: Anmeldung über Anthropics Seite mit Code an Claude Code (Code und Token nie in Antworten, Log oder Ablage),
// Abmelden; Vertretung, Anwendungen und andere Benutzer kommen nicht an die Anmeldung; claude-Prozess mit neu aufgebauter
// Umgebung und eigenem HOME, eingebaute Werkzeuge aus, nur Graph-Werkzeuge, MCP-Zugang nur in einer 0600-Datei;
// Verlauf läuft mit --resume weiter; Plan-Modus ohne Schreibwerkzeuge; Senden nur nach Freigabe in der Oberfläche.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const grants = await import("../mcp/grants.js");
const { AssistantHub, setAssistantHub } = await import("../assistant/hub.js");
const { AssistantKeys } = await import("../assistant/keys.js");
const { ClaudeAccount, pickLoginUrl } = await import("../assistant/claude-account.js");

kit.installAuth();
kit.installMail();
grants.setGrantLog(kit.log);
const app = await buildApp();
await app.listen({ port: 0, host: "127.0.0.1" });
const port = (app.server.address() as { port: number }).port;
const FAKE_OC = fileURLToPath(new URL("../assistant/fake-opencode.js", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("../assistant/fake-claude.js", import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), "igraph-claude-abo-"));
/** Schein-Token der Attrappe (liegt nur in deren HOME) */
const TOKEN_MARK = "ATTRAPPE-darf-nie";
const CLAUDE_ENV = new Set(["PATH", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "LANG", "TERM", "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]);

let realm: ReturnType<typeof kit.fakeRealm>;
let sessions: ReturnType<typeof kit.installSessions>;
let hub: InstanceType<typeof AssistantHub>;
/** alle Antworttexte der Graph (Prüfung: Code/Token nie darin) */
const bodies: string[] = [];

function newHub() {
  const keys = new AssistantKeys({ vaultKey: kit.VAULT_KEY, log: kit.log });
  const claude = new ClaudeAccount({ command: process.execPath, preArgs: [FAKE_CLAUDE], dataDir, pty: "none", log: kit.log, completeTimeoutMs: 10_000 });
  hub = new AssistantHub({ command: process.execPath, preArgs: [FAKE_OC], dataDir, mcpUrl: `http://127.0.0.1:${port}/mcp`, keys, claude, log: kit.log, sweepMs: 3_600_000, startTimeoutMs: 15_000 });
  setAssistantHub(hub);
}

beforeEach(async () => {
  await hub?.close();
  rmSync(dataDir, { recursive: true, force: true });
  setKvStore(new MemoryKv());
  realm = kit.fakeRealm();
  sessions = kit.installSessions(realm);
  kit.mailboxes.clear();
  kit.logs.length = 0;
  bodies.length = 0;
  newHub();
});
after(async () => {
  await hub?.close();
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function signedIn(user = kit.A) {
  const d = realm.login(user);
  await sessions.register(kit.callerOf(d.access), d.refresh);
  return d;
}
const req = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string, payload?: unknown) => {
  const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
  bodies.push(r.body);
  return r;
};
const base = (userId: string) => join(dataDir, `u-${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`);
const claudeHome = (userId: string) => join(base(userId), "claude");
const runs = (userId: string) => readFileSync(join(claudeHome(userId), "fake-claude-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const ocConfig = (userId: string) => JSON.parse(readFileSync(join(base(userId), "home", "fake-received.json"), "utf8")).config;
const argOf = (argv: string[], k: string) => (argv.indexOf(k) >= 0 ? argv[argv.indexOf(k) + 1] : undefined);
const CLAUDE = "/v1.0/copilot/providers/claude-subscription";

/** Anmeldung wie die Person: Adresse holen, bei "Anthropic" anmelden (Attrappe: Code zur state), Code einfügen */
async function claudeLogin(token: string) {
  const r = await req("POST", `${CLAUDE}/login`, token);
  assert.equal(r.statusCode, 200, r.body);
  const url = new URL(r.json().url);
  const state = url.searchParams.get("state")!;
  const code = `attrappe-${state}#${state}`;
  const c = await req("POST", `${CLAUDE}/login/complete`, token, { code });
  return { url, code, complete: c };
}

async function stream(token: string, conv: string, body: unknown, onEvent?: (e: { event: string; data: any }) => Promise<void>) {
  const r = await fetch(`http://127.0.0.1:${port}/v1.0/copilot/conversations/${conv}/chatOverStream`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  const dec = new TextDecoder();
  let buf = "";
  const events: { event: string; data: any }[] = [];
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const f = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(f)?.[1];
      const data = /^data: (.+)$/m.exec(f)?.[1];
      if (ev && data) { const e = { event: ev, data: JSON.parse(data) }; events.push(e); bodies.push(data); if (onEvent) await onEvent(e); }
    }
  }
  return events;
}
const textOf = (ev: { event: string; data: any }[]) => ev.filter((e) => e.event === "delta" && e.data.kind === "text").map((e) => e.data.delta).join("");

test("Anmeldeadresse: nur Anthropic-Hosts, die Variante zum Einfügen des Codes vor der mit localhost-Rückruf", () => {
  const u = (host: string, redirect: string) => `https://${host}/oauth/authorize?code=true&client_id=x&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=c&state=s1`;
  const out = `\x1b[2mOpen\x1b[22m ${u("claude.ai", "http://localhost:1/callback")}\r\n\x1b]8;;${u("claude.ai", "https://platform.claude.com/oauth/code/callback")}\x07x\x1b]8;;\x07\r\n`;
  assert.equal(new URL(pickLoginUrl(out)!.url).searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
  assert.equal(pickLoginUrl(u("evil.example", "https://platform.claude.com/oauth/code/callback")), undefined, "fremder Host");
  assert.equal(pickLoginUrl(u("claude.ai.evil.example", "https://x")), undefined, "Host-Suffix-Trick");
  // umgebrochene Adresse (schmales Terminal)
  const long = u("claude.com", "https://platform.claude.com/oauth/code/callback");
  assert.equal(pickLoginUrl(`${long.slice(0, 40)}\n${long.slice(40)}`)!.url, new URL(long).toString());
});

test("Anmeldung: Anthropics Seite, Code einmal an Claude Code, Token nie bei der Graph; falscher Code; Abmelden", async () => {
  const d = await signedIn();
  let r = await req("GET", `${CLAUDE}/status`, d.access);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().loggedIn, false);
  // falscher Code
  r = await req("POST", `${CLAUDE}/login`, d.access);
  assert.equal(r.statusCode, 200, r.body);
  const url = new URL(r.json().url);
  assert.equal(url.hostname, "claude.ai");
  assert.equal(url.searchParams.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback", "Variante zum Einfügen, nicht localhost");
  assert.ok(r.json().expiresDateTime);
  r = await req("POST", `${CLAUDE}/login/complete`, d.access, { code: "falsch-0123456789#zzz" });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().error.message, /nicht zustande gekommen/);
  r = await req("POST", `${CLAUDE}/login/complete`, d.access, { code: "falsch-0123456789#zzz" });
  assert.equal(r.statusCode, 409, "Anmeldung ist verbraucht");
  r = await req("POST", `${CLAUDE}/login/complete`, d.access, { code: "a b" });
  assert.ok(r.statusCode === 400 || r.statusCode === 409);
  // richtiger Code
  const { code, complete } = await claudeLogin(d.access);
  assert.equal(complete.statusCode, 200, complete.body);
  assert.deepEqual(complete.json(), { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "graph-test@example.org" });
  r = await req("GET", "/v1.0/copilot/providers", d.access);
  const p = r.json().value.find((x: { id: string }) => x.id === "claude-subscription");
  assert.equal(p.connected, true);
  assert.equal(p.available, true);
  assert.equal(p.name, "Claude (eigenes Abo)");
  assert.equal(p.subscription.via, "Claude Code");
  assert.equal(p.account.loggedIn, true);
  // Claude Code hat seine Anmeldung selbst im HOME der Person abgelegt – die Graph hat sie nirgends
  assert.ok(existsSync(join(claudeHome(kit.A), ".claude", ".credentials.json")));
  const all = JSON.stringify(bodies) + JSON.stringify(kit.logs) + JSON.stringify(await kv().list("assistent-schluessel")) + JSON.stringify(await kv().list("assistent-einstellung"));
  assert.ok(!all.includes(TOKEN_MARK), "Token nie in Antworten, Log oder Ablage");
  assert.ok(!all.includes(code) && !all.includes("falsch-0123456789"), "Code nie in Antworten oder Log");
  for (const m of ["claude-abo anmeldung gestartet", "claude-abo anmeldung fehlgeschlagen", "claude-abo anmeldung abgeschlossen"]) assert.ok(kit.logs.some((l) => l.msg === m), m);
  // abmelden über Claude Code
  r = await req("DELETE", CLAUDE, d.access);
  assert.equal(r.statusCode, 204, r.body);
  assert.equal((await req("GET", `${CLAUDE}/status`, d.access)).json().loggedIn, false);
  assert.ok(!existsSync(join(claudeHome(kit.A), ".claude", ".credentials.json")));
  assert.ok(kit.logs.some((l) => l.msg === "claude-abo abgemeldet"));
  // angefangene Anmeldung verwerfen
  await req("POST", `${CLAUDE}/login`, d.access);
  assert.equal((await req("DELETE", `${CLAUDE}/login`, d.access)).statusCode, 204);
  assert.equal((await req("POST", `${CLAUDE}/login/complete`, d.access, { code: "attrappe-x#y0000000" })).statusCode, 409);
});

test("Vertretung, Anwendungen und andere Benutzer kommen nicht an die Claude-Anmeldung", async () => {
  const a = await signedIn(kit.A);
  const b = await signedIn(kit.B);
  assert.equal((await claudeLogin(a.access)).complete.statusCode, 200);
  // Vertretung (Admin "als Benutzer anmelden"): gleiche Sitzung, Claim impersonator
  const imp = kit.jwt({ ...kit.claims(a.access), impersonator: { id: "admin-1", username: "adm-nordmanna" } });
  for (const [m, u] of [["GET", `${CLAUDE}/status`], ["POST", `${CLAUDE}/login`], ["POST", `${CLAUDE}/login/complete`], ["DELETE", CLAUDE], ["DELETE", `${CLAUDE}/login`]] as const) {
    const r = await req(m, u, imp, m === "POST" ? {} : undefined);
    assert.equal(r.statusCode, 403, `${m} ${u}: ${r.body}`);
    assert.match(r.json().error.message, /Vertretung/);
  }
  let r = await req("POST", "/v1.0/copilot/conversations/ses_x1/chatOverStream", imp, { message: { text: "Hallo" } });
  assert.equal(r.statusCode, 403, "Vertretung arbeitet nicht mit dem Claude-Abo der Person");
  r = await req("POST", "/v1.0/copilot/conversations/ses_x1/chat", imp, { message: { text: "Hallo" } });
  assert.equal(r.statusCode, 403);
  r = await req("GET", "/v1.0/copilot/providers", imp);
  const p = r.json().value.find((x: { id: string }) => x.id === "claude-subscription");
  assert.equal(p.connected, false);
  assert.equal(p.account, undefined, "Vertretung sieht das Konto nicht");
  // Anwendung
  r = await req("GET", `${CLAUDE}/status`, "app:Mail.Read");
  assert.equal(r.statusCode, 403);
  // anderer Benutzer: eigene, leere Anmeldung; kann die von A weder sehen, abschließen noch beenden
  r = await req("GET", `${CLAUDE}/status`, b.access);
  assert.equal(r.json().loggedIn, false);
  assert.equal((await req("POST", `${CLAUDE}/login/complete`, b.access, { code: "attrappe-x#y0000000" })).statusCode, 409);
  assert.equal((await req("DELETE", CLAUDE, b.access)).statusCode, 204);
  assert.equal((await req("GET", `${CLAUDE}/status`, a.access)).json().loggedIn, true, "Abmelden von B trifft A nicht");
  assert.notEqual(claudeHome(kit.A), claudeHome(kit.B));
});

test("Ohne Anmeldung kein Anbieter; mit Anmeldung als file://-Modul mit MCP-Zugang, ohne Token; Abmelden nimmt ihn heraus", async () => {
  const d = await signedIn();
  await req("POST", "/v1.0/copilot/conversations", d.access, {});
  assert.equal(ocConfig(kit.A).provider["claude-abo"], undefined);
  await claudeLogin(d.access);
  const r = await req("GET", "/v1.0/copilot/models", d.access);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().value.map((m: { id: string }) => m.id).sort(), ["claude-abo/haiku", "claude-abo/opus", "claude-abo/sonnet"]);
  const cfg = ocConfig(kit.A);
  const pc = cfg.provider["claude-abo"];
  assert.match(pc.npm, /^file:\/\/.*\/claude-provider\.js$/);
  assert.deepEqual(cfg.enabled_providers, ["claude-abo"]);
  assert.equal(cfg.small_model, "claude-abo/haiku", "Titel über das kleinste Modell");
  assert.equal(pc.options.home, claudeHome(kit.A));
  assert.match(pc.options.grant, /^icmcp_/);
  assert.ok(pc.options.outwardTools.includes("send_mail") && !pc.options.outwardTools.includes("list_messages"));
  assert.ok(!JSON.stringify(cfg).includes(TOKEN_MARK), "kein Claude-Token in der opencode-Konfiguration");
  await req("PATCH", "/v1.0/copilot/settings", d.access, { defaultModel: "claude-abo/opus" });
  await req("DELETE", CLAUDE, d.access);
  assert.equal((await req("GET", "/v1.0/copilot/settings", d.access)).json().defaultModel, null, "Modell zurückgesetzt");
  await req("GET", "/v1.0/copilot/conversations", d.access);
  assert.equal(ocConfig(kit.A).provider["claude-abo"], undefined);
});

test("Unterhaltung über Claude Code: neu aufgebaute Umgebung, eigenes HOME, nur Graph-Werkzeuge, Verlauf mit --resume", async () => {
  process.env.GRAPH_VAULT_KEY_TEST_LEAK = "darf-nicht-durch";
  const d = await signedIn();
  await claudeLogin(d.access);
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(1, "Angebot Fenster"));
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(2, "Termin Zahnarzt"));
  let ev = await stream(d.access, conv, { message: { text: "Was sind meine letzten Mails?" }, model: "claude-abo/sonnet" });
  assert.equal(ev.at(-1)!.event, "done", JSON.stringify(ev.filter((e) => e.event !== "delta")));
  const text = textOf(ev);
  assert.match(text, /Angebot Fenster/);
  assert.match(text, /Termin Zahnarzt/);
  assert.ok(ev.some((e) => e.event === "delta" && e.data.kind === "reasoning" && /list_messages/.test(e.data.delta)), "Werkzeug sichtbar");
  assert.ok(kit.logs.some((l) => l.msg === "mcp-werkzeug ausgeführt" && l.extra?.via === "zugang" && l.extra?.werkzeug === "list_messages"));

  const run = runs(kit.A).at(-1)!;
  for (const n of run.envNames) assert.ok(CLAUDE_ENV.has(n), `Umgebung: ${n}`);
  assert.equal(run.home, claudeHome(kit.A), "eigenes HOME");
  assert.equal(run.cwd, join(base(kit.A), "work"));
  const a: string[] = run.argv;
  assert.ok(a.includes("-p") && a.includes("--strict-mcp-config") && a.includes("--disable-slash-commands"));
  assert.equal(argOf(a, "--tools"), "", "eingebaute Werkzeuge aus");
  assert.equal(argOf(a, "--setting-sources"), "");
  assert.equal(argOf(a, "--model"), "sonnet");
  assert.equal(argOf(a, "--input-format"), "stream-json");
  assert.equal(argOf(a, "--output-format"), "stream-json");
  const allowed = argOf(a, "--allowedTools")!.split(",");
  assert.ok(allowed.length > 5 && allowed.every((t) => t.startsWith("mcp__graph__")), allowed.join(","));
  assert.ok(allowed.includes("mcp__graph__list_messages") && allowed.includes("mcp__graph__create_draft"));
  assert.ok(!allowed.includes("mcp__graph__send_mail") && !allowed.includes("mcp__graph__create_event"), "Senden nie vorab erlaubt");
  assert.equal(argOf(a, "--permission-prompt-tool"), "mcp__graph__request_approval");
  assert.equal(argOf(a, "--permission-mode"), "default");
  assert.ok(argOf(a, "--session-id"));
  assert.ok(!a.some((x) => x.includes("icmcp_")), "MCP-Zugang nicht in der Befehlszeile");
  assert.match(argOf(a, "--system-prompt")!, /IdiotenCloud assistant/);
  assert.equal(run.mcpMode, 0o600);
  assert.deepEqual(Object.keys(run.mcp.mcpServers), ["graph"]);
  assert.equal(run.mcp.mcpServers.graph.url, `http://127.0.0.1:${port}/mcp`);
  assert.match(run.mcp.mcpServers.graph.headers.Authorization, /^Bearer icmcp_/);
  assert.equal(run.mcp.mcpServers.graph.headers["X-Igraph-Conversation"], conv);
  assert.ok(!readdirSync(join(claudeHome(kit.A), ".igraph")).some((f) => f.startsWith("mcp-")), "MCP-Datei nach dem Lauf gelöscht");
  assert.ok(!JSON.stringify(kit.logs).includes("icmcp_") && !JSON.stringify(kit.logs).includes(TOKEN_MARK), "keine Geheimnisse im Log");

  // Folgefrage: dieselbe Claude-Sitzung
  ev = await stream(d.access, conv, { message: { text: "Welche Runde ist das?" }, model: "claude-abo/sonnet" });
  assert.equal(textOf(ev), "Runde 2");
  assert.equal(argOf(runs(kit.A).at(-1)!.argv, "--resume"), argOf(a, "--session-id"));
  // neue Unterhaltung: neue Claude-Sitzung
  const conv2 = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  ev = await stream(d.access, conv2, { message: { text: "Welche Runde?" }, model: "claude-abo/sonnet" });
  assert.equal(textOf(ev), "Runde 1");
  // Claude-Sitzung verloren (z. B. Verzeichnis zurückgesetzt): neu mit dem bisherigen Verlauf als Kontext
  rmSync(join(claudeHome(kit.A), ".claude", "projects"), { recursive: true, force: true });
  ev = await stream(d.access, conv, { message: { text: "Und welche Runde jetzt?" }, model: "claude-abo/sonnet" });
  assert.equal(textOf(ev), "Runde 1 mit Verlauf");
  const r = await req("GET", `/v1.0/copilot/conversations/${conv}/messages`, d.access);
  const msgs = r.json().value;
  assert.equal(msgs.length, 6);
  assert.equal(msgs[1].model, "claude-abo/sonnet");
  assert.ok(msgs[1].tokens.input > 0);
  delete process.env.GRAPH_VAULT_KEY_TEST_LEAK;
});

test("Plan-Modus nur lesend; Senden nur nach Freigabe in der Oberfläche, nicht durch andere beantwortbar; nicht angemeldet = klare Meldung", async () => {
  const d = await signedIn(kit.A);
  const b = await signedIn(kit.B);
  await claudeLogin(d.access);
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  // Planen: Schreibwerkzeuge gar nicht vorhanden, keine Freigabe-Frage
  let ev = await stream(d.access, conv, { message: { text: "lege einen entwurf an" }, model: "claude-abo/sonnet", agent: "plan" });
  assert.equal(textOf(ev), "Entwurf nicht erlaubt.");
  const a: string[] = runs(kit.A).at(-1)!.argv;
  const denied = argOf(a, "--disallowedTools")!.split(",");
  for (const t of ["create_draft", "send_mail", "create_task", "reply_to_message"]) assert.ok(denied.includes(`mcp__graph__${t}`), t);
  assert.ok(argOf(a, "--allowedTools")!.split(",").every((t) => !denied.includes(t)));
  assert.equal(argOf(a, "--permission-mode"), "dontAsk");
  assert.equal(argOf(a, "--permission-prompt-tool"), undefined);
  // Ausführen: Senden fragt in der Oberfläche
  ev = await stream(d.access, conv, { message: { text: "sende eine Testmail" }, model: "claude-abo/sonnet" }, async (e) => {
    if (e.event !== "permission") return;
    assert.equal(e.data.tool, "send_mail");
    assert.equal(e.data.input.subject, "Claude-Test");
    assert.equal(box.sent.length, 0, "vor der Freigabe nichts gesendet");
    const x = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, b.access, { reply: "once" });
    assert.equal(x.statusCode, 404, "fremde Freigabe nicht beantwortbar");
    const r = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "once" });
    assert.equal(r.statusCode, 204, r.body);
  });
  assert.equal(box.sent.length, 1, JSON.stringify(ev.filter((e) => e.event !== "delta")));
  assert.equal(textOf(ev), "Gesendet.");
  assert.ok(ev.some((e) => e.event === "permissionReplied" && e.data.reply === "once"));
  ev = await stream(d.access, conv, { message: { text: "sende noch eine" }, model: "claude-abo/sonnet" }, async (e) => {
    if (e.event === "permission") await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "reject" });
  });
  assert.equal(box.sent.length, 1, "abgelehnt: nichts gesendet");
  assert.equal(textOf(ev), "Nicht gesendet.");
  assert.ok(kit.logs.some((l) => l.msg === "claude-abo freigabe angefragt") && kit.logs.some((l) => l.msg === "claude-abo freigabe beantwortet" && l.extra?.erlaubt === false));
  // eigene MCP-Clients sehen das Freigabe-Werkzeug nicht
  const list = await kit.mcpCall(app, d.access, "tools/list");
  assert.ok(!JSON.stringify(list.body).includes("request_approval"));
  // Claude Code abgemeldet, opencode hat den Anbieter noch: verständliche Meldung statt Absturz
  rmSync(join(claudeHome(kit.A), ".claude", "fake-login.json"));
  ev = await stream(d.access, conv, { message: { text: "Hallo" }, model: "claude-abo/sonnet" });
  assert.ok(ev.some((e) => e.event === "error" && /nicht angemeldet|not signed in/.test(e.data.message)), JSON.stringify(ev));
});

// Audit: create_draft läuft ohne Freigabe, die Frage zu send_draft zeigte nur {id} – die Person gab blind frei.
test("Freigabe für send_draft zeigt Empfänger, Betreff und Textanfang; 'immer' gilt als einmal; unbekannter Entwurf ohne Frage abgelehnt", async () => {
  const d = await signedIn(kit.A);
  await claudeLogin(d.access);
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  let gezeigt: any;
  let ev = await stream(d.access, conv, { message: { text: "lege einen entwurf an und sende ihn" }, model: "claude-abo/sonnet" }, async (e) => {
    if (e.event !== "permission") return;
    gezeigt = e.data;
    assert.equal(box.sent.length, 0, "vor der Freigabe nichts gesendet");
    const r = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "always" });
    assert.equal(r.statusCode, 204, r.body);
  });
  assert.ok(gezeigt, JSON.stringify(ev.filter((e) => e.event !== "delta")));
  assert.equal(gezeigt.tool, "send_draft");
  assert.deepEqual(gezeigt.input.to, ["opfer@example.org"]);
  assert.deepEqual(gezeigt.input.cc, ["kopie@example.org"]);
  assert.equal(gezeigt.input.subject, "Entwurf-Betreff");
  assert.match(gezeigt.input.body, /Entwurf-Text für die Freigabe/);
  assert.equal(textOf(ev), "Entwurf gesendet.");
  assert.equal(box.sent.length, 1);
  assert.ok(ev.some((e) => e.event === "permissionReplied" && e.data.reply === "once"), "'immer' wird zu 'einmal'");
  // die nächste Sendung fragt wieder (keine Dauerfreigabe aus dem "immer" von eben)
  let fragen = 0;
  ev = await stream(d.access, conv, { message: { text: "sende eine Testmail" }, model: "claude-abo/sonnet" }, async (e) => {
    if (e.event !== "permission") return;
    fragen++;
    await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "reject" });
  });
  assert.equal(fragen, 1);
  assert.equal(box.sent.length, 1);
  // Entwurf, den es nicht gibt: nichts zu zeigen -> keine Frage, keine Freigabe
  fragen = 0;
  ev = await stream(d.access, conv, { message: { text: "lege einen entwurf an und sende einen unbekannten" }, model: "claude-abo/sonnet" }, async (e) => { if (e.event === "permission") fragen++; });
  assert.equal(fragen, 0);
  assert.equal(textOf(ev), "Nicht gesendet.");
  assert.equal(box.sent.length, 1);
});

// Audit: die Modell-Kennung ging ungeprüft als Wert von --model an claude ("--dangerously-skip-permissions").
test("Anbieter-Modul: nur eingerichtete Modelle; eine Kennung mit führendem '-' startet claude gar nicht", async () => {
  const { createClaudeAbo } = await import("../assistant/claude-provider.js");
  const home = join(dataDir, "direkt");
  mkdirSync(home, { recursive: true }); // die Attrappe vermerkt jeden Start in ihrem HOME – es darf keinen geben
  const p = createClaudeAbo({ claudeBin: process.execPath, preArgs: [FAKE_CLAUDE], home, cwd: tmpdir(), mcpUrl: "http://127.0.0.1:1/mcp", grant: "icmcp_x", allTools: [], outwardTools: [], approvalTool: "request_approval", marker: "MARKE", models: ["sonnet"] });
  for (const model of ["--dangerously-skip-permissions", "-p", "opus", "sonnet --dangerously-skip-permissions"]) {
    const { stream: s } = await p.languageModel(model).doStream({ prompt: [{ role: "user", content: "Hallo" }] });
    const parts: { type: string }[] = [];
    const reader = s.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    assert.ok(parts.some((x) => x.type === "error"), model);
    assert.ok(!parts.some((x) => x.type === "text-delta"), model);
  }
  assert.equal(existsSync(join(home, "fake-claude-runs.jsonl")), false, "claude wurde nicht gestartet");
});
