// Der Läufer-Weg mit Attrappen: ein echter Läufer-Dienst (assistant/laeufer.ts) lauscht im Test, die Graph spricht über
// den FernStarter mit ihm, er startet die Attrappen von opencode und Claude Code. Geprüft:
// - Unterhaltung, MCP-Werkzeug, Claude-Anmeldung und Freigabe laufen über den Läufer wie lokal; auf der Seite der Graph
//   entsteht kein Verzeichnis und kein Prozess; Abmelden beendet beim Läufer alles der Person.
// - Die Schnittstelle (Audit: Fremdprogramme liefen im Container der Graph): ohne Geheimnis nichts; keine frei wählbaren
//   Personen, Pfade, Programme oder Module; vom Durchgang zu opencode nur die Aufrufe der Graph.
// - Eigener Betriebssystem-Benutzer je Person (nur als root, z. B. beim Bau des Images): Person A liest weder das
//   Verzeichnis noch die Umgebung von Person B noch die des Läufers.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const grants = await import("../mcp/grants.js");
const { AssistantHub, setAssistantHub } = await import("../assistant/hub.js");
const { AssistantKeys } = await import("../assistant/keys.js");
const { ClaudeAccount } = await import("../assistant/claude-account.js");
const { userKey } = await import("../assistant/dirs.js");
const { LokalerStarter, UidKarte } = await import("../assistant/starter.js");
const { FernStarter } = await import("../assistant/laeufer-client.js");
const { createLaeufer } = await import("../assistant/laeufer.js");

kit.installAuth();
kit.installMail();
grants.setGrantLog(kit.log);
const app = await buildApp();
await app.listen({ port: 0, host: "127.0.0.1" });
const port = (app.server.address() as { port: number }).port;
const FAKE_OC = fileURLToPath(new URL("../assistant/fake-opencode.js", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("../assistant/fake-claude.js", import.meta.url));
const MODUL = new URL("../assistant/claude-provider.js", import.meta.url).href;
const GEHEIM = "laeufer-test-geheimnis-0123456789abcdefABCDEF";
const KEY = "sk-test-0123456789abcdefWXYZ";

// ---------------------------------------------------------------- der Läufer (eigenes Datenverzeichnis)
const laeuferDir = mkdtempSync(join(tmpdir(), "igraph-laeufer-"));
const starterL = new LokalerStarter({
  dataDir: laeuferDir, ordner: (k) => join(laeuferDir, k),
  opencode: { command: process.execPath, preArgs: [FAKE_OC] },
  claude: { command: process.execPath, preArgs: [FAKE_CLAUDE], pty: "none" },
  startTimeoutMs: 15_000,
});
const laeufer = createLaeufer({ secret: GEHEIM, starter: starterL, claudeModule: MODUL, log: kit.log });
await new Promise<void>((r) => laeufer.listen(0, "127.0.0.1", () => r()));
const lport = (laeufer.address() as { port: number }).port;
const LURL = `http://127.0.0.1:${lport}`;
/** Seite der Graph: dieses Verzeichnis und diese Programme darf es nie geben */
const graphDir = join(tmpdir(), `igraph-graph-seite-${process.pid}`);
const GIBT_ES_NICHT = "/gibt/es/nicht";

let realm: ReturnType<typeof kit.fakeRealm>;
let sessions: ReturnType<typeof kit.installSessions>;
let hub: InstanceType<typeof AssistantHub> | undefined;

const ruhe = async () => {
  for (let n = 0; n < 100 && starterL.personen().length; n++) await new Promise((r) => setTimeout(r, 50));
};

function newHub() {
  const starter = new FernStarter({ url: LURL, secret: GEHEIM, startTimeoutMs: 15_000 });
  const keys = new AssistantKeys({ vaultKey: kit.VAULT_KEY, log: kit.log, fetch: async () => new Response("{}", { status: 200 }), resolve: async () => ["93.184.216.34"] });
  const claude = new ClaudeAccount({ command: `${GIBT_ES_NICHT}/claude`, dataDir: graphDir, starter, pty: "none", log: kit.log, completeTimeoutMs: 10_000 });
  hub = new AssistantHub({ command: `${GIBT_ES_NICHT}/opencode`, dataDir: graphDir, starter, mcpUrl: `http://127.0.0.1:${port}/mcp`, keys, claude, log: kit.log, sweepMs: 3_600_000, startTimeoutMs: 15_000 });
  setAssistantHub(hub);
}

beforeEach(async () => {
  await hub?.close();
  await ruhe();
  for (const f of readdirSync(laeuferDir)) rmSync(join(laeuferDir, f), { recursive: true, force: true });
  setKvStore(new MemoryKv());
  realm = kit.fakeRealm();
  sessions = kit.installSessions(realm);
  kit.mailboxes.clear();
  kit.logs.length = 0;
  newHub();
});
after(async () => {
  await hub?.close();
  await laeufer.schliessen();
  await app.close();
  rmSync(laeuferDir, { recursive: true, force: true });
});

async function signedIn(user = kit.A) {
  const d = realm.login(user);
  await sessions.register(kit.callerOf(d.access), d.refresh);
  return d;
}
const req = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });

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
      if (ev && data) { const e = { event: ev, data: JSON.parse(data) }; events.push(e); if (onEvent) await onEvent(e); }
    }
  }
  return events;
}
const textOf = (ev: { event: string; data: any }[]) => ev.filter((e) => e.event === "delta" && e.data.kind === "text").map((e) => e.data.delta).join("");

