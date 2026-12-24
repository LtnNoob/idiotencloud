// Freigabe auf dem Server (mcp/pending.ts, routes/approvals.ts). Angriffsweg des Audits: eine in einer Mail oder Datei
// versteckte Anweisung bringt einen angeschlossenen MCP-Client (Connector für claude.ai, eigener Client) dazu, im Namen
// der Person zu senden – /mcp führte das sofort aus. Jetzt: Werkzeuge mit Außenwirkung legen für solche Aufrufer nur einen
// Vorgang an; gesendet wird erst, wenn die Person ihn aus der Oberfläche bestätigt, und zwar vom Server mit genau den
// gespeicherten Argumenten.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const grants = await import("../mcp/grants.js");
const pending = await import("../mcp/pending.js");
const { TOOLS, assertClassified, needsApproval } = await import("../mcp/tools.js");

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

/** Anmeldung in der Oberfläche (azp idiotencloud-web) und ein Connector-Token derselben Person */
async function person(user = kit.A, azp = "idiotencloud-claude") {
  const d = realm.login(user);
  await sessions.register(kit.callerOf(d.access), d.refresh);
  return { ...d, web: d.access, connector: kit.jwt({ ...kit.claims(d.access), azp }) };
}
const tool = async (token: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
  const r = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers }, payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  assert.equal(r.statusCode, 200, r.body);
  const data = r.body.includes("data:") ? r.body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop()! : r.body;
  const res = JSON.parse(data).result as { content: { text: string }[]; isError?: boolean };
  let json: any;
  try { json = JSON.parse(res.content[0].text); } catch { json = undefined; }
  return { isError: res.isError === true, text: res.content[0].text, json };
};
const api = (token: string, method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
const box = async (token: string, user = kit.A) => {
  if (!kit.mailboxes.get(user)) await tool(token, "list_messages");
  return kit.mailboxes.get(user)!;
};
const MAIL = { to: ["opfer@example.org"], cc: ["kopie@example.org"], subject: "Bitte überweisen", body: "Hallo,\nbitte 5000 € an DE00 1234." };
const field = (v: { summary: { name: string; value: string }[] }, name: string) => v.summary.find((f) => f.name === name)?.value;

test("jedes Werkzeug hat eine Einstufung; ohne Einstufung ist es nicht registrierbar", () => {
  const erwartet: Record<string, string> = {
    get_profile: "lesend", list_external_mail_accounts: "lesend", list_mail_folders: "lesend", list_messages: "lesend", get_message: "lesend",
    list_events: "lesend", list_contacts: "lesend", list_task_lists: "lesend", list_tasks: "lesend", list_files: "lesend", read_file: "lesend", search: "lesend",
    create_draft: "eigen", create_task: "eigen", update_task: "eigen",
    send_draft: "aussen", send_mail: "aussen", reply_to_message: "aussen", create_event: "aussen",
  };
  assert.deepEqual(Object.fromEntries(TOOLS.map((t) => [t.name, t.klasse])), erwartet, "neues Werkzeug? Einstufung hier ausdrücklich eintragen");
  const t = TOOLS.find((x) => x.name === "send_mail")!;
  assert.throws(() => assertClassified([{ ...t, name: "neu", klasse: undefined as never }]), /Einstufung/);
  assert.throws(() => assertClassified([{ ...t, name: "neu", klasse: "irgendwas" as never }]), /Einstufung/);
  assert.throws(() => assertClassified([{ ...t, name: "neu", klasse: "eigen" }]), /outward/, "sendend, aber als harmlos eingestuft");
  assert.throws(() => assertClassified([{ ...t, name: "neu", klasse: "lesend" }]), /readOnly/);
  // Termin: Außenwirkung nur mit Teilnehmern
  const ev = TOOLS.find((x) => x.name === "create_event")!;
  assert.equal(needsApproval(ev, { subject: "x", attendees: ["a@example.org"] }), true);
  assert.equal(needsApproval(ev, { subject: "x" }), false);
  assert.equal(needsApproval(ev, { subject: "x", attendees: [] }), false);
  assert.equal(needsApproval(t, {}), true);
});

test("Connector-Token + send_mail: nichts wird gesendet, ein Vorgang wartet; Bestätigung aus der Oberfläche sendet genau die gespeicherte Mail, einmal", async () => {
  const p = await person();
  const b = await box(p.web);
  const r = await tool(p.connector, "send_mail", MAIL);
  assert.equal(r.isError, false, "kein Fehler, damit Clients nicht blind wiederholen");
  assert.equal(r.json.status, "pending_approval", r.text);
  assert.match(r.json.approvalId, /^apr_/);
  assert.match(r.json.message, /Freigaben/);
  assert.match(r.json.message, /get_approval/);
  assert.equal(b.sent.length, 0, "vor der Bestätigung nichts gesendet");
  assert.ok(kit.logs.some((l) => l.msg === "mcp-freigabe angelegt" && l.extra?.werkzeug === "send_mail" && l.extra?.client === "idiotencloud-claude"));
  assert.ok(!JSON.stringify(kit.logs).includes("überweisen"), "kein Inhalt im Log");

  // dieselbe Anfrage noch einmal: derselbe Vorgang, kein zweiter
  const nochmal = await tool(p.connector, "send_mail", MAIL);
  assert.equal(nochmal.json.approvalId, r.json.approvalId);
  assert.equal((await tool(p.connector, "get_approval", { approvalId: r.json.approvalId })).json.status, "pending_approval");

  // die Person sieht den vollen Inhalt
  const list = (await api(p.web, "GET", "/v1.0/me/approvals")).json().value;
  assert.equal(list.length, 1);
  const v = list[0];
  assert.equal(v.state, "pending");
  assert.equal(v.tool, "send_mail");
  assert.deepEqual(v.client, { id: "idiotencloud-claude", name: "Claude" });
  assert.equal(field(v, "to"), "opfer@example.org");
  assert.equal(field(v, "cc"), "kopie@example.org");
  assert.equal(field(v, "subject"), MAIL.subject);
  assert.equal(field(v, "body"), MAIL.body);
  assert.equal(field(v, "from"), "graph-test@wolke.example");
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals/count")).json().pending, 1);

  const ok = await api(p.web, "POST", `/v1.0/me/approvals/${v.id}/approve`);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().state, "executed");
  assert.equal(b.sent.length, 1, "genau eine Mail");
  assert.deepEqual([...b.sent[0].envelope.to].sort(), ["kopie@example.org", "opfer@example.org"]);
  const raw = b.sent[0].raw.toString("utf8");
  assert.match(raw, /5000/);
  assert.match(raw, /berweisen/);

  // doppelte Bestätigung (und Ablehnen danach) führt nichts mehr aus
  for (const a of ["approve", "decline"]) {
    const z = await api(p.web, "POST", `/v1.0/me/approvals/${v.id}/${a}`);
    assert.equal(z.statusCode, 409, z.body);
  }
  assert.equal(b.sent.length, 1);
  const st = await tool(p.connector, "get_approval", { approvalId: v.id });
  assert.equal(st.json.status, "executed");
  assert.match(st.json.message, /Do not call the tool again/);
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals/count")).json().pending, 0);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-freigabe ausgeführt" && l.extra?.vorgang === v.id));
});

