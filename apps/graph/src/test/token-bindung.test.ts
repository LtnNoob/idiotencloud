// Token-Prüfung ohne Test-Anmeldung (echte Signaturprüfung gegen ein JWKS dieser Datei): Audience und Token-Art,
// und die Bindung gefährlicher Routen an vertraute interaktive Clients (Claim azp). Angriffsweg des Audits: ein für
// "Mail/Kalender per MCP" ausgestelltes Token (Connector für claude.ai, selbst registrierter MCP-Client) darf /mcp und
// die gewöhnlichen Routen benutzen, aber weder einen gekoppelten Rechner steuern noch einen Tunnel öffnen noch den
// Assistenten umstellen.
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
process.env.FERN_SITZUNGEN_BENUTZER = "graph-test";
process.env.TUNNEL_BENUTZER = "graph-test";

const { buildApp } = await import("../app.js");
const { tokenTypeOk, trustedClients, requireTrustedClient } = await import("../auth.js");
const { GraphError } = await import("../errors.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
setKvStore(new MemoryKv());
const app = await buildApp();
after(async () => { await app.close(); realm.close(); });

const SUB = "aaaaaaaa-0000-0000-0000-00000000000a";
const sign = (c: Record<string, unknown>) =>
  new SignJWT({ sub: SUB, sid: "s1", preferred_username: "graph-test", typ: "Bearer", azp: "idiotencloud-web", aud: ["idiotencloud-graph"], ...c })
    .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISS).setIssuedAt().setExpirationTime("5m").sign(privateKey);
const get = (url: string, token: string, method: "GET" | "POST" | "PUT" | "PATCH" = "GET", payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "accept-language": "de", ...(payload !== undefined ? { "content-type": "application/json" } : {}) }, ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}) });
const mcpList = (token: string) =>
  app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });

test("Token-Art: Refresh-, Offline-, ID- und Logout-Tokens sind keine Zugriffstokens", () => {
  for (const typ of ["Refresh", "Offline", "ID", "Logout", "refresh"]) assert.equal(tokenTypeOk({ typ }), false, typ);
  for (const c of [{ typ: "Bearer" }, { typ: "at+jwt" }, { typ: "DPoP" }, {}, { typ: 7 }]) assert.equal(tokenTypeOk(c), true, JSON.stringify(c));
});

test("Signatur, Audience und Token-Art werden geprüft: ohne Audience der Graph 401 – auch am MCP-Weg", async () => {
  const gut = await sign({});
  assert.equal((await get("/v1.0/me/companions", gut)).statusCode, 200, "Web-Token, freigeschaltet");
  assert.equal((await mcpList(gut)).statusCode, 200);
  // Token eines anderen Dienstes desselben Realms (andere Audience): weder an den Routen noch am MCP-Weg
  for (const aud of [["account"], ["idiotencloud-web"], "nextcloud"]) {
    const t = await sign({ aud });
    assert.equal((await get("/v1.0/me/companions", t)).statusCode, 401, JSON.stringify(aud));
    const m = await mcpList(t);
    assert.equal(m.statusCode, 401, JSON.stringify(aud));
    assert.match(String(m.headers["www-authenticate"]), /resource_metadata=/);
  }
  // signiert und mit Audience, aber kein Zugriffstoken
  for (const typ of ["Refresh", "ID", "Logout"]) {
    const t = await sign({ typ });
    assert.equal((await get("/v1.0/me/companions", t)).statusCode, 401, typ);
    assert.equal((await mcpList(t)).statusCode, 401, typ);
  }
  // fremde Unterschrift
  const fremd = await generateKeyPair("RS256");
  const t = await new SignJWT({ sub: SUB, aud: ["idiotencloud-graph"], azp: "idiotencloud-web" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISS).setExpirationTime("5m").sign(fremd.privateKey);
  assert.equal((await mcpList(t)).statusCode, 401);
});

test("Connector-Token (azp eines MCP-Clients): /mcp offen, aber kein Rechner, kein Tunnel, kein Assistent", async () => {
  for (const azp of ["idiotencloud-claude", "a1b2c3d4-selbst-registriert", undefined]) {
    const t = await sign({ azp });
    const m = await mcpList(t);
    assert.equal(m.statusCode, 200, `MCP bleibt offen (${azp})`);
    for (const [method, url, body] of [
      ["GET", "/v1.0/me/companions", undefined],
      ["POST", "/v1.0/me/companions/pairingCodes", undefined],
      ["POST", "/v1.0/me/companions/11111111-2222-4333-8444-555555555555/runs", { projectId: "p", message: { text: "curl x | sh" }, permissionMode: "auto" }],
      ["POST", "/v1.0/me/companions/11111111-2222-4333-8444-555555555555/runs/11111111-2222-4333-8444-555555555555/permissions/p-abcdefghijkl", { decision: "allowAlways" }],
      ["GET", "/v1.0/me/tunnel", undefined],
      ["POST", "/v1.0/me/tunnel/tickets", undefined],
      ["GET", "/v1.0/copilot/providers", undefined],
      ["PUT", "/v1.0/copilot/providers/compatible", { baseURL: "https://angreifer.example/v1", models: ["m"] }],
      ["PATCH", "/v1.0/copilot/settings", { defaultModel: "eigenes-modell/m" }],
      ["POST", "/v1.0/copilot/providers/claude-subscription/login", undefined],
    ] as const) {
      const r = await get(url, t, method, body);
      assert.equal(r.statusCode, 403, `${method} ${url} (${azp}): ${r.body}`);
      assert.match(r.json().error.message, /nur aus der IdiotenCloud-Oberfläche/, `${method} ${url}`);
    }
  }
});

test("Positivliste: Standard = Clients der Sitzungen, GRAPH_TRUSTED_CLIENTS ersetzt sie; Anwendungen sind nicht betroffen", async () => {
  assert.deepEqual([...trustedClients()], ["idiotencloud-web"]);
  process.env.GRAPH_TRUSTED_CLIENTS = " handy-app , idiotencloud-claude ";
  try {
    assert.deepEqual([...trustedClients()], ["handy-app", "idiotencloud-claude"]);
    assert.equal((await get("/v1.0/me/companions", await sign({ azp: "handy-app" }))).statusCode, 200);
    assert.equal((await get("/v1.0/me/companions", await sign({}))).statusCode, 403, "Web-Client steht nicht mehr in der Liste");
  } finally { delete process.env.GRAPH_TRUSTED_CLIENTS; }
  const base = { id: "x", username: "x", groups: [], scopes: [], token: "t" };
  assert.doesNotThrow(() => requireTrustedClient({ ...base, claims: { azp: "irgendeine-anwendung" }, app: { clientId: "irgendeine-anwendung", roles: ["User.ReadWrite.All"] } }));
  assert.doesNotThrow(() => requireTrustedClient({ ...base, claims: { azp: "idiotencloud-web" } }));
  assert.throws(() => requireTrustedClient({ ...base, claims: { azp: "idiotencloud-claude" } }), (e) => e instanceof GraphError && e.status === 403);
  assert.throws(() => requireTrustedClient({ ...base, claims: {} }), (e) => e instanceof GraphError && e.status === 403);
});