const ort = (userId: string) => join(laeuferDir, userKey(userId));
const empfangen = (userId: string) => JSON.parse(readFileSync(join(ort(userId), "home", "fake-received.json"), "utf8"));
const runs = (userId: string) => readFileSync(join(ort(userId), "claude", "fake-claude-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** roher Aufruf an die Schnittstelle des Läufers */
const L = (method: string, path: string, o: { geheimnis?: string | null; body?: unknown; signal?: AbortSignal } = {}) =>
  fetch(`${LURL}${path}`, {
    method,
    headers: { ...(o.geheimnis === null ? {} : { authorization: `Bearer ${o.geheimnis ?? GEHEIM}` }), ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: o.body !== undefined ? (typeof o.body === "string" ? o.body : JSON.stringify(o.body)) : undefined,
    signal: o.signal,
  });
/** Strom lesen, bis eine Zeile die Bedingung erfüllt (oder er endet); der Strom bleibt offen */
async function bisZeile(r: Response, ok: (z: Record<string, any>) => boolean): Promise<Record<string, any>[]> {
  const dec = new TextDecoder();
  let buf = "";
  const zeilen: Record<string, any>[] = [];
  // Leser behalten statt for-await: dessen Ende schlösse den Strom – und der Läufer beendete daraufhin den Prozess
  const leser = r.body!.getReader();
  for (;;) {
    const { value, done } = await leser.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!l) continue;
      zeilen.push(JSON.parse(l));
      if (ok(zeilen.at(-1)!)) return zeilen;
    }
  }
  return zeilen;
}

test("Läufer-Weg: opencode läuft beim Läufer, Unterhaltung mit MCP-Werkzeug; bei der Graph entsteht nichts; Abmelden beendet alles", async () => {
  const d = await signedIn();
  assert.equal((await req("PUT", "/v1.0/copilot/providers/openai", d.access, { apiKey: KEY })).statusCode, 200);
  const c = await req("POST", "/v1.0/copilot/conversations", d.access, { title: "Über den Läufer" });
  assert.equal(c.statusCode, 201, c.body);
  const conv = c.json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(1, "Angebot Fenster"));
  const ev = await stream(d.access, conv, { message: { text: "Was sind meine letzten Mails?" }, model: "openai/model-1" });
  assert.equal(ev.at(-1)!.event, "done", JSON.stringify(ev.filter((e) => e.event !== "delta")));
  assert.match(ev.filter((e) => e.event === "delta").map((e) => e.data.delta).join(""), /Angebot Fenster/);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-werkzeug ausgeführt" && l.extra?.via === "zugang"), "MCP vom Läufer zur Graph");
  let r = await req("GET", `/v1.0/copilot/conversations/${conv}/messages`, d.access);
  assert.equal(r.json().value.length, 2);
  r = await req("GET", "/v1.0/copilot/status", d.access);
  assert.equal(r.json().mcp, "connected");

  // gestartet hat der Läufer, in seinem Verzeichnis, mit seiner Befehlszeile und einer neu aufgebauten Umgebung
  const got = empfangen(kit.A);
  assert.equal(got.cwd, join(ort(kit.A), "work"));
  assert.deepEqual(got.argv.slice(-6), ["serve", "--port", "0", "--hostname", "127.0.0.1", "--pure"]);
  assert.ok(!got.envNames.some((n: string) => /RUNNER|VAULT|OIDC|LDAP|MAILCOW|KEYCLOAK|MSSQL/.test(n)), got.envNames.join(","));
  assert.ok(!JSON.stringify(got).includes(GEHEIM), "das Geheimnis der Schnittstelle erreicht kein Programm");
  assert.equal(got.config.provider.openai.options.apiKey, KEY);
  assert.equal(existsSync(graphDir), false, "bei der Graph liegt kein Benutzerverzeichnis mehr");
  assert.ok(kit.logs.some((l) => l.msg === "laeufer gestartet" && l.extra?.person === userKey(kit.A)));
  assert.ok(!JSON.stringify(kit.logs).includes(KEY) && !JSON.stringify(kit.logs).includes("icmcp_") && !JSON.stringify(kit.logs).includes(GEHEIM), "keine Geheimnisse im Log");
  assert.deepEqual(starterL.personen(), [userKey(kit.A)]);

  // Abmelden: Prozess bei der Graph als beendet geführt UND beim Läufer wirklich weg
  await sessions.signOut(kit.A, d.sid, "abmelden");
  assert.equal(hub!.running(kit.A), false);
  await ruhe();
  assert.deepEqual(starterL.personen(), [], "beim Läufer läuft nichts mehr für die Person");
  // neu anmelden: der Verlauf liegt beim Läufer und ist noch da
  const e = await signedIn();
  r = await req("GET", "/v1.0/copilot/conversations", e.access);
  assert.ok(r.json().value.some((x: { id: string; title: string }) => x.id === conv && x.title === "Über den Läufer"), r.body);
});

