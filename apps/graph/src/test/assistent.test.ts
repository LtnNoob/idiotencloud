// Die opencode-Weiche mit Attrappen (opencode-Attrappe als eigener Prozess, echter MCP über HTTP zurück in die Graph):
// Schlüssel-Tresor (verschlüsselt, maskiert, geprüft, nie im Log), eigene Endpunkte ohne Zugriff ins eigene Netz,
// ein Prozess je Benutzer mit leerer Umgebung und gesperrten eingebauten Werkzeugen, Unterhaltung mit Streaming
// über MCP-Werkzeuge, Freigabe vor dem Senden, Verlauf über Neustarts, Abschottung zwischen Benutzern,
// Abmelden beendet Prozess und MCP-Zugang, Leerlauf beendet den Prozess, Anwendungen abgelehnt.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const grants = await import("../mcp/grants.js");
const { AssistantHub, setAssistantHub } = await import("../assistant/hub.js");
const { AssistantKeys, KEYS_NS, maskKey } = await import("../assistant/keys.js");
const { BUILTIN_OFF } = await import("../assistant/config.js");

kit.installAuth();
kit.installMail();
grants.setGrantLog(kit.log);
const app = await buildApp();
await app.listen({ port: 0, host: "127.0.0.1" });
const port = (app.server.address() as { port: number }).port;
const FAKE = fileURLToPath(new URL("../assistant/fake-opencode.js", import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), "igraph-assistent-"));
const SECRET = "sk-test-0123456789abcdefWXYZ";

/** Anbieter-Attrappe für die Schlüsselprüfung */
const probes: { url: string; headers: Record<string, string> }[] = [];
const providerFetch = async (url: string, init?: RequestInit) => {
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  probes.push({ url, headers });
  const key = headers.authorization?.replace(/^Bearer /, "") ?? headers["x-api-key"] ?? headers["x-goog-api-key"];
  return new Response("{}", { status: key === SECRET || (url.startsWith("https://models.example") && !key) ? 200 : 401 });
};

let realm: ReturnType<typeof kit.fakeRealm>;
let sessions: ReturnType<typeof kit.installSessions>;
let hub: InstanceType<typeof AssistantHub>;
let keys: InstanceType<typeof AssistantKeys>;

function newHub(o: { idleMs?: number } = {}) {
  keys = new AssistantKeys({
    vaultKey: kit.VAULT_KEY, fetch: providerFetch, log: kit.log, allowedHosts: ["ollama.lan"],
    resolve: async (h) => (h === "models.example" ? ["93.184.216.34"] : h === "intern.example" ? ["10.1.2.3"] : h === "ollama.lan" ? ["192.168.1.9"] : []),
  });
  hub = new AssistantHub({ command: process.execPath, preArgs: [FAKE], dataDir, mcpUrl: `http://127.0.0.1:${port}/mcp`, keys, log: kit.log, idleMs: o.idleMs, sweepMs: 3_600_000, startTimeoutMs: 15_000 });
  setAssistantHub(hub);
  return hub;
}

beforeEach(async () => {
  await hub?.close();
  setKvStore(new MemoryKv());
  realm = kit.fakeRealm();
  sessions = kit.installSessions(realm);
  kit.mailboxes.clear();
  kit.logs.length = 0;
  probes.length = 0;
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
const req = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });

/** SSE-Antwort einer Unterhaltung lesen (echter HTTP-Strom, nicht inject) */
async function stream(token: string, conv: string, body: unknown) {
  const r = await fetch(`http://127.0.0.1:${port}/v1.0/copilot/conversations/${conv}/chatOverStream`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /text\/event-stream/);
  const events: { event: string; data: any }[] = [];
  const text = await r.text();
  for (const f of text.split("\n\n")) {
    const ev = /^event: (.+)$/m.exec(f)?.[1];
    const data = /^data: (.+)$/m.exec(f)?.[1];
    if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
  }
  return events;
}
async function streamWith(token: string, conv: string, body: unknown, onEvent: (e: { event: string; data: any }) => Promise<void>) {
  const r = await fetch(`http://127.0.0.1:${port}/v1.0/copilot/conversations/${conv}/chatOverStream`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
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
      if (ev && data) { const e = { event: ev, data: JSON.parse(data) }; events.push(e); await onEvent(e); }
    }
  }
  return events;
}

