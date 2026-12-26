// Meine Sitzungen nach dem Abmelden (Audit): Läufe hängen am Geräte-Token des Begleiters und laufen nach dem Abmelden
// weiter – das ist gewollt (Hintergrundarbeit). Aber niemand darf danach noch etwas freigeben, starten oder abbrechen,
// auch nicht aus einem alten Tab, dessen Access-Token noch nicht abgelaufen ist.
// Ohne Test-Anmeldung: echte Token-Prüfung gegen ein JWKS dieser Datei, damit auth.ts die beendete Anmeldung selbst
// erkennt (sessionEnded) – so, wie es im Betrieb an jeder Route unter /v1.0/me/companions geschieht.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
const realm = http.createServer((req, res) => {
  if (req.url?.endsWith("/protocol/openid-connect/certs")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [jwk] }));
  } else res.writeHead(404).end();
});
await new Promise<void>((ok) => realm.listen(0, "127.0.0.1", ok));
const ISS = `http://127.0.0.1:${(realm.address() as AddressInfo).port}/realms/t`;
process.env.OIDC_ISSUER = ISS;
process.env.LOG_LEVEL = "silent";
delete process.env.GRAPH_TRUSTED_CLIENTS;
delete process.env.FERN_MFA_PFLICHT;
process.env.FERN_SITZUNGEN_BENUTZER = "graph-test";
process.env.FERN_ABMELDE_PRUEFUNG_MS = "100";

const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore, kv } = await import("../lib/store.js");
const sessions = await import("../lib/sessions.js");
const { FernRelay, setFernRelay } = await import("../fern/relay.js");
const fk = await import("./fern-kit.js");
setKvStore(new MemoryKv());
setFernRelay(new FernRelay());
// Sitzungsverwaltung "eingerichtet" (sessionEnded prüft sonst nichts); hier wird nur touch gebraucht
sessions.setUserSessions({ touch: async () => undefined } as unknown as InstanceType<typeof sessions.UserSessions>);
const app = await buildApp();
await app.listen({ port: 0, host: "127.0.0.1" });
const BASE = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const strom = new AbortController();
after(async () => {
  strom.abort();
  sessions.setUserSessions(undefined);
  sessions.clearEndedCache();
  setFernRelay(undefined);
  await app.close();
  realm.close();
});

const SUB = "aaaaaaaa-0000-0000-0000-00000000000a";
const SID = "11111111-2222-4333-8444-555555555555";
const sign = (sid: string) =>
  new SignJWT({ sub: SUB, sid, preferred_username: "graph-test", typ: "Bearer", azp: "idiotencloud-web", aud: ["idiotencloud-graph"] })
    .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISS).setIssuedAt().setExpirationTime("5m").sign(privateKey);
const req = (method: "GET" | "POST", url: string, token: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });

test("Nach dem Abmelden: keine Freigabe-Antwort, kein Start, kein Abbruch, kein Schlüssel mehr – der Lauf selbst bleibt", async () => {
  const alt = await sign("anmeldung-1");
  // koppeln und einen Attrappen-Begleiter (ab 1.1) anschliessen
  const code = await req("POST", "/v1.0/me/companions/pairingCodes", alt);
  assert.equal(code.statusCode, 201, code.body);
  const p = await fetch(`${BASE}/companion/v1/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code.json().code, displayName: "pc", platform: "win32" }) });
  const { deviceId, token } = (await p.json()) as { deviceId: string; token: string };
  const D = `/v1.0/me/companions/${deviceId}`;
  const report = (items: unknown[]) => fetch(`${BASE}/companion/v1/report`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ items }) });
  const seen: any[] = [];
  let hello!: () => void;
  const ready = new Promise<void>((ok) => { hello = ok; });
  void (async () => {
    const r = await fetch(`${BASE}/companion/v1/events?version=1.1.0`, { headers: { authorization: `Bearer ${token}` }, signal: strom.signal });
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const f = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(f)?.[1];
        const data = /^data: (.+)$/m.exec(f)?.[1];
        if (ev === "hello") hello();
        if (ev !== "cmd" || !data) continue;
        const cmd = JSON.parse(data);
        seen.push(cmd);
        if (typeof cmd.id === "string") await report([{ kind: "reply", id: cmd.id, ok: true, data: cmd.op === "start" ? { sessionId: SID } : { ok: true } }]);
      }
    }
  })().catch(() => undefined);
  await ready;

  const S = fk.formSig();
  const start = await req("POST", `${D}/runs`, alt, { projectId: "-home-x-p", message: { text: "x" }, sig: S });
  assert.equal(start.statusCode, 201, start.body);
  const run = start.json();
  await report([{ kind: "run", runId: run.id, type: "init", data: { sessionId: SID } }, { kind: "run", runId: run.id, type: "permission", data: { id: "p-abcdefghijkl", tool: "Bash", input: { command: "rm -rf x" } } }]);
  const P = `${D}/runs/${run.id}/permissions/p-abcdefghijkl`;
  assert.equal((await req("GET", `${D}/runs`, alt)).json().value[0].pendingPermissions, 1);

  // ein offener Ereignisstrom dieser Anmeldung (ein Tab, der den Lauf anzeigt)
  const offen = await fetch(`${BASE}${D}/runs/${run.id}/events`, { headers: { authorization: `Bearer ${alt}` }, signal: strom.signal });
  assert.equal(offen.status, 200);
  let stromZu = false;
  const gelesen = (async () => { for await (const _ of offen.body as unknown as AsyncIterable<Uint8Array>) void _; stromZu = true; })().catch(() => undefined);

  // abgemeldet: das Back-Channel-Logout von Keycloak vermerkt die sid dieser Anmeldung
  await kv().put(sessions.ENDED_NS, "sid:anmeldung-1", { at: Math.floor(Date.now() / 1000), anlass: "test" }, 600);
  sessions.clearEndedCache();
  // der offene Strom schliesst von selbst (Prüfung alle FERN_ABMELDE_PRUEFUNG_MS), obwohl der Lauf weiterläuft
  await Promise.race([gelesen, new Promise((r) => setTimeout(r, 3000))]);
  assert.equal(stromZu, true, "Ereignisstrom nach dem Abmelden geschlossen");
  const vorher = seen.length;
  for (const [m, u, b] of [
    ["POST", P, { decision: "allow", sig: S }],
    ["POST", P, { decision: "allowAlways", sig: S }],
    ["POST", `${D}/runs/${run.id}/cancel`, { sig: S }],
    ["POST", `${D}/runs`, { projectId: "-home-x-p", message: { text: "y" }, sig: S }],
    ["POST", `${D}/keys`, { key: "B".repeat(87), name: "x", sig: S }],
    ["POST", `${D}/keys/pending`, { key: "B".repeat(87), name: "x" }],
    ["GET", `${D}/runs`, undefined],
    ["GET", `${D}/runs/${run.id}/events`, undefined],
  ] as const) {
    const r = await req(m, u, alt, b);
    assert.equal(r.statusCode, 401, `${m} ${u}: ${r.body}`);
    assert.match(r.json().error.message, /abgemeldet/, `${m} ${u}`);
  }
  assert.equal(seen.length, vorher, "nichts davon hat den Rechner erreicht");

  // der Lauf läuft weiter (Hintergrundarbeit); die Frage wartet, bis sich die Person neu anmeldet
  const neu = await sign("anmeldung-2");
  const runs = (await req("GET", `${D}/runs`, neu)).json().value;
  assert.deepEqual([runs[0].id, runs[0].state, runs[0].pendingPermissions], [run.id, "running", 1]);
  assert.equal((await req("POST", P, neu, { decision: "deny", sig: S })).statusCode, 204);
  assert.deepEqual([seen.at(-1).op, seen.at(-1).decision], ["permission", "deny"]);
});