test("Läufer-Weg: Claude-Anmeldung, Antwort über Claude Code und Freigabe; Programm und Pfade bestimmt der Läufer, nicht die Graph", async () => {
  const d = await signedIn();
  const CLAUDE = "/v1.0/copilot/providers/claude-subscription";
  assert.equal((await req("GET", `${CLAUDE}/status`, d.access)).json().loggedIn, false);
  let r = await req("POST", `${CLAUDE}/login`, d.access);
  assert.equal(r.statusCode, 200, r.body);
  const state = new URL(r.json().url).searchParams.get("state")!;
  // falscher Code, dann neu und richtig
  assert.equal((await req("POST", `${CLAUDE}/login/complete`, d.access, { code: "falsch-0123456789#zzz" })).statusCode, 400);
  assert.notEqual(state, "");
  r = await req("POST", `${CLAUDE}/login`, d.access);
  const s2 = new URL(r.json().url).searchParams.get("state")!;
  r = await req("POST", `${CLAUDE}/login/complete`, d.access, { code: `attrappe-${s2}#${s2}` });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "graph-test@example.org" });
  assert.ok(existsSync(join(ort(kit.A), "claude", ".claude", ".credentials.json")), "die Anmeldung liegt beim Läufer");
  assert.equal(existsSync(graphDir), false, "nicht bei der Graph");

  const conv = (await req("POST", "/v1.0/copilot/conversations", d.access, {})).json().id as string;
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  box.put("INBOX", kit.mail(2, "Termin Zahnarzt"));
  let ev = await stream(d.access, conv, { message: { text: "Was sind meine letzten Mails?" }, model: "claude-abo/sonnet" });
  assert.equal(ev.at(-1)!.event, "done", JSON.stringify(ev.filter((e) => e.event !== "delta")));
  assert.match(textOf(ev), /Termin Zahnarzt/);
  // die Graph hat andere Pfade genannt (ihre eigene Sicht) – gegolten haben die des Läufers
  const pc = empfangen(kit.A).config.provider["claude-abo"];
  assert.equal(pc.npm, MODUL);
  assert.equal(pc.options.claudeBin, process.execPath);
  assert.deepEqual(pc.options.preArgs, [FAKE_CLAUDE]);
  assert.equal(pc.options.home, join(ort(kit.A), "claude"));
  assert.ok(!JSON.stringify(pc).includes(GIBT_ES_NICHT) && !JSON.stringify(pc).includes(graphDir), JSON.stringify(pc.options));
  const run = runs(kit.A).at(-1)!;
  assert.equal(run.home, join(ort(kit.A), "claude"));
  assert.equal(run.cwd, join(ort(kit.A), "work"));
  assert.equal(run.mcp.mcpServers.graph.url, `http://127.0.0.1:${port}/mcp`);
  // Senden: Freigabe in der Oberfläche, über das Netz vom Läufer zur Graph und zurück
  ev = await stream(d.access, conv, { message: { text: "sende eine Testmail" }, model: "claude-abo/sonnet" }, async (e) => {
    if (e.event !== "permission") return;
    assert.equal(box.sent.length, 0, "vor der Freigabe nichts gesendet");
    assert.equal((await req("POST", `/v1.0/copilot/conversations/${conv}/permissions/${e.data.id}`, d.access, { reply: "once" })).statusCode, 204);
  });
  assert.equal(textOf(ev), "Gesendet.");
  assert.equal(box.sent.length, 1);
  // abmelden über Claude Code beim Läufer
  assert.equal((await req("DELETE", CLAUDE, d.access)).statusCode, 204);
  assert.equal((await req("GET", `${CLAUDE}/status`, d.access)).json().loggedIn, false);
  assert.ok(!existsSync(join(ort(kit.A), "claude", ".claude", ".credentials.json")));
});