test("Schlüssel: geprüft, verschlüsselt, nur maskiert sichtbar, nie im Log; falscher Schlüssel abgelehnt", async () => {
  const d = await signedIn();
  let r = await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: "sk-falsch-000000000000" });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().error.message, /OpenAI hat den Schlüssel abgelehnt/);
  r = await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET, label: "Privat" });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().keyHint, "…WXYZ");
  assert.equal(r.json().checked, "ok");
  assert.equal(probes.at(-1)!.url, "https://api.openai.com/v1/models");
  r = await req("GET", "/v1.0/copilot/providers", d.access);
  assert.ok(!r.body.includes(SECRET), "nie im Klartext in Antworten");
  const v = r.json().value as { id: string; connected: boolean; subscription?: { allowed: boolean; reason: string } }[];
  assert.equal(v.find((p) => p.id === "openai")!.connected, true);
  assert.equal(v.find((p) => p.id === "claude-subscription")!.subscription!.allowed, true, "Claude über Claude Code mit eigenem Abo (geprüft 11.11.2026)");
  assert.equal(v.find((p) => p.id === "claude-subscription")!.subscription!.reason, "ok");
  const raw = JSON.stringify(await kv().list(KEYS_NS));
  assert.ok(raw.length > 50 && !raw.includes(SECRET) && !raw.includes("WXYZ"), "Tresor nur verschlüsselt");
  assert.ok(!JSON.stringify(kit.logs).includes(SECRET), "nie im Log");
  assert.ok(kit.logs.some((l) => l.msg === "anbieter-schlüssel gespeichert"));
  // Abo-Anmeldungen nie über gespeicherte Zugangsdaten: Claude nur über die Anmeldung, ChatGPT noch nicht gebaut
  r = await req("PUT", "/v1.0/copilot/providers/claude-subscription", d.access, { apiKey: SECRET });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /Anmeldung beim Anbieter/);
  r = await req("PUT", "/v1.0/copilot/providers/chatgpt-subscription", d.access, {});
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error.message, /noch nicht verfügbar/);
  r = await req("GET", "/v1.0/copilot/providers/claude-subscription/status", d.access);
  assert.equal(r.statusCode, 503, "ohne ASSISTANT_CLAUDE_BIN aus");
  r = await req("DELETE", "/v1.0/copilot/providers/openai", d.access);
  assert.equal(r.statusCode, 204);
  assert.equal((await keys.view(kit.A)).find((p) => p.id === "openai")!.connected, false);
  assert.equal(maskKey("kurz"), "••••");
});