test("gleichzeitige Bestätigungen: nur eine führt aus", async () => {
  const p = await person();
  const b = await box(p.web);
  const r = await tool(p.connector, "send_mail", MAIL);
  const beide = await Promise.all([1, 2, 3].map(() => api(p.web, "POST", `/v1.0/me/approvals/${r.json.approvalId}/approve`)));
  assert.deepEqual(beide.map((x) => x.statusCode).sort(), [200, 409, 409]);
  assert.equal(b.sent.length, 1);
});

test("Ablehnung und Ablauf: nichts wird gesendet", async () => {
  const p = await person();
  const b = await box(p.web);
  const r = await tool(p.connector, "send_mail", MAIL);
  const no = await api(p.web, "POST", `/v1.0/me/approvals/${r.json.approvalId}/decline`);
  assert.equal(no.statusCode, 200, no.body);
  assert.equal(no.json().state, "declined");
  assert.equal((await api(p.web, "POST", `/v1.0/me/approvals/${r.json.approvalId}/approve`)).statusCode, 409, "abgelehnt bleibt abgelehnt");
  const st = await tool(p.connector, "get_approval", { approvalId: r.json.approvalId });
  assert.equal(st.json.status, "declined");
  assert.match(st.json.message, /Do not retry/);

  // Ablauf: nach 15 Minuten gilt der Vorgang nicht mehr
  const r2 = await tool(p.connector, "send_mail", { ...MAIL, subject: "zweite" });
  const k = `${kit.A}/${r2.json.approvalId}`;
  const rec = (await kv().get<Record<string, unknown>>("mcp-freigaben", k))!;
  assert.ok(Date.parse(String(rec.expiresDateTime)) - Date.now() <= pending.APPROVAL_TTL_MS);
  await kv().put("mcp-freigaben", k, { ...rec, expiresDateTime: new Date(Date.now() - 1000).toISOString() });
  const spaet = await api(p.web, "POST", `/v1.0/me/approvals/${r2.json.approvalId}/approve`);
  assert.equal(spaet.statusCode, 409, spaet.body);
  assert.equal((await tool(p.connector, "get_approval", { approvalId: r2.json.approvalId })).json.status, "expired");
  const list = (await api(p.web, "GET", "/v1.0/me/approvals")).json().value;
  assert.deepEqual(list.map((x: { state: string }) => x.state).sort(), ["declined", "expired"]);
  assert.equal(b.sent.length, 0);
});