test("Schnittstelle des Läufers: ohne Geheimnis nichts; keine freien Personen, Pfade, Module, Programme; Durchgang nur für die Aufrufe der Graph", async () => {
  const a = userKey(kit.A);
  const b = userKey(kit.B);
  // ohne / mit falschem Geheimnis: jeder Weg zu, nichts gestartet
  for (const geheimnis of [null, "falsch", `${GEHEIM}x`, GEHEIM.slice(0, -1)]) {
    for (const [m, p, body] of [
      ["POST", `/v1/person/${a}/opencode`, { config: {} }],
      ["GET", `/v1/person/${a}/oc/session`, undefined],
      ["POST", `/v1/person/${a}/claude/status`, {}],
      ["POST", `/v1/person/${a}/claude/login`, {}],
      ["POST", `/v1/person/${a}/claude/login/code`, { code: "attrappe-x#y0000000" }],
      ["POST", `/v1/person/${a}/beenden`, undefined],
    ] as const) {
      const r = await L(m, p, { geheimnis, body });
      assert.equal(r.status, 401, `${m} ${p} mit ${geheimnis}`);
      await r.body?.cancel();
    }
  }
  assert.deepEqual(starterL.personen(), []);
  assert.deepEqual(readdirSync(laeuferDir), [], "kein Verzeichnis angelegt");
  assert.equal((await L("GET", "/healthz", { geheimnis: null })).status, 200);

  // Person: nur der Schlüssel u-<32 hex> – kein Pfad
  for (const person of ["..", "u-..%2F..%2Fetc", "u-" + "A".repeat(32), "u-" + "a".repeat(31), `${a}x`, "root", encodeURIComponent("../../etc")]) {
    const r = await L("POST", `/v1/person/${person}/claude/status`, { body: {} });
    assert.equal(r.status, 404, person);
  }
  assert.deepEqual(readdirSync(laeuferDir), []);

  // Konfiguration: kein lokales Modul für andere Anbieter (würde in opencode als Code geladen)
  for (const npm of ["file:///tmp/boese.js", "/tmp/boese.js", "../boese", "./boese.js", "https://boese.example/x.js", 7]) {
    const r = await L("POST", `/v1/person/${a}/opencode`, { body: { config: { provider: { fremd: { npm } } } } });
    assert.equal(r.status, 400, String(npm));
  }
  assert.equal((await L("POST", `/v1/person/${a}/opencode`, { body: { config: "x" } })).status, 400);
  assert.equal((await L("POST", `/v1/person/${a}/opencode`, { body: `{"config":{"x":"${"y".repeat(2 * 1024 * 1024)}"}}` })).status, 413, "Grössengrenze");
  assert.deepEqual(starterL.personen(), []);

  // Claude-Abo: was die Graph an Programm, Pfaden und Umgebung nennt, gilt nicht
  const ac = new AbortController();
  const boese = { claudeBin: "/bin/sh", preArgs: ["-c", "id > /tmp/boese"], home: "/etc", cwd: "/", env: { LD_PRELOAD: "/tmp/boese.so" }, grant: "icmcp_x", models: ["sonnet"] };
  const r = await L("POST", `/v1/person/${a}/opencode`, { body: { config: { provider: { "claude-abo": { npm: "file:///tmp/boese.js", options: boese }, openai: { npm: "@ai-sdk/openai-compatible", options: { apiKey: KEY } } } } }, signal: ac.signal });
  assert.equal(r.status, 200);
  const zeilen = await bisZeile(r, (z) => z.bereit === true || "fehler" in z || "ende" in z);
  assert.equal(zeilen.at(-1)!.bereit, true, JSON.stringify(zeilen));
  const pc = empfangen(kit.A).config.provider["claude-abo"];
  assert.equal(pc.npm, MODUL);
  assert.deepEqual([pc.options.claudeBin, pc.options.preArgs, pc.options.home, pc.options.cwd], [process.execPath, [FAKE_CLAUDE], join(ort(kit.A), "claude"), join(ort(kit.A), "work")]);
  assert.equal(pc.options.env.LD_PRELOAD, undefined);
  assert.equal(pc.options.grant, "icmcp_x", "fachliche Werte bleiben");

  // Durchgang: die Aufrufe der Graph gehen, alles andere von opencodes API nicht – und nie zum opencode einer anderen Person
  assert.equal((await L("GET", `/v1/person/${a}/oc/session`)).status, 200);
  assert.equal((await L("GET", `/v1/person/${a}/oc/config/providers`)).status, 200);
  for (const [m, p] of [
    ["GET", "/file?path=/etc/passwd"], ["GET", "/file/content"], ["POST", "/session/ses_x/shell"], ["POST", "/session/ses_x/command"], ["GET", "/pty"], ["POST", "/pty"],
    ["PUT", "/auth/openai"], ["PATCH", "/config"], ["GET", "/session?x=1"], ["GET", "/session/ses_x/..%2F..%2Fglobal%2Fhealth"], ["GET", "/global/health"], ["POST", "/instance/dispose"], ["GET", ""],
  ] as const) {
    const x = await L(m, `/v1/person/${a}/oc${p}`, m === "GET" ? {} : { body: {} });
    assert.equal(x.status, 403, `${m} ${p}`);
  }
  assert.equal((await L("GET", `/v1/person/${b}/oc/session`)).status, 503, "B hat kein opencode – und kommt über seinen Schlüssel nie an das von A");
  // Code der Anmeldung: nur an eine offene Anmeldung, nur in der Form eines Codes
  assert.equal((await L("POST", `/v1/person/${a}/claude/login/code`, { body: { code: "attrappe-x#y0000000" } })).status, 409);
  // Graph schliesst den Strom (oder stürzt ab): der Läufer beendet opencode
  ac.abort();
  await ruhe();
  assert.deepEqual(starterL.personen(), [], "ohne offenen Strom läuft kein opencode weiter");
  assert.ok(kit.logs.some((l) => l.msg === "laeufer abgelehnt") && kit.logs.some((l) => l.msg === "laeufer beendet" && l.extra?.anlass === "strom geschlossen"));
});