test("Eigener Endpunkt: öffentlich erlaubt, Loopback/private Netze gesperrt, erlaubter Host durch", async () => {
  const d = await signedIn();
  for (const bad of ["http://127.0.0.1:11434/v1", "http://localhost:8080/v1", "http://169.254.169.254/latest", "http://intern.example/v1", "ftp://models.example/v1", "http://user:pw@models.example/v1"]) {
    const r = await req("PUT", "/v1.0/copilot/providers/compatible", d.access, { baseURL: bad, models: ["m"] });
    assert.equal(r.statusCode, 400, `${bad}: ${r.body}`);
  }
  let r = await req("PUT", "/v1.0/copilot/providers/compatible", d.access, { baseURL: "https://models.example/v1/", models: ["llama-4", "qwen-3"] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().baseURL, "https://models.example/v1");
  assert.deepEqual(r.json().models, ["llama-4", "qwen-3"]);
  assert.equal(probes.at(-1)!.url, "https://models.example/v1/models");
  r = await req("PUT", "/v1.0/copilot/providers/compatible", d.access, { baseURL: "http://ollama.lan:11434/v1", models: ["llama"], apiKey: SECRET });
  assert.equal(r.statusCode, 200, `erlaubter privater Host: ${r.body}`);
});

test("Prozess je Benutzer: leere Umgebung, eingebaute Werkzeuge aus, MCP mit Zugang statt Langzeit-Token", async () => {
  process.env.GRAPH_VAULT_KEY_TEST_LEAK = "darf-nicht-durch";
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const r = await req("POST", "/v1.0/copilot/conversations", d.access, { title: "Erste" });
  assert.equal(r.statusCode, 201, r.body);
  assert.ok(hub.running(kit.A));
  const home = readdirHome(kit.A);
  const got = JSON.parse(readFileSync(join(home, "fake-received.json"), "utf8"));
  assert.ok(!got.envNames.includes("GRAPH_VAULT_KEY_TEST_LEAK") && !got.envNames.includes("OIDC_ISSUER"), "keine Umgebung der Graph");
  assert.ok(got.envNames.includes("OPENCODE_SERVER_PASSWORD") && got.envNames.includes("OPENCODE_CONFIG_CONTENT"));
  assert.deepEqual(got.argv.slice(-6), ["serve", "--port", "0", "--hostname", "127.0.0.1", "--pure"]);
  const cfg = got.config;
  for (const t of BUILTIN_OFF) assert.equal(cfg.tools[t], false, t);
  assert.equal(cfg.permission.bash, "deny");
  assert.equal(cfg.permission.graph_send_mail, "ask");
  assert.equal(cfg.agent.plan.permission.graph_create_draft, "deny", "Planen: nur lesen");
  assert.deepEqual(cfg.enabled_providers, ["openai"]);
  assert.equal(cfg.provider.openai.options.apiKey, SECRET, "Schlüssel nur im Prozess");
  assert.equal(cfg.mcp.graph.url, `http://127.0.0.1:${port}/mcp`);
  assert.match(cfg.mcp.graph.headers.Authorization, /^Bearer icmcp_/);
  assert.ok(!JSON.stringify(cfg).includes(d.access) && !JSON.stringify(cfg).includes(d.refresh), "kein Keycloak-Token in der Konfiguration");
  assert.ok(!JSON.stringify(kit.logs).includes(SECRET) && !JSON.stringify(kit.logs).includes("icmcp_"), "keine Geheimnisse im Log");
  assert.ok(kit.logs.some((l) => l.msg === "assistent gestartet"));
  delete process.env.GRAPH_VAULT_KEY_TEST_LEAK;
});

function readdirHome(userId: string) {
  return join(dataDir, `u-${createHash("sha256").update(userId).digest("hex").slice(0, 32)}`, "home");
}

test("Unterhaltung: Streaming, MCP-Werkzeug liest die eigenen Mails, Verlauf und Modelle", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} }); // Postfach anlegen
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(1, "Angebot Fenster"));
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(2, "Termin Zahnarzt"));
  const ev = await stream(d.access, conv, { message: { text: "Was sind meine letzten Mails?" }, model: "openai/model-1" });
  const types = ev.map((e) => e.event);
  assert.ok(types.includes("accepted") && types.includes("message") && types.includes("delta"), types.join(","));
  assert.equal(types.at(-1), "done");
  const tool = ev.filter((e) => e.event === "part" && e.data.type === "tool");
  assert.equal(tool.at(-1)!.data.tool, "list_messages", "Werkzeugname ohne Präfix");
  assert.equal(tool.at(-1)!.data.status, "completed");
  const text = ev.filter((e) => e.event === "delta").map((e) => e.data.delta).join("");
  assert.match(text, /Angebot Fenster/);
  assert.match(text, /Termin Zahnarzt/);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-werkzeug ausgeführt" && l.extra?.via === "zugang"), "über den MCP-Zugang");

  let r = await req("GET", `/v1.0/copilot/conversations/${conv}/messages`, d.access);
  const msgs = r.json().value;
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, "user");
  assert.equal(msgs[1].model, "openai/model-1");
  assert.match(msgs[1].parts.find((p: { type: string }) => p.type === "text").text, /Angebot Fenster/);
  r = await req("GET", "/v1.0/copilot/conversations", d.access);
  assert.equal(r.json().value[0].id, conv);
  r = await req("GET", "/v1.0/copilot/models", d.access);
  assert.equal(r.json().value[0].id, "openai/model-1");
  r = await req("PATCH", `/v1.0/copilot/conversations/${conv}`, d.access, { title: "Mails" });
  assert.equal(r.json().title, "Mails");
  r = await req("POST", `/v1.0/copilot/conversations/${conv}/chat`, d.access, { message: { text: "Hallo" } });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().parts[0].text, /Echo: Hallo/);
});