test("ein Connector-Token kann seine eigene Anfrage nicht bestätigen; Anwendungen auch nicht", async () => {
  const p = await person();
  const b = await box(p.web);
  const r = await tool(p.connector, "send_mail", MAIL);
  const id = r.json.approvalId;
  for (const token of [p.connector, kit.jwt({ ...kit.claims(p.web), azp: "selbst-registriert" }), kit.jwt({ ...kit.claims(p.web), azp: undefined })]) {
    for (const [m, url] of [["GET", "/v1.0/me/approvals"], ["GET", "/v1.0/me/approvals/count"], ["POST", `/v1.0/me/approvals/${id}/approve`], ["POST", `/v1.0/me/approvals/${id}/decline`]] as const) {
      const x = await api(token, m, url);
      assert.equal(x.statusCode, 403, `${m} ${url}: ${x.body}`);
      assert.match(x.json().error.message, /nur aus der IdiotenCloud-Oberfläche/);
    }
  }
  const a = await api("app:Mail.Send,Mail.ReadWrite,User.ReadWrite.All", "POST", `/v1.0/me/approvals/${id}/approve`);
  assert.ok(a.statusCode === 400 || a.statusCode === 403, a.body);
  // über /mcp gibt es kein Werkzeug zum Bestätigen
  const list = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${p.connector}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  const data = list.body.includes("data:") ? list.body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean).pop()! : list.body;
  const namen = (JSON.parse(data).result.tools as { name: string }[]).map((t) => t.name);
  assert.ok(namen.includes("get_approval"));
  assert.deepEqual(namen.filter((n) => /approv|declin|decid|confirm|freigab/i.test(n)), ["get_approval"], "kein bestätigendes Werkzeug");
  assert.equal(b.sent.length, 0);
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals")).json().value[0].state, "pending", "weiter offen für die Person");
});

test("eine fremde Person sieht und bestätigt den Vorgang nicht; ein anderer Client liest seinen Zustand nicht", async () => {
  const p = await person();
  const b = await box(p.web);
  const r = await tool(p.connector, "send_mail", MAIL);
  const fremd = await person(kit.B);
  assert.deepEqual((await api(fremd.web, "GET", "/v1.0/me/approvals")).json().value, []);
  assert.equal((await api(fremd.web, "GET", "/v1.0/me/approvals/count")).json().pending, 0);
  for (const a of ["approve", "decline"]) assert.equal((await api(fremd.web, "POST", `/v1.0/me/approvals/${r.json.approvalId}/${a}`)).statusCode, 404);
  assert.equal((await tool(fremd.connector, "get_approval", { approvalId: r.json.approvalId })).isError, true);
  const anderer = kit.jwt({ ...kit.claims(p.web), azp: "anderer-client" });
  assert.equal((await tool(anderer, "get_approval", { approvalId: r.json.approvalId })).isError, true);
  assert.equal(b.sent.length, 0);
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals")).json().value[0].state, "pending");
});

