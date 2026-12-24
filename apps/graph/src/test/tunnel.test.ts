// Tunnel-Relais (tunnel/): nur freigeschaltete Benutzer, keine Anwendungen, Ticket einmalig und befristet, nur erlaubte
// Origin, Pförtner nur mit Token (hier nur als Hash bekannt), Datagramme laufen in beide Richtungen und bleiben je
// Kanal getrennt, zu große Rahmen beenden den Kanal, Grenze je Person, nichts Geheimes im Log.
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { WsConn } = await import("../lib/ws.js");
const { setTunnelLog } = await import("../tunnel/routes.js");
const { tunnelRelay } = await import("../tunnel/relay.js");
const { tunnelConfig } = await import("../tunnel/config.js");

kit.installAuth();
const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
setTunnelLog((msg, extra) => { logs.push({ msg, extra }); });
const app = await buildApp();
await app.listen({ port: 0, host: "127.0.0.1" });
const port = (app.server.address() as { port: number }).port;
const ORIGIN = "https://wolke.example";
const TOR_TOKEN = "tor_" + randomBytes(32).toString("base64url");
const TOR_OEFFENTLICH = randomBytes(32).toString("hex");

const tok = (sub: string, extra: Record<string, unknown> = {}) =>
  kit.jwt({ sub, sid: `s-${sub}`, azp: "idiotencloud-web", preferred_username: sub === kit.A ? "graph-test" : "anna", email: "x@wolke.example", exp: Math.floor(Date.now() / 1000) + 600, ...extra });
const A = tok(kit.A);
const B = tok(kit.B);

const req = (method: "GET" | "POST", url: string, token: string) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de" } });

type Ws = InstanceType<typeof WsConn>;
const offen: Ws[] = [];

beforeEach(() => {
  setKvStore(new MemoryKv());
  logs.length = 0;
  process.env.TUNNEL_BENUTZER = "graph-test";
  process.env.TUNNEL_TOR_TOKEN_SHA256 = createHash("sha256").update(TOR_TOKEN, "utf8").digest("hex");
  process.env.TUNNEL_TOR_OEFFENTLICH = TOR_OEFFENTLICH;
  delete process.env.TUNNEL_ORIGINS;
  delete process.env.TUNNEL_MFA_PFLICHT;
});
afterEach(async () => {
  for (const w of offen.splice(0)) w.close();
  await new Promise((r) => setTimeout(r, 30));
});
after(async () => { await app.close(); });

/** WebSocket-Verbindung aufbauen; status 101 = offen, sonst die HTTP-Ablehnung */
function verbinden(path: string, headers: Record<string, string> = {}): Promise<{ status: number; ws?: Ws }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers } });
    r.on("upgrade", (_res, sock, head) => {
      const ws = new WsConn(sock, { maxPayload: 8192, mask: true }, head);
      offen.push(ws);
      resolve({ status: 101, ws });
    });
    r.on("response", (res) => { res.resume(); resolve({ status: res.statusCode ?? 0 }); });
    r.on("error", reject);
    r.end();
  });
}
const naechste = (ws: Ws, ms = 2000) => new Promise<Buffer | undefined>((res) => {
  const t = setTimeout(() => res(undefined), ms);
  ws.onMessage = (b) => { clearTimeout(t); res(b); };
});
const geschlossen = (ws: Ws, ms = 2000) => new Promise<boolean>((res) => {
  if (!ws.open) return res(true);
  const t = setTimeout(() => res(false), ms);
  ws.onClose = () => { clearTimeout(t); res(true); };
});
async function ticket(token = A): Promise<string> {
  const r = await req("POST", "/v1.0/me/tunnel/tickets", token);
  assert.equal(r.statusCode, 201, r.body);
  assert.equal(r.json().gatePublicKey, TOR_OEFFENTLICH, "jedes Ticket nennt den öffentlichen Schlüssel des Pförtners");
  return r.json().ticket as string;
}
const klient = async (t?: string) => verbinden(`/tunnel/v1/klient?ticket=${t ?? (await ticket())}`, { Origin: ORIGIN });
const tor = (token = TOR_TOKEN) => verbinden("/tunnel/v1/tor", { Authorization: `Bearer ${token}` });
const warte = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("nur freigeschaltete Benutzer bekommen Status und Ticket; Anwendungen nie", async () => {
  assert.equal((await req("GET", "/v1.0/me/tunnel", B)).statusCode, 403);
  assert.equal((await req("POST", "/v1.0/me/tunnel/tickets", B)).statusCode, 403);
  assert.equal((await req("POST", "/v1.0/me/tunnel/tickets", "app:User.ReadWrite.All,Mail.ReadWrite")).statusCode, 403);
  assert.equal((await req("GET", "/v1.0/me/tunnel", "app:User.Read.All")).statusCode, 403);
  const s = await req("GET", "/v1.0/me/tunnel", A);
  assert.equal(s.statusCode, 200);
  assert.deepEqual(s.json(), { gateOnline: false, channels: 0 });
  process.env.TUNNEL_BENUTZER = "";
  assert.equal((await req("POST", "/v1.0/me/tunnel/tickets", A)).statusCode, 403, "leere Liste = Funktion aus");
});