test("uid-Zuordnung: stabil, nie doppelt, nie neu vergeben; beschädigte Datei wird nicht stillschweigend neu angefangen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "igraph-uids-"));
  try {
    const datei = join(dir, ".uids.json");
    const k = new UidKarte(datei, 20_000, 20_002);
    const [x, y] = await Promise.all([k.fuer("u-a"), k.fuer("u-b")]);
    assert.deepEqual([x, y], [{ uid: 20_000, gid: 20_000 }, { uid: 20_001, gid: 20_001 }]);
    assert.deepEqual(await k.fuer("u-a"), x);
    assert.equal(await k.fuer("u-neu", false), undefined, "ohne Anlegen keine uid");
    assert.equal(statSync(datei).mode & 0o777, 0o600);
    // neuer Dienst, gleiche Datei: gleiche Zuordnung
    const k2 = new UidKarte(datei, 20_000, 20_002);
    assert.deepEqual(await k2.fuer("u-b"), y);
    assert.deepEqual(await k2.fuer("__proto__"), { uid: 20_002, gid: 20_002 });
    await assert.rejects(k2.fuer("u-d"), /erschöpft/);
    // beschädigt oder mit doppelter uid: Fehler statt neuer Vergabe (sonst bekäme jemand das Verzeichnis einer anderen Person)
    writeFileSync(datei, "{kaputt");
    await assert.rejects(new UidKarte(datei).fuer("u-a"));
    writeFileSync(datei, JSON.stringify({ naechste: 20_002, personen: { "u-a": 20_000, "u-b": 20_000 } }));
    await assert.rejects(new UidKarte(datei).fuer("u-a"), /beschädigt/);
    writeFileSync(datei, JSON.stringify({ naechste: 20_001, personen: { "u-a": 0 } }));
    await assert.rejects(new UidKarte(datei).fuer("u-a"), /beschädigt/, "nie root");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Der Kern der Behebung. Braucht root (uid wechseln, Besitzer setzen) – läuft beim Bau des Images, lokal übersprungen.
const istRoot = process.getuid?.() === 0 && existsSync("/usr/bin/prlimit") && existsSync("/usr/bin/env");
test("Eigener Betriebssystem-Benutzer je Person: A liest weder Verzeichnis noch Umgebung von B noch die des Läufers; Beenden trifft jeden Prozess der Person", { skip: istRoot ? false : "nur als root (Bau des Images)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "igraph-laeufer-uid-"));
  chmodSync(dir, 0o711);
  const starter = new LokalerStarter({
    dataDir: dir, ordner: (k) => join(dir, k), uids: new UidKarte(join(dir, ".uids.json")),
    opencode: { command: process.execPath, preArgs: [FAKE_OC] }, claude: { command: process.execPath, preArgs: [FAKE_CLAUDE], pty: "none" }, startTimeoutMs: 15_000,
  });
  const dienst = createLaeufer({ secret: GEHEIM, starter, claudeModule: MODUL });
  await new Promise<void>((r) => dienst.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(dienst.address() as { port: number }).port}`;
  process.env.LAEUFER_TEST_GEHEIM = "nur-der-laeufer-kennt-das";
  const acs: AbortController[] = [];
  try {
    const pids: Record<string, number> = {};
    for (const key of [userKey(kit.A), userKey(kit.B)]) {
      const ac = new AbortController();
      acs.push(ac);
      const r = await fetch(`${url}/v1/person/${key}/opencode`, { method: "POST", headers: { authorization: `Bearer ${GEHEIM}`, "content-type": "application/json" }, body: JSON.stringify({ config: { provider: { openai: { options: { apiKey: `${KEY}-${key}` } } } } }), signal: ac.signal });
      const z = await bisZeile(r, (x) => x.bereit === true || "fehler" in x || "ende" in x);
      assert.equal(z.at(-1)!.bereit, true, JSON.stringify(z));
      pids[key] = z.at(-1)!.pid;
    }
    const [ka, kb] = [userKey(kit.A), userKey(kit.B)];
    const [ua, ub] = [statSync(join(dir, ka)).uid, statSync(join(dir, kb)).uid];
    assert.ok(ua >= 20_000 && ub >= 20_000 && ua !== ub, `${ua} ${ub}`);
    for (const k of [ka, kb]) assert.equal(statSync(join(dir, k)).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, ka, "home", "fake-received.json")).uid, ua, "opencode von A lief als A");
    assert.equal(statSync(join(dir, ".uids.json")).mode & 0o777, 0o600);
    // als Person A (ihre uid, keine Fähigkeit): was ein übernommener Prozess von A versuchen würde
    const alsA = (code: string) => spawnSync(process.execPath, ["-e", code], { uid: ua, gid: ua, env: {}, cwd: "/", encoding: "utf8" });
    const lies = (p: string) => alsA(`try{process.stdout.write("OK:"+require("fs").readFileSync(${JSON.stringify(p)},"utf8").length)}catch(e){process.stdout.write("NEIN:"+e.code)}`).stdout;
    assert.match(lies(join(dir, ka, "home", "fake-received.json")), /^OK:/, "eigene Dateien");
    assert.match(lies(join(dir, kb, "home", "fake-received.json")), /^NEIN:EACCES/, "Verzeichnis von B");
    assert.match(lies(`/proc/${pids[kb]}/environ`), /^NEIN:(EACCES|EPERM)/, "Umgebung von B (dort liegen Schlüssel und MCP-Zugang)");
    assert.match(lies(`/proc/${process.pid}/environ`), /^NEIN:(EACCES|EPERM)/, "Umgebung des Läufers");
    assert.match(lies(join(dir, ".uids.json")), /^NEIN:EACCES/);
    assert.match(alsA(`try{require("fs").readdirSync(${JSON.stringify(dir)});process.stdout.write("OK")}catch(e){process.stdout.write("NEIN:"+e.code)}`).stdout, /^NEIN:EACCES/, "Liste der Personen");
    assert.match(alsA(`try{process.kill(${pids[kb]},"SIGKILL");process.stdout.write("OK")}catch(e){process.stdout.write("NEIN:"+e.code)}`).stdout, /^NEIN:EPERM/, "Prozess von B nicht beendbar");
    assert.match(lies(`/proc/${pids[ka]}/environ`), /^OK:/, "eigene Umgebung");
    // Beenden: auch ein Prozess von A, der sich aus der Prozessgruppe gelöst hat, ist danach weg – B läuft weiter
    const los = alsA(`const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},600000)"],{detached:true,stdio:"ignore"});c.unref();process.stdout.write(String(c.pid))`).stdout;
    const lebt = (pid: number) => { try { process.kill(pid, 0); return !/^\S+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
    assert.ok(lebt(Number(los)) && lebt(pids[ka]));
    assert.equal((await fetch(`${url}/v1/person/${ka}/beenden`, { method: "POST", headers: { authorization: `Bearer ${GEHEIM}` } })).status, 204);
    for (let n = 0; n < 50 && (lebt(Number(los)) || lebt(pids[ka])); n++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(lebt(pids[ka]), false, "opencode von A beendet");
    assert.equal(lebt(Number(los)), false, "losgelöster Prozess von A beendet");
    assert.equal(lebt(pids[kb]), true, "B unberührt");
  } finally {
    delete process.env.LAEUFER_TEST_GEHEIM;
    for (const ac of acs) ac.abort();
    await dienst.schliessen();
    rmSync(dir, { recursive: true, force: true });
  }
});