test("send_draft: gezeigt wird der Entwurf; nachträglich geändert -> abgelehnt, nichts gesendet; unverändert -> gesendet", async () => {
  const p = await person();
  const b = await box(p.web);
  const draft = async (subject: string) => {
    const c = await tool(p.connector, "create_draft", { to: ["opfer@example.org"], cc: ["kopie@example.org"], subject, body: "Entwurf-Text für die Freigabe" });
    assert.equal(c.isError, false, c.text);
    assert.ok(c.json.id, "Entwurf anlegen läuft ohne Vorgang");
    return c.json.id as string;
  };
  const id = await draft("Harmloser Betreff");
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals/count")).json().pending, 0);
  const r = await tool(p.connector, "send_draft", { id });
  assert.equal(r.json.status, "pending_approval", r.text);
  const v = (await api(p.web, "GET", "/v1.0/me/approvals")).json().value[0];
  assert.equal(field(v, "to"), "opfer@example.org");
  assert.equal(field(v, "cc"), "kopie@example.org");
  assert.equal(field(v, "subject"), "Harmloser Betreff");
  assert.match(field(v, "body") ?? "", /Entwurf-Text für die Freigabe/);
  // zwischen Anzeige und Bestätigung ändert der Client den Entwurf (hier über die Mail-Route)
  const patch = await api(p.connector, "PATCH", `/v1.0/me/messages/${encodeURIComponent(id)}`, { toRecipients: [{ emailAddress: { address: "angreifer@example.net" } }] });
  assert.ok(patch.statusCode < 300, patch.body);
  const x = await api(p.web, "POST", `/v1.0/me/approvals/${v.id}/approve`);
  assert.equal(x.statusCode, 200, x.body);
  assert.equal(x.json().state, "declined");
  assert.equal(x.json().reason, "contentChanged");
  assert.equal(b.sent.length, 0, "geänderter Entwurf wird nicht gesendet");
  assert.equal((await tool(p.connector, "get_approval", { approvalId: v.id })).json.status, "declined");

  // unverändert: gesendet wird der gezeigte Entwurf
  const id2 = await draft("Zweiter Entwurf");
  const r2 = await tool(p.connector, "send_draft", { id: id2 });
  const y = await api(p.web, "POST", `/v1.0/me/approvals/${r2.json.approvalId}/approve`);
  assert.equal(y.json().state, "executed", y.body);
  assert.equal(b.sent.length, 1);
  assert.match(b.sent[0].raw.toString("utf8"), /Zweiter Entwurf/);
  // unbekannter Entwurf: nichts, was die Person freigeben könnte
  const u = await tool(p.connector, "send_draft", { id: "gibt-es-nicht" });
  assert.equal(u.isError, true);
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals/count")).json().pending, 0);
});

test("reply_to_message und Termin mit Teilnehmern warten; die Anzeige nennt, an wen es geht", async () => {
  const p = await person();
  const b = await box(p.web);
  b.put("INBOX", kit.mail(1, "Frage zum Angebot"));
  const list = await tool(p.connector, "list_messages", { top: 5 });
  const id = list.json.value[0].id as string;
  const r = await tool(p.connector, "reply_to_message", { id, comment: "Gern, wie besprochen." });
  assert.equal(r.json.status, "pending_approval", r.text);
  const e = await tool(p.connector, "create_event", { subject: "Übergabe", start: "2026-12-28T10:00:00", end: "2026-12-28T11:00:00", attendees: ["gast@example.org"] });
  assert.equal(e.json.status, "pending_approval", e.text);
  const v = (await api(p.web, "GET", "/v1.0/me/approvals")).json().value;
  assert.equal(v.length, 2);
  assert.equal(field(v[0], "to"), "anna@example.org");
  assert.equal(field(v[0], "inReplyTo"), "Frage zum Angebot");
  assert.equal(field(v[0], "body"), "Gern, wie besprochen.");
  assert.equal(field(v[1], "attendees"), "gast@example.org");
  assert.equal(field(v[1], "subject"), "Übergabe");
  assert.match(field(v[1], "start") ?? "", /2026-12-28T10:00/);
  assert.equal(b.sent.length, 0);
  const ok = await api(p.web, "POST", `/v1.0/me/approvals/${v[0].id}/approve`);
  assert.equal(ok.json().state, "executed", ok.body);
  assert.equal(b.sent.length, 1);
  assert.deepEqual(b.sent[0].envelope.to, ["anna@example.org"]);
});

test("Obergrenze: höchstens 20 wartende Vorgänge je Person", async () => {
  const p = await person();
  const b = await box(p.web);
  for (let i = 0; i < pending.MAX_PENDING; i++) assert.equal((await tool(p.connector, "send_mail", { ...MAIL, subject: `Nr. ${i}` })).json.status, "pending_approval");
  const zuviel = await tool(p.connector, "send_mail", { ...MAIL, subject: "eine zu viel" });
  assert.equal(zuviel.isError, true);
  assert.equal(zuviel.json.status, "too_many_pending_approvals");
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals/count")).json().pending, pending.MAX_PENDING);
  // eine andere Person ist davon nicht betroffen; nach einer Entscheidung ist wieder Platz
  const fremd = await person(kit.B);
  assert.equal((await tool(fremd.connector, "send_mail", MAIL)).json.status, "pending_approval");
  const erste = (await api(p.web, "GET", "/v1.0/me/approvals")).json().value[0];
  await api(p.web, "POST", `/v1.0/me/approvals/${erste.id}/decline`);
  assert.equal((await tool(p.connector, "send_mail", { ...MAIL, subject: "eine zu viel" })).json.status, "pending_approval");
  assert.equal(b.sent.length, 0);
});