// Nachfrage beim Cloud-PC: Mit TUNNEL_MFA_PFLICHT gibt es Status und Ticket nur, wenn das Token den bestandenen Einmalcode
// vermerkt (amr, Keycloak-Scope "cloudpc"). Der eigene Fehlercode sagt der Oberfläche, dass sie die Nachfrage starten soll.
test("mit MFA-Pflicht nur mit Vermerk des Einmalcodes im Token; sonst strongAuthenticationRequired", async () => {
  process.env.TUNNEL_MFA_PFLICHT = "1";
  for (const extra of [{}, { acr: "1" }, { amr: [] }, { amr: ["pwd"] }]) {
    const r = await req("GET", "/v1.0/me/tunnel", tok(kit.A, extra));
    assert.equal(r.statusCode, 403, JSON.stringify(extra));
    assert.equal(r.json().error.code, "strongAuthenticationRequired");
  }
  assert.equal((await req("POST", "/v1.0/me/tunnel/tickets", tok(kit.A, { amr: ["pwd"] }))).statusCode, 403);
  assert.equal((await req("GET", "/v1.0/me/tunnel", tok(kit.A, { amr: ["otp"] }))).statusCode, 200);
  // wer gar nicht freigeschaltet ist, bekommt weiter die gewöhnliche Ablehnung und keinen Hinweis auf die Nachfrage
  assert.equal((await req("GET", "/v1.0/me/tunnel", tok(kit.B, { amr: ["otp"] }))).json().error.code, "ErrorAccessDenied");
  delete process.env.TUNNEL_MFA_PFLICHT;
});

// Ohne eigenes Ticket geprüft (die Datei darf je Minute nur wenige ziehen): die Einstellung, aus der das Ticket den
// Schlüssel des Pförtners nimmt. Dass er in jedem Ticket steht, prüft die Hilfsfunktion ticket() mit.
test("der öffentliche Schlüssel des Pförtners gilt nur, wenn er hinterlegt und gültig ist", () => {
  delete process.env.TUNNEL_TOR_OEFFENTLICH;
  assert.equal(tunnelConfig.torOeffentlich, "");
  process.env.TUNNEL_TOR_OEFFENTLICH = "kein schluessel";
  assert.equal(tunnelConfig.torOeffentlich, "");
  process.env.TUNNEL_TOR_OEFFENTLICH = " " + "AB".repeat(32) + " ";
  assert.equal(tunnelConfig.torOeffentlich, "ab".repeat(32));
  delete process.env.TUNNEL_TOR_OEFFENTLICH;
});

test("Ticket gilt genau einmal, falsche oder fehlende Origin und fehlendes Ticket werden abgelehnt", async () => {
  const t = await ticket();
  assert.equal((await verbinden(`/tunnel/v1/klient?ticket=${t}`, { Origin: "https://boese.example" })).status, 403);
  assert.equal((await verbinden(`/tunnel/v1/klient?ticket=${t}`)).status, 403, "ohne Origin");
  assert.equal((await klient(t)).status, 101);
  assert.equal((await klient(t)).status, 401, "zweite Benutzung");
  assert.equal((await verbinden("/tunnel/v1/klient", { Origin: ORIGIN })).status, 401);
  assert.equal((await klient(randomBytes(32).toString("base64url"))).status, 401, "erfundenes Ticket");
});

test("Ticket verfällt, wenn die Person inzwischen nicht mehr freigeschaltet ist", async () => {
  const t = await ticket();
  process.env.TUNNEL_BENUTZER = "jemand-anders";
  assert.equal((await klient(t)).status, 401);
});

test("Pförtner kommt nur mit dem richtigen Token herein; ein neuer ersetzt den alten", async () => {
  assert.equal((await tor("tor_" + randomBytes(32).toString("base64url"))).status, 401);
  assert.equal((await verbinden("/tunnel/v1/tor")).status, 401);
  process.env.TUNNEL_TOR_TOKEN_SHA256 = "";
  assert.equal((await tor()).status, 401, "ohne hinterlegten Hash kommt niemand herein");
  process.env.TUNNEL_TOR_TOKEN_SHA256 = createHash("sha256").update(TOR_TOKEN, "utf8").digest("hex");
  const a = await tor();
  assert.equal(a.status, 101);
  await warte(30);
  assert.equal((await req("GET", "/v1.0/me/tunnel", A)).json().gateOnline, true);
  const b = await tor();
  assert.equal(b.status, 101);
  assert.equal(await geschlossen(a.ws!), true, "alter Pförtner wird getrennt");
  await warte(30);
  assert.equal(tunnelRelay()!.torOnline, true);
});

