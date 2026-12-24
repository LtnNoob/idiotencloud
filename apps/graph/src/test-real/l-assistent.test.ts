// Echt: Assistent über die laufende API mit ECHTEM opencode (ASSISTANT_OPENCODE_BIN) und der Graph als MCP-Server.
// Der Modell-Anbieter ist eine Attrappe (mock-llm.ts, OpenAI-kompatibel auf 127.0.0.1, als "eigenes Modell" angebunden),
// weil kein Anbieter-Schlüssel vorliegt. Echt sind: Sitzung von graph-test bei Keycloak und in der Graph, opencode-Prozess
// der Weiche, MCP-Verbindung opencode -> Graph mit dem an die Sitzung gebundenen Zugang, Mail-Route gegen das echte
// Postfach (IMAP), Streaming, Verlauf; Abmelden beendet Prozess und Zugang. Alles wird wieder abgeräumt.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BASE, api, why } from "./helpers.js";
import { startMockLlm, type MockLlm } from "./mock-llm.js";

const E = process.env;
const skip = !E.GRAPH_INTERNAL_SECRET ? "GRAPH_INTERNAL_SECRET fehlt" : !E.GRAPH_SESSION_EXTRA_CLIENT_ID ? "GRAPH_SESSION_EXTRA_CLIENT_ID fehlt (tools/real-test.sh)" : !E.ASSISTANT_OPENCODE_BIN ? "ASSISTANT_OPENCODE_BIN fehlt (Assistent aus)" : false;
const tokenUrl = `${E.OIDC_ISSUER}/protocol/openid-connect/token`;
/** Schlüssel des Testlaufs (die Attrappe nimmt jeden an); darf nirgends im Klartext auftauchen */
const MARKER = `sk-igraph-echt-${randomBytes(12).toString("hex")}`;

async function form(url: string, f: Record<string, string>) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(f) });
  const t = await r.text();
  let j: Record<string, string> = {};
  try { j = JSON.parse(t); } catch { /* leer */ }
  return { status: r.status, j };
}
const clientForm = () => ({ client_id: E.GRAPH_TEST_CLIENT_ID!, client_secret: E.GRAPH_TEST_CLIENT_SECRET! });
async function login() {
  const r = await form(tokenUrl, { grant_type: "password", ...clientForm(), username: E.GRAPH_TEST_USER!, password: E.GRAPH_TEST_PASSWORD!, scope: "openid idiotencloud-graph" });
  assert.equal(r.status, 200, `Anmeldung: ${r.j.error ?? ""}`);
  return { access: r.j.access_token, refresh: r.j.refresh_token };
}
const internal = (method: string, path: string, token: string, body?: unknown) =>
  api(method, path, { token, body, headers: { "x-graph-internal-secret": E.GRAPH_INTERNAL_SECRET! } });

async function stream(token: string, conv: string, body: unknown) {
  const r = await fetch(`${BASE}/v1.0/copilot/conversations/${conv}/chatOverStream`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "accept-language": "de" }, body: JSON.stringify(body),
  });
  assert.equal(r.status, 200, await r.clone().text());
  const events: { event: string; data: any }[] = [];
  for (const f of (await r.text()).split("\n\n")) {
    const ev = /^event: (.+)$/m.exec(f)?.[1];
    const data = /^data: (.+)$/m.exec(f)?.[1];
    if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
  }
  return events;
}

let mock: MockLlm | undefined;
const cleanup: (() => Promise<unknown>)[] = [];
after(async () => { for (const c of cleanup.reverse()) await c().catch(() => undefined); await mock?.close(); });

