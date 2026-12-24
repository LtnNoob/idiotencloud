import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { buildApp } = await import("../app.js");

test("ohne Token: 401 im Graph-Fehlerformat", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "GET", url: "/v1.0/me" });
  assert.equal(r.statusCode, 401);
  const body = r.json();
  assert.equal(body.error.code, "InvalidAuthenticationToken");
  assert.ok(body.error.innerError["request-id"]);
  assert.match(r.headers["www-authenticate"] as string, /^Bearer/);
  await app.close();
});

test("kaputtes Token: 401", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "GET", url: "/v1.0/me", headers: { authorization: "Bearer abc.def.ghi" } });
  assert.equal(r.statusCode, 401);
  await app.close();
});

test("unbekannter Pfad: 404 im Graph-Fehlerformat", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "GET", url: "/v1.0/gibtsnicht" });
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error.code, "itemNotFound");
  await app.close();
});

test("OpenAPI-Beschreibung enthält /v1.0/me", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "GET", url: "/openapi.json" });
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().paths["/v1.0/me"]);
  await app.close();
});