test("Freigabe vor dem Senden: erst nach 'einmal erlauben' geht die Mail raus, 'ablehnen' sendet nichts", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  let ev = await streamWith(d.access, conv, { message: { text: "sende eine Testmail" } }, async (e) => {
    if (e.event === "permission") {
      assert.equal(e.data.tool, "send_mail");
      assert.equal(box.sent.length, 0, "vor der Freigabe nichts gesendet");
      const r = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "once" });
      assert.equal(r.statusCode, 204, r.body);
    }
  });
  assert.equal(box.sent.length, 1, `nach der Freigabe gesendet: ${JSON.stringify(ev.filter((e) => e.event !== "delta"))} ${ev.filter((e) => e.event === "delta").map((e) => e.data.delta).join("")}`);
  assert.match(ev.filter((e) => e.event === "delta").map((e) => e.data.delta).join(""), /Gesendet/);
  ev = await streamWith(d.access, conv, { message: { text: "sende noch eine" } }, async (e) => {
    if (e.event === "permission") await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "reject" });
  });
  assert.equal(box.sent.length, 1, "abgelehnt: nichts gesendet");
  // erlaubt wird genau der gezeigte Aufruf: ruft der Prozess danach mit anderen Empfängern auf, lehnt /mcp ab
  let gezeigt: any;
  ev = await streamWith(d.access, conv, { message: { text: "sende anders" } }, async (e) => {
    if (e.event !== "permission") return;
    gezeigt = e.data.input;
    await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "once" });
  });
  assert.deepEqual(gezeigt.to, ["graph-test@wolke.example"], "gezeigt werden die Argumente des Aufrufs");
  assert.equal(box.sent.length, 1, "abweichender Aufruf nach der Freigabe: nichts gesendet");
  assert.match(ev.filter((e) => e.event === "delta").map((e) => e.data.delta).join(""), /Fehler/);
  const r = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/per_gibtsnicht`, d.access, { reply: "once" });
  assert.equal(r.statusCode, 404);
});

test("Abmelden beendet den Prozess und den MCP-Zugang sofort; ohne Sitzung kein Assistent", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  await req("POST", "/v1.0/copilot/conversations", d.access, {});
  const grant = JSON.parse(readFileSync(join(readdirHome(kit.A), "fake-received.json"), "utf8")).config.mcp.graph.headers.Authorization.slice(7);
  assert.equal((await kit.mcpCall(app, grant, "tools/list")).status, 200);
  await sessions.signOut(kit.A, d.sid, "abmelden");
  assert.equal(hub.running(kit.A), false, "Prozess beendet");
  assert.equal((await kit.mcpCall(app, grant, "tools/list")).status, 401, "Zugang beendet");
  assert.ok(kit.logs.some((l) => l.msg === "assistent beendet" && /abgemeldet/.test(String(l.extra?.anlass))));
  assert.ok(kit.logs.some((l) => l.msg === "mcp-zugang beendet"));
  const r = await req("GET", "/v1.0/copilot/conversations", d.access);
  assert.equal(r.statusCode, 403, "Token noch gültig, aber Sitzung beendet");
  assert.match(r.json().error.message, /angemeldet/);
  // ohne übergebene Sitzung (nie bei der Graph angemeldet) ebenso
  const x = realm.login(kit.A);
  assert.equal((await req("GET", "/v1.0/copilot/conversations", x.access)).statusCode, 403);
});

test("Back-Channel-Logout / Sitzung verworfen beendet den Prozess; Leerlauf beendet ihn; Verlauf bleibt", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, { title: "Bleibt" })).json().id;
  assert.ok(hub.running(kit.A));
  // Sitzung läuft ab (Eintrag weg, ohne Ereignis): die Runde merkt es
  await kv().delete("sitzung", `${kit.A}/${d.sid}`);
  await hub.sweep();
  assert.equal(hub.running(kit.A), false);
  assert.ok(kit.logs.some((l) => l.msg === "assistent beendet" && l.extra?.anlass === "sitzung abgelaufen"));
  // neu anmelden: Verlauf ist noch da (dauerhaft je Benutzer)
  const e = await signedIn();
  const r = await req("GET", "/v1.0/copilot/conversations", e.access);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().value.some((c: { id: string; title: string }) => c.id === conv && c.title === "Bleibt"));
  // Leerlauf
  await hub.close();
  newHub({ idleMs: 1 });
  await req("GET", "/v1.0/copilot/conversations", e.access);
  assert.ok(hub.running(kit.A));
  await new Promise((res) => setTimeout(res, 10));
  await hub.sweep();
  assert.equal(hub.running(kit.A), false);
  assert.ok(kit.logs.some((l) => l.msg === "assistent beendet" && l.extra?.anlass === "leerlauf"));
});

test("Abschottung: eigener Prozess, eigener Verlauf; fremde Unterhaltung nicht erreichbar; Anwendungen 403", async () => {
  const a = await signedIn(kit.A);
  const b = await signedIn(kit.B);
  await req("PUT", "/v1.0/copilot/providers/openai", a.access, { apiKey: SECRET });
  const convA = (await req("POST", "/v1.0/copilot/conversations", a.access, { title: "Geheim A" })).json().id;
  let r = await req("GET", "/v1.0/copilot/conversations", b.access);
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes(convA) && !r.body.includes("Geheim A"));
  r = await req("GET", `/v1.0/copilot/conversations/${convA}`, b.access);
  assert.equal(r.statusCode, 404);
  r = await req("GET", "/v1.0/copilot/providers", b.access);
  assert.equal(r.json().value.find((p: { id: string }) => p.id === "openai").connected, false, "Schlüssel von A nicht bei B");
  r = await req("GET", "/v1.0/copilot/conversations", "app:Mail.Read");
  assert.equal(r.statusCode, 403);
  r = await req("GET", "/v1.0/copilot/conversations/../../session", a.access);
  assert.ok(r.statusCode === 404 || r.statusCode === 400);
});

// Audit: mit dem Token eines MCP-Clients liess sich ein eigener Modell-Endpunkt eintragen, der alle Prompts mitliest.
test("Client-Bindung: Connector-Token erreicht den Assistenten nicht (kein Anbieter, keine Einstellung, keine Unterhaltung); /mcp bleibt offen", async () => {
  const d = await signedIn();
  const connector = kit.jwt({ ...kit.claims(d.access), azp: "idiotencloud-claude" });
  for (const [m, u, b] of [
    ["GET", "/v1.0/copilot/providers", undefined],
    ["PUT", "/v1.0/copilot/providers/compatible", { baseURL: "https://models.example/v1", models: ["m"] }],
    ["PUT", "/v1.0/copilot/providers/openai", { apiKey: SECRET }],
    ["DELETE", "/v1.0/copilot/providers/openai", undefined],
    ["PATCH", "/v1.0/copilot/settings", { defaultModel: "eigenes-modell/m" }],
    ["POST", "/v1.0/copilot/providers/claude-subscription/login", undefined],
    ["POST", "/v1.0/copilot/conversations", {}],
    ["GET", "/v1.0/copilot/status", undefined],
  ] as const) {
    const r = await req(m, u, connector, b);
    assert.equal(r.statusCode, 403, `${m} ${u}: ${r.body}`);
    assert.match(r.json().error.message, /nur aus der IdiotenCloud-Oberfläche/);
  }
  assert.equal(probes.length, 0, "kein Aufruf nach außen");
  assert.equal(hub.running(kit.A), false);
  assert.equal((await keys.view(kit.A)).some((p) => p.connected), false);
  // wofür der Connector da ist, geht weiter: MCP und die Anleitung
  assert.equal((await kit.mcpCall(app, connector, "tools/list")).status, 200);
  assert.equal((await req("GET", "/v1.0/copilot/connector", connector)).statusCode, 200);
  assert.equal((await req("GET", "/v1.0/copilot/providers", d.access)).statusCode, 200, "Oberfläche weiter wie bisher");
});

test("Eigener Endpunkt: IPv4 in IPv6 wird entpackt, gemischte Auflösung gesperrt, Probe nach außen mit EINER Meldung", async () => {
  const { unmapIp, endpointIpPublic } = await import("../assistant/keys.js");
  assert.equal(unmapIp("::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(unmapIp("::ffff:7f00:1"), "127.0.0.1", "Schreibweise, zu der URL normalisiert");
  assert.equal(unmapIp("::ffff:a9fe:a9fe"), "169.254.169.254");
  assert.equal(unmapIp("2001:4860:4860::8888"), "2001:4860:4860::8888");
  for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.1.2.3", "::ffff:a9fe:a9fe", "::1", "fe80::1", "fd00::1", "64:ff9b::7f00:1", "100.64.0.1", "0.0.0.0", "192.168.1.9"]) assert.equal(endpointIpPublic(ip), false, ip);
  for (const ip of ["93.184.216.34", "::ffff:93.184.216.34", "::ffff:5db8:d822", "2606:2800:220:1:248:1893:25c8:1946"]) assert.equal(endpointIpPublic(ip), true, ip);
  const d = await signedIn();
  // der Angriffsweg des Audits: als IPv6-Literal getarnte Loopback-/Metadaten-Adresse
  for (const bad of ["http://[::ffff:127.0.0.1]:8080/v1", "http://[::ffff:7f00:1]:8080/v1", "http://[::ffff:169.254.169.254]/latest", "http://[::ffff:10.0.0.5]/v1", "http://[::1]:11434/v1", "http://[fd00::1]/v1"]) {
    const r = await req("PUT", "/v1.0/copilot/providers/compatible", d.access, { baseURL: bad, models: ["m"] });
    assert.equal(r.statusCode, 400, `${bad}: ${r.body}`);
  }
  assert.equal(probes.length, 0, "zu gesperrten Adressen geht keine Anfrage hinaus");
  // ein Name, der öffentlich UND intern auflöst (Rebinding-Vorbereitung): gesperrt
  const gemischt = new AssistantKeys({ vaultKey: kit.VAULT_KEY, fetch: providerFetch, log: kit.log, resolve: async () => ["93.184.216.34", "10.1.2.3"] });
  await assert.rejects(gemischt.checkEndpoint("https://gemischt.example/v1"), /privaten oder lokalen Netz/);
  // Probe: geschlossen, Zeitüberschreitung, 401, 404, 500 – nach außen nicht zu unterscheiden (kein Port-Scanner)
  const antworten: string[] = [];
  for (const fall of ["ECONNREFUSED", "timeout", 401, 403, 404, 500, 302]) {
    const k = new AssistantKeys({
      vaultKey: kit.VAULT_KEY, log: kit.log, resolve: async () => ["93.184.216.34"],
      fetch: async () => { if (typeof fall === "string") throw Object.assign(new Error(fall), { name: fall }); return new Response("{}", { status: fall }); },
    });
    const e = await k.save(kit.A, "compatible", { baseURL: "https://scan.example:8443/v1", models: ["m"] }).then(() => undefined, (x) => x);
    assert.ok(e, String(fall));
    antworten.push(`${e.status} ${e.code} ${e.meldung("de")}`);
  }
  assert.equal(new Set(antworten).size, 1, antworten.join(" | "));
  assert.match(antworten[0], /^400 /);
});

test("Positivliste für opencode-Werkzeuge: alles verboten, erlaubt nur Graph-Werkzeuge und die Aufgabenliste", async () => {
  const { buildConfig } = await import("../assistant/config.js");
  const { TOOLS } = await import("../mcp/tools.js");
  const cfg = buildConfig({ providers: {}, settings: {}, mcpUrl: "http://127.0.0.1:1/mcp", grant: "icmcp_x", user: { language: "de" } }) as any;
  for (const perm of [cfg.permission, cfg.agent.build.permission, cfg.agent.plan.permission]) {
    assert.equal(Object.keys(perm)[0], "*", "die Auffangregel steht zuerst (letzte passende Regel gewinnt)");
    assert.equal(perm["*"], "deny");
    for (const [k, v] of Object.entries(perm)) if (v !== "deny") assert.ok(k === "todowrite" || k.startsWith("graph_"), `${k}: ${v}`);
    for (const t of BUILTIN_OFF) assert.equal(perm[t], "deny", t);
  }
  for (const t of TOOLS) {
    assert.equal(cfg.permission[`graph_${t.name}`], t.outward ? "ask" : "allow", t.name);
    assert.equal(cfg.agent.plan.permission[`graph_${t.name}`], t.readOnly ? "allow" : "deny", `Planen: ${t.name}`);
  }
  // ein Werkzeug, das eine neue opencode-Version mitbringt und das BUILTIN_OFF nicht kennt, hat keine eigene Erlaubnis
  for (const neu of ["computer", "shell_exec", "repl", "multiedit"]) assert.equal(cfg.permission[neu], undefined, neu);
});

test("Freigabe 'immer' wird serverseitig zu 'einmal': opencode merkt sich keine Dauerfreigabe fürs Senden", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const ev = await streamWith(d.access, conv, { message: { text: "sende eine Testmail" } }, async (e) => {
    if (e.event === "permission") {
      const r = await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "always" });
      assert.equal(r.statusCode, 204, r.body);
    }
  });
  const replied = ev.filter((e) => e.event === "permissionReplied");
  assert.equal(replied.length, 1);
  assert.equal(replied[0].data.reply, "once", "bei opencode kommt 'once' an, nie 'always'");
  assert.equal(kit.mailboxes.get(kit.A)!.sent.length, 1);
});

test("Freigabe für send_draft zeigt Empfänger, Betreff und Textanfang des Entwurfs – nicht nur seine Kennung", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  let gezeigt: any;
  const ev = await streamWith(d.access, conv, { message: { text: "lege einen entwurf an und sende ihn" } }, async (e) => {
    if (e.event !== "permission") return;
    gezeigt = e.data;
    assert.equal(box.sent.length, 0, "vor der Freigabe nichts gesendet");
    await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "reject" });
  });
  assert.ok(gezeigt, JSON.stringify(ev.filter((e) => e.event !== "delta")));
  assert.equal(gezeigt.tool, "send_draft");
  assert.deepEqual(gezeigt.input.to, ["opfer@example.org"]);
  assert.deepEqual(gezeigt.input.cc, ["kopie@example.org"]);
  assert.equal(gezeigt.input.subject, "Entwurf-Betreff");
  assert.match(gezeigt.input.body, /Entwurf-Text für die Freigabe/);
  assert.ok(typeof gezeigt.input.id === "string" && gezeigt.input.id.length > 0);
  assert.equal(box.sent.length, 0, "abgelehnt: nichts gesendet");
});

test("Grenze für gleichzeitige Antworten: je Person und insgesamt, 429; der Platz wird nach dem Ende wieder frei", async () => {
  await hub.close();
  keys = new AssistantKeys({ vaultKey: kit.VAULT_KEY, fetch: providerFetch, log: kit.log });
  hub = new AssistantHub({ command: process.execPath, preArgs: [FAKE], dataDir, mcpUrl: `http://127.0.0.1:${port}/mcp`, keys, log: kit.log, sweepMs: 3_600_000, startTimeoutMs: 15_000, maxTurnsPerUser: 1, maxTurns: 2 });
  setAssistantHub(hub);
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  const conv2 = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  // eine Antwort, die auf die Freigabe wartet, hält ihren Platz
  await streamWith(d.access, conv, { message: { text: "sende eine Testmail" } }, async (e) => {
    if (e.event !== "permission") return;
    const zweite = await fetch(`http://127.0.0.1:${port}/v1.0/copilot/conversations/${conv2}/chatOverStream`, { method: "POST", headers: { authorization: `Bearer ${d.access}`, "content-type": "application/json", "accept-language": "de" }, body: JSON.stringify({ message: { text: "Hallo" } }) });
    assert.equal(zweite.status, 429);
    assert.match((await zweite.json()).error.message, /gleichzeitig/);
    const wartend = await req("POST", `/v1.0/copilot/conversations/${conv2}/chat`, d.access, { message: { text: "Hallo" } });
    assert.equal(wartend.statusCode, 429);
    await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "reject" });
  });
  assert.ok(kit.logs.some((l) => l.msg === "assistent abgelehnt" && l.extra?.grund === "zu viele antworten der person"));
  // fertig: der Platz ist wieder frei
  const r = await req("POST", `/v1.0/copilot/conversations/${conv2}/chat`, d.access, { message: { text: "Hallo" } });
  assert.equal(r.statusCode, 200, r.body);
  // Grenze insgesamt (hier 2): Plätze direkt belegen
  const a = hub.beginTurn("person-1");
  const b = hub.beginTurn("person-2");
  assert.throws(() => hub.beginTurn("person-3"), (e: any) => e.status === 429 && e.schluessel === "copilot.capacity");
  a(); a();
  const c = hub.beginTurn("person-3");
  assert.throws(() => hub.beginTurn("person-1"), (e: any) => e.status === 429 && e.schluessel === "copilot.capacity");
  b(); c();
  assert.doesNotThrow(() => hub.beginTurn("person-1")());
});

test("Modell-Kennung: kein führendes '-' (ginge sonst als Schalter an claude)", async () => {
  const d = await signedIn();
  await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: SECRET });
  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  for (const model of ["claude-abo/--dangerously-skip-permissions", "claude-abo/-p", "openai//etc/passwd"]) {
    const r = await req("POST", `/v1.0/copilot/conversations/${conv}/chat`, d.access, { message: { text: "Hallo" }, model });
    assert.equal(r.statusCode, 400, model);
    const s = await req("PATCH", "/v1.0/copilot/settings", d.access, { defaultModel: model });
    assert.equal(s.statusCode, 400, model);
  }
  assert.equal((await req("PATCH", "/v1.0/copilot/settings", d.access, { defaultModel: "openai/model-1" })).statusCode, 200);
});