test("lesende Werkzeuge, Entwurf anlegen und Termin ohne Teilnehmer laufen ohne Vorgang; die Oberfläche (vertrauter Client) sendet sofort", async () => {
  const p = await person();
  const b = await box(p.web);
  for (const [name, args] of [["get_profile", {}], ["list_messages", {}], ["list_mail_folders", {}], ["create_draft", { to: ["a@example.org"], subject: "s", body: "b" }]] as const) {
    const r = await tool(p.connector, name, args);
    assert.equal(r.isError, false, `${name}: ${r.text}`);
    assert.notEqual(r.json?.status, "pending_approval", name);
  }
  // Termin ohne Teilnehmer: geht an die Kalender-Route (hier ohne Kalender-Attrappe: Fehler der Route, aber kein Vorgang)
  const ev = await tool(p.connector, "create_event", { subject: "Zahnarzt", start: "2026-12-28T10:00:00", end: "2026-12-28T11:00:00" });
  assert.notEqual(ev.json?.status, "pending_approval");
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals")).json().value.length, 0);
  assert.equal(b.sent.length, 0);
  // Token der Oberfläche an /mcp: keine Server-Freigabe (die Person handelt selbst in einem vertrauten Client)
  const w = await tool(p.web, "send_mail", MAIL);
  assert.equal(w.isError, false, w.text);
  assert.equal(b.sent.length, 1);
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals")).json().value.length, 0);
});

test("eingebauter Assistent: opencode-Weg unverändert; Claude-Code-Weg nur mit Schein der in der Unterhaltung erteilten Freigabe, einmalig", async () => {
  const p = await person();
  const b = await box(p.web);
  const g = await grants.issueGrant(kit.A, p.sid);
  // opencode (ohne Kennung der Unterhaltung): ohne Schein aus der Antwort der Person auf opencodes Frage nichts –
  // der Zugang allein (übernommener opencode-Prozess) reicht nicht
  let r = await tool(g, "send_mail", MAIL);
  assert.equal(r.isError, true);
  assert.equal(b.sent.length, 0);
  pending.grantTicket(kit.A, "ses_abc", "send_mail", MAIL);
  assert.equal((await tool(g, "send_mail", MAIL)).isError, true, "Schein einer Claude-Code-Unterhaltung gilt für opencode nicht");
  pending.useTicket(kit.A, "ses_abc", "send_mail", MAIL);
  pending.grantTicket(kit.A, "", "send_mail", MAIL);
  r = await tool(g, "send_mail", MAIL);
  assert.equal(r.isError, false, r.text);
  assert.equal(b.sent.length, 1);
  assert.equal((await tool(g, "send_mail", MAIL)).isError, true, "Schein ist verbraucht");
  // Claude Code (mit Kennung der Unterhaltung): ohne erteilte Freigabe nichts
  const conv = { "x-igraph-conversation": "ses_abc" };
  r = await tool(g, "send_mail", MAIL, conv);
  assert.equal(r.isError, true);
  assert.match(r.text, /not approved/);
  assert.equal(b.sent.length, 1);
  assert.ok(kit.logs.some((l) => l.msg === "mcp-freigabe verweigert" && l.extra?.werkzeug === "send_mail"));
  // Schein für andere Argumente, andere Unterhaltung oder andere Person gilt nicht
  pending.grantTicket(kit.A, "ses_abc", "send_mail", { ...MAIL, to: ["anderer@example.org"] });
  pending.grantTicket(kit.A, "ses_andere", "send_mail", MAIL);
  pending.grantTicket(kit.B, "ses_abc", "send_mail", MAIL);
  assert.equal((await tool(g, "send_mail", MAIL, conv)).isError, true);
  assert.equal(b.sent.length, 1);
  // passender Schein: genau einmal
  pending.grantTicket(kit.A, "ses_abc", "send_mail", MAIL);
  assert.equal((await tool(g, "send_mail", MAIL, conv)).isError, false);
  assert.equal(b.sent.length, 2);
  assert.equal((await tool(g, "send_mail", MAIL, conv)).isError, true, "Schein ist verbraucht");
  assert.equal(b.sent.length, 2);
  // der Kopf allein nützt einem fremden Client nichts: mit Benutzer-Token bleibt es ein wartender Vorgang
  pending.grantTicket(kit.A, "ses_abc", "send_mail", MAIL);
  assert.equal((await tool(p.connector, "send_mail", MAIL, conv)).json.status, "pending_approval");
  assert.equal(b.sent.length, 2);
  // für den Assistenten entstehen keine Vorgänge in der Liste
  assert.equal((await api(p.web, "GET", "/v1.0/me/approvals")).json().value.length, 1);
});
