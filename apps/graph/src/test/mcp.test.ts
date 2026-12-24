// Die Graph als MCP-Server (POST /mcp) mit Attrappen: Werkzeugliste, Werkzeuge über die bestehenden Graph-Routen
// (Mail-Attrappe je Benutzer), Anmeldung per Benutzer-Token oder MCP-Zugang der Weiche, Zugang endet mit dem Abmelden
// (Gerät, Back-Channel-Logout, von Keycloak verworfen), innere Anfragen zählen nicht als eigene Aktivität,
// Anwendungen und fremde Zugänge abgelehnt, keine Geheimnisse in Ausgaben und Log.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const { ACTIVE_NS } = await import("../lib/sessions.js");
const grants = await import("../mcp/grants.js");
const { scrub } = await import("../mcp/tools.js");

kit.installAuth();
kit.installMail();
const app = await buildApp();
grants.setGrantLog(kit.log);

let realm: ReturnType<typeof kit.fakeRealm>;
let sessions: ReturnType<typeof kit.installSessions>;
beforeEach(() => {
  setKvStore(new MemoryKv());
  realm = kit.fakeRealm();
  sessions = kit.installSessions(realm);
  kit.mailboxes.clear();
  kit.logs.length = 0;
});

async function signedIn(user = kit.A) {
  const d = realm.login(user);
  await sessions.register(kit.callerOf(d.access), d.refresh);
  return d;
}

test("tools/list: Werkzeuge für Mail, Kalender, Kontakte, Aufgaben, Dateien, Suche", async () => {
  const d = realm.login(kit.A);
  const r = await kit.mcpCall(app, d.access, "tools/list");
  assert.equal(r.status, 200, r.raw);
  const names = r.body.result.tools.map((t: { name: string }) => t.name);
  for (const n of ["get_profile", "list_messages", "get_message", "create_draft", "send_mail", "list_events", "create_event", "list_contacts", "list_task_lists", "create_task", "list_files", "read_file", "search"]) assert.ok(names.includes(n), n);
  const send = r.body.result.tools.find((t: { name: string }) => t.name === "send_mail");
  assert.equal(send.annotations.readOnlyHint, false);
  assert.equal(send.annotations.openWorldHint, true);
  assert.ok(send.inputSchema.properties.to, "Eingabeschema aus zod");
});

test("Benutzer-Token: list_messages liest das eigene Postfach über die Mail-Route", async () => {
  const d = realm.login(kit.A);
  // Postfach von A anlegen (erste Anfrage legt die Attrappe an)
  await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: {} });
  const box = kit.mailboxes.get(kit.A)!;
  box.put("INBOX", kit.mail(1, "Rechnung Oktober"));
  box.put("INBOX", kit.mail(2, "Einladung Grillfest"));
  const r = await kit.mcpCall(app, d.access, "tools/call", { name: "list_messages", arguments: { top: 5 } });
  assert.equal(r.status, 200, r.raw);
  assert.notEqual(r.body.result.isError, true, r.raw);
  const text = r.body.result.content[0].text as string;
  assert.match(text, /Rechnung Oktober/);
  assert.match(text, /Einladung Grillfest/);
  assert.ok(!text.includes("@odata.context"), "Rauschen entfernt");
  assert.ok(kit.logs.some((l) => l.msg === "mcp-werkzeug ausgeführt" && l.extra?.werkzeug === "list_messages" && l.extra?.via === "token"));
});

test("Werkzeug-Fehler der Graph kommen als isError zurück (Rechteprüfung der Route greift)", async () => {
  const d = realm.login(kit.A);
  const r = await kit.mcpCall(app, d.access, "tools/call", { name: "get_message", arguments: { id: "gibt-es-nicht" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /Graph 4\d\d/);
});

test("eigene MCP-Clients finden die Anmeldung: 401 mit resource_metadata, Metadaten ohne Anmeldung (RFC 9728)", async () => {
  const r = await kit.mcpCall(app, undefined, "tools/list");
  assert.equal(r.status, 401);
  const h = String(r.headers["www-authenticate"]);
  assert.match(h, /^Bearer /);
  const m = /resource_metadata="([^"]+)"/.exec(h);
  assert.ok(m, h);
  assert.match(h, /scope="[^"]*idiotencloud-graph/);
  for (const url of [new URL(m[1]).pathname, "/.well-known/oauth-protected-resource"]) {
    const p = await app.inject({ method: "GET", url });
    assert.equal(p.statusCode, 200, url);
    const md = p.json();
    assert.match(md.resource, /\/mcp$/);
    assert.equal(md.authorization_servers.length, 1);
    assert.match(md.authorization_servers[0], /\/realms\//);
    assert.ok(md.scopes_supported.includes("idiotencloud-graph"));
    assert.deepEqual(md.bearer_methods_supported, ["header"]);
  }
});