test("echt: Unterhaltung mit echtem opencode liest über MCP die letzten Mails von graph-test; Abmelden beendet den Zugang", { skip }, async () => {
  mock = await startMockLlm();
  const a = await login();
  cleanup.push(() => form(`${E.OIDC_ISSUER}/protocol/openid-connect/revoke`, { ...clientForm(), token: a.refresh, token_type_hint: "refresh_token" }));
  let r = await internal("POST", "/internal/v1/sessions", a.access, { refreshToken: a.refresh });
  assert.ok(r.status === 201 || r.status === 200, why(r));
  cleanup.push(() => internal("DELETE", "/internal/v1/sessions/current", a.access));

  r = await api("GET", "/v1.0/copilot/status", { token: a.access });
  assert.equal(r.status, 200, why(r));

  // eigenes Modell = Anbieter-Attrappe (127.0.0.1 muss in ASSISTANT_ALLOWED_HOSTS stehen)
  r = await api("PUT", "/v1.0/copilot/providers/compatible", { token: a.access, body: { baseURL: `http://127.0.0.1:${mock.port}/v1`, models: ["mock-1"], label: "Attrappe", apiKey: MARKER } });
  assert.ok(!r.text.includes(MARKER), "Schlüssel nie in der Antwort");
  assert.equal(r.status, 200, why(r));
  cleanup.push(() => api("DELETE", "/v1.0/copilot/providers/compatible", { token: a.access }));
  r = await api("PATCH", "/v1.0/copilot/settings", { token: a.access, body: { defaultModel: "eigenes-modell/mock-1" } });
  assert.equal(r.status, 200, why(r));
  r = await api("GET", "/v1.0/copilot/models", { token: a.access });
  assert.equal(r.status, 200, why(r));
  assert.ok(r.json.value.some((m: { id: string }) => m.id === "eigenes-modell/mock-1"), why(r));

  // Vergleich: neueste Mail im echten Posteingang
  const inbox = await api("GET", "/v1.0/me/mailFolders/inbox/messages?$top=1&$orderby=receivedDateTime desc&$select=subject", { token: a.access });
  assert.equal(inbox.status, 200, why(inbox));
  const newest: string | undefined = inbox.json.value[0]?.subject;

  r = await api("POST", "/v1.0/copilot/conversations", { token: a.access, body: { title: "Echt-Test Assistent" } });
  assert.equal(r.status, 201, why(r));
  const conv = r.json.id as string;
  cleanup.push(() => api("DELETE", `/v1.0/copilot/conversations/${conv}`, { token: a.access }));

  r = await api("GET", "/v1.0/copilot/status", { token: a.access });
  assert.equal(r.json.running, true);
  assert.equal(r.json.mcp, "connected", `opencode ist mit dem MCP-Server der Graph verbunden: ${why(r)}`);

  const ev = await stream(a.access, conv, { message: { text: "Was sind meine letzten Mails?" } });
  const kinds = ev.map((e) => e.event);
  assert.equal(kinds.at(-1), "done", JSON.stringify(ev).slice(0, 2000));
  const tool = ev.filter((e) => e.event === "part" && e.data.type === "tool").at(-1);
  assert.ok(tool, `Werkzeug aufgerufen: ${JSON.stringify(ev).slice(0, 2000)}`);
  assert.equal(tool!.data.tool, "list_messages");
  assert.equal(tool!.data.status, "completed", JSON.stringify(tool));
  const texts = ev.filter((e) => e.event === "part" && e.data.type === "text").map((e) => e.data.text as string);
  const answer = texts.at(-1) ?? "";
  if (newest) assert.ok(answer.includes(newest), `Antwort enthält den neuesten Betreff "${newest}": ${answer.slice(0, 500)}`);
  else assert.match(answer, /keine Mails/);
  assert.ok(mock.calls.some((c) => c.tools.includes("graph_list_messages")), "opencode bot dem Modell die Graph-Werkzeuge an");
  assert.ok(!mock.calls.some((c) => c.tools.some((t) => /^(bash|read|edit|write|webfetch|glob|grep)$/.test(t))), `keine eingebauten Werkzeuge: ${JSON.stringify(mock.calls.map((c) => c.tools))}`);

  r = await api("GET", `/v1.0/copilot/conversations/${conv}/messages`, { token: a.access });
  assert.equal(r.status, 200, why(r));
  assert.ok(r.json.value.length >= 2);
  assert.ok(!r.text.includes(a.access) && !r.text.includes("icmcp_"), "keine Tokens im Verlauf");

  // Schlüssel und MCP-Zugang liegen nirgends im Klartext auf der Platte (Verzeichnis des opencode-Prozesses)
  if (E.ASSISTANT_DATA_DIR) {
    const hits = grepDir(E.ASSISTANT_DATA_DIR, [MARKER, "icmcp_"]);
    assert.deepEqual(hits, [], `Klartext gefunden in: ${hits.join(", ")}`);
  }

  // Unterhaltung aufräumen, dann abmelden: Prozess und MCP-Zugang enden mit der Sitzung
  await api("DELETE", `/v1.0/copilot/conversations/${conv}`, { token: a.access });
  r = await api("GET", "/v1.0/copilot/status", { token: a.access });
  assert.equal(r.json.running, true);
  r = await internal("DELETE", "/internal/v1/sessions/current", a.access);
  assert.equal(r.status, 204, why(r));
  // gemeinsames Abmelden: das Token der beendeten Anmeldung gilt sofort nicht mehr (401, nicht erst bei Ablauf)
  r = await api("GET", "/v1.0/copilot/conversations", { token: a.access });
  assert.equal(r.status, 401, why(r));

  // Anbieter mit neuer Anmeldung entfernen (Abmelden lässt die gespeicherten Schlüssel stehen, nur der Zugang endet)
  const b = await login();
  cleanup.push(() => form(`${E.OIDC_ISSUER}/protocol/openid-connect/revoke`, { ...clientForm(), token: b.refresh, token_type_hint: "refresh_token" }));
  r = await internal("POST", "/internal/v1/sessions", b.access, { refreshToken: b.refresh });
  assert.ok(r.status === 201 || r.status === 200, why(r));
  r = await api("GET", "/v1.0/copilot/status", { token: b.access });
  assert.equal(r.json.running, false, `Prozess nach dem Abmelden beendet: ${why(r)}`);
  r = await api("DELETE", "/v1.0/copilot/providers/compatible", { token: b.access });
  assert.equal(r.status, 204, why(r));
  await api("PATCH", "/v1.0/copilot/settings", { token: b.access, body: { defaultModel: null } });
  r = await internal("DELETE", "/internal/v1/sessions/current", b.access);
  assert.equal(r.status, 204, why(r));
});

/** Dateien unter dir, die einen der Texte enthalten (relativ). */
function grepDir(dir: string, needles: string[]): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (s.size < 64 * 1024 * 1024) {
        const t = readFileSync(p);
        if (needles.some((x) => t.includes(x))) out.push(p.slice(dir.length));
      }
    }
  };
  walk(dir);
  return out;
}