test("Datagramme laufen in beide Richtungen und bleiben je Kanal getrennt", async () => {
  const t = (await tor()).ws!;
  const k1 = (await klient()).ws!;
  const k2 = (await klient()).ws!;
  await warte(30);
  let p = naechste(t);
  k1.send(Buffer.from("von eins"));
  const f1 = (await p)!;
  assert.equal(f1.subarray(8).toString(), "von eins");
  p = naechste(t);
  k2.send(Buffer.from("von zwei"));
  const f2 = (await p)!;
  assert.equal(f2.subarray(8).toString(), "von zwei");
  assert.notEqual(f1.toString("hex", 0, 8), f2.toString("hex", 0, 8), "jeder Browser hat seinen eigenen Kanal");
  const an1 = naechste(k1);
  const an2 = naechste(k2, 300);
  t.send(Buffer.concat([f1.subarray(0, 8), Buffer.from("antwort an eins")]));
  assert.equal((await an1)!.toString(), "antwort an eins");
  assert.equal(await an2, undefined, "der andere Kanal bekommt nichts");
  // unbekannter Kanal: verworfen, nichts bricht
  t.send(Buffer.concat([randomBytes(8), Buffer.from("ins leere")]));
  await warte(50);
  assert.equal(t.open && k1.open && k2.open, true);
  assert.equal((await req("GET", "/v1.0/me/tunnel", A)).json().channels, 2);
});

test("zu große Rahmen beenden den Kanal; ohne Pförtner wird verworfen", async () => {
  const k = (await klient()).ws!;
  k.send(Buffer.alloc(100, 1)); // kein Pförtner da: verworfen, Kanal bleibt
  await warte(50);
  assert.equal(k.open, true);
  k.send(Buffer.alloc(3000, 1));
  assert.equal(await geschlossen(k), true);
});

test("höchstens drei Kanäle je Person", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await klient()).status, 101);
  assert.equal((await klient()).status, 429);
});

test("im Log stehen weder Ticket noch Token noch ganze Kanal-Kennungen", async () => {
  const t = await ticket();
  const g = (await tor()).ws!;
  const k = (await klient(t)).ws!;
  const p = naechste(g);
  k.send(Buffer.from("x"));
  const kanal = (await p)!.toString("hex", 0, 8);
  k.close();
  await warte(50);
  const text = JSON.stringify(logs);
  assert.ok(logs.some((l) => l.msg === "tunnel kanal offen") && logs.some((l) => l.msg === "tunnel kanal zu") && logs.some((l) => l.msg === "tunnel tor verbunden"));
  assert.ok(!text.includes(t) && !text.includes(TOR_TOKEN) && !text.includes(kanal));
});

test("Client-Bindung: mit dem Token eines MCP-Clients (Connector) gibt es weder Status noch Ticket", async () => {
  for (const azp of ["idiotencloud-claude", "selbst-registriert-4711", undefined]) {
    const t = tok(kit.A, { azp });
    for (const [m, u] of [["GET", "/v1.0/me/tunnel"], ["POST", "/v1.0/me/tunnel/tickets"]] as const) {
      const r = await req(m, u, t);
      assert.equal(r.statusCode, 403, `${m} ${u} (${azp})`);
      assert.match(r.json().error.message, /nur aus der IdiotenCloud-Oberfläche/);
    }
  }
  assert.ok(logs.some((l) => l.msg === "tunnel abgelehnt" && l.extra?.grund === "client nicht vertraut"));
  assert.ok(!logs.some((l) => l.msg === "tunnel ticket"));
});

// Audit: TunnelRelay.trennen() hing an nichts – ein offener Kanal ins LAN überlebte Abmelden und Sperre.
// Eigener Benutzer (anna): die Tickets von graph-test sind in dieser Datei je Minute schon verbraucht.
test("Abmelden/Sperre beendet die offenen Kanäle dieser Anmeldung; Kanäle einer anderen Anmeldung bleiben", async () => {
  process.env.TUNNEL_BENUTZER = "graph-test,anna";
  const { setUserSessions } = await import("../lib/sessions.js");
  const realm = kit.fakeRealm();
  const sessions = kit.installSessions(realm);
  try {
    const d1 = realm.login(kit.B);
    const d2 = realm.login(kit.B);
    for (const d of [d1, d2]) await sessions.register(kit.callerOf(d.access), d.refresh);
    const k1 = (await klient(await ticket(d1.access))).ws!;
    const k2 = (await klient(await ticket(d2.access))).ws!;
    await warte(30);
    assert.equal(tunnelRelay()!.kanaeleVon(kit.B), 2);
    await sessions.signOut(kit.B, d1.sid, "abmelden");
    assert.equal(await geschlossen(k1), true, "Kanal der abgemeldeten Anmeldung ist zu");
    await warte(30);
    assert.equal(k2.open, true, "die andere Anmeldung arbeitet weiter");
    assert.equal(tunnelRelay()!.kanaeleVon(kit.B), 1);
    assert.ok(logs.some((l) => l.msg === "tunnel kanal getrennt" && l.extra?.anlass === "abmelden"));
    // von Keycloak beendet (Back-Channel-Logout nach Sperre oder Ablauf)
    await sessions.signOut(kit.B, d2.sid, "back-channel-logout");
    assert.equal(await geschlossen(k2), true);
    await warte(30);
    assert.equal(tunnelRelay()!.kanaeleVon(kit.B), 0);
  } finally { setUserSessions(undefined); }
});