test("Anleitung der Oberfläche: /copilot/connector liefert MCP-Adresse und Claude-Client (auch ohne opencode)", async () => {
  const d = realm.login(kit.A);
  const r = await app.inject({ method: "GET", url: "/v1.0/copilot/connector", headers: { authorization: `Bearer ${d.access}` } });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.match(b.mcpUrl, /\/mcp$/);
  assert.equal(b.claudeClientId, "idiotencloud-claude");
  assert.ok(b.scopes.includes("idiotencloud-graph"));
  const a = await app.inject({ method: "GET", url: "/v1.0/copilot/connector", headers: { authorization: "Bearer app:Mail.Read" } });
  assert.equal(a.statusCode, 403);
});

test("ohne Token 401, Anwendung 403, unbekannter Zugang 401", async () => {
  let r = await kit.mcpCall(app, undefined, "tools/list");
  assert.equal(r.status, 401);
  r = await kit.mcpCall(app, "app:Mail.Read", "tools/list");
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, "accessDenied");
  r = await kit.mcpCall(app, `${grants.GRANT_PREFIX}erfunden`, "tools/list");
  assert.equal(r.status, 401);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-zugang verweigert" && l.extra?.grund === "unbekannt"));
});

test("MCP-Zugang: gilt nur mit lebender Sitzung; innere Anfragen verlängern sie nicht; Abmelden beendet ihn sofort", async () => {
  const d = await signedIn();
  const g = await grants.issueGrant(kit.A, d.sid);
  assert.ok(g.startsWith(grants.GRANT_PREFIX));
  // nur der Hash liegt in der Ablage
  const stored = JSON.stringify(await kv().list("assistent-mcp"));
  assert.ok(!stored.includes(g) && !stored.includes(g.slice(grants.GRANT_PREFIX.length)), "Zugang nur als Hash abgelegt");

  const active0 = await kv().get<{ at: number }>(ACTIVE_NS, `${kit.A}/${d.sid}`);
  let r = await kit.mcpCall(app, g, "tools/call", { name: "list_messages", arguments: {} });
  assert.equal(r.status, 200, r.raw);
  assert.notEqual(r.body.result.isError, true, r.raw);
  const active1 = await kv().get<{ at: number }>(ACTIVE_NS, `${kit.A}/${d.sid}`);
  assert.deepEqual(active1, active0, "Werkzeug-Aufrufe sind keine eigene Aktivität");
  assert.ok(kit.logs.some((l) => l.msg === "mcp-werkzeug ausgeführt" && l.extra?.via === "zugang"));

  // Abmelden dieses Geräts: Zugang sofort ungültig
  await sessions.signOut(kit.A, d.sid, "abmelden");
  r = await kit.mcpCall(app, g, "tools/list");
  assert.equal(r.status, 401);
  assert.match(r.body.error.message, /signed out/);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-zugang verweigert" && l.extra?.grund === "abgemeldet"));
});

test("MCP-Zugang: von Keycloak beendete Sitzung (Sperre/Ablauf) und ruhende Sitzung liefern kein Token", async () => {
  const d = await signedIn();
  const g = await grants.issueGrant(kit.A, d.sid);
  // Konto gesperrt: Keycloak lehnt die Auffrischung ab -> Sitzung verworfen, Werkzeug meldet Fehler, Zugang danach weg
  // (ein schon geholtes Access-Token gälte bis zu seinem Ablauf; hier ohne Zwischenspeicher wie nach einem Neustart)
  realm.sessions.get(d.sid)!.alive = false;
  sessions = kit.installSessions(realm);
  let r = await kit.mcpCall(app, g, "tools/call", { name: "get_profile", arguments: {} });
  assert.equal(r.status, 200);
  assert.equal(r.body.result.isError, true);
  assert.match(r.body.result.content[0].text, /403/);
  r = await kit.mcpCall(app, g, "tools/list");
  assert.equal(r.status, 401, "Sitzung verworfen -> Zugang beendet");

  // ruhend: keine eigene Aktivität innerhalb der Leerlaufzeit -> kein Auffrischen
  const e = await signedIn();
  const g2 = await grants.issueGrant(kit.A, e.sid);
  await kv().delete(ACTIVE_NS, `${kit.A}/${e.sid}`);
  sessions = kit.installSessions(realm);
  const before = realm.refreshes;
  r = await kit.mcpCall(app, g2, "tools/call", { name: "get_profile", arguments: {} });
  assert.equal(r.body.result.isError, true);
  assert.equal(realm.refreshes, before, "nicht aufgefrischt");
  assert.ok(kit.logs.some((l) => l.msg === "benutzer-sitzung ruht"));
});

test("MCP-Zugang: Back-Channel-Logout beendet ihn über das Ende der Sitzung", async () => {
  const d = await signedIn();
  const g = await grants.issueGrant(kit.A, d.sid);
  const ended: string[] = [];
  const { onUserSessionEnded } = await import("../lib/sessions.js");
  const off = onUserSessionEnded((u, sid, anlass) => { ended.push(`${u}/${sid}/${anlass}`); });
  // wie backchannelLogout: Eintrag weg (ohne signiertes Logout-Token hier über signOut mit Anlass)
  await sessions.signOut(kit.A, d.sid, "back-channel-logout");
  off();
  assert.deepEqual(ended, [`${kit.A}/${d.sid}/back-channel-logout`]);
  assert.equal((await kit.mcpCall(app, g, "tools/list")).status, 401);
});

test("MCP-Zugang an anderes Gerät binden; fremder Benutzer sieht nur sein Postfach", async () => {
  const d1 = await signedIn();
  const d2 = await signedIn();
  const g = await grants.issueGrant(kit.A, d1.sid);
  await grants.bindGrant(g, kit.A, d2.sid);
  await sessions.signOut(kit.A, d1.sid, "abmelden");
  let r = await kit.mcpCall(app, g, "tools/list");
  assert.equal(r.status, 200, "an Gerät 2 gebunden: Abmelden von Gerät 1 beendet ihn nicht");
  await grants.bindGrant(g, kit.B, d2.sid); // fremder Benutzer kann nicht umbinden
  assert.equal((await kv().list<{ userId: string }>("assistent-mcp"))[0].value.userId, kit.A);

  const b = await signedIn(kit.B);
  const gb = await grants.issueGrant(kit.B, b.sid);
  await kit.mcpCall(app, gb, "tools/call", { name: "list_messages", arguments: {} });
  kit.mailboxes.get(kit.B)!.put("INBOX", kit.mail(3, "Nur für Anna", "anna@wolke.example"));
  await kit.mcpCall(app, g, "tools/call", { name: "list_messages", arguments: {} });
  kit.mailboxes.get(kit.A)!.put("INBOX", kit.mail(4, "Nur für Graph-Test"));
  r = await kit.mcpCall(app, g, "tools/call", { name: "list_messages", arguments: {} });
  assert.match(r.body.result.content[0].text, /Nur für Graph-Test/);
  assert.ok(!r.body.result.content[0].text.includes("Nur für Anna"));
  r = await kit.mcpCall(app, gb, "tools/call", { name: "list_messages", arguments: {} });
  assert.match(r.body.result.content[0].text, /Nur für Anna/);
});

test("Ausgaben ohne Geheimnisse: Tokens, Passwörter, Download-Adressen, JWTs maskiert; nichts davon im Log", async () => {
  const jwtLike = kit.jwt({ sub: "x", secret: "y" });
  const s = scrub({ name: "a", accessToken: "t1", nested: { password: "p", "@microsoft.graph.downloadUrl": "https://x/?sig=1" }, text: `Bearer ${jwtLike}`, "@odata.context": "c" }) as Record<string, any>;
  assert.equal(s.accessToken, "***");
  assert.equal(s.nested.password, "***");
  assert.equal(s.nested["@microsoft.graph.downloadUrl"], "***");
  assert.equal(s.text, "Bearer ***");
  assert.equal(s["@odata.context"], undefined);
  const d = await signedIn();
  const g = await grants.issueGrant(kit.A, d.sid);
  await kit.mcpCall(app, g, "tools/call", { name: "get_profile", arguments: {} });
  const all = JSON.stringify(kit.logs);
  assert.ok(!all.includes(g) && !all.includes(d.access) && !all.includes(d.refresh), "keine Tokens im Log");
});
