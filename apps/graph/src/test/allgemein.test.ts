import { test } from "node:test";
import assert from "node:assert/strict";

process.env.OIDC_ISSUER ??= "https://auth.wolke.example/realms/idiotencloud";
const { buildApp } = await import("../app.js");

test("$batch: Antworten je id, dependsOn mit fehlgeschlagener Abhängigkeit -> 424", async () => {
  const app = await buildApp();
  const r = await app.inject({
    method: "POST", url: "/v1.0/$batch",
    payload: { requests: [
      { id: "1", method: "GET", url: "/me" },
      { id: "2", method: "GET", url: "/me", dependsOn: ["1"] },
      { id: "3", method: "GET", url: "/gibtsnicht" },
    ] },
  });
  assert.equal(r.statusCode, 200);
  const res = Object.fromEntries(r.json().responses.map((x: { id: string; status: number }) => [x.id, x.status]));
  assert.deepEqual(res, { "1": 401, "2": 424, "3": 404 });
  await app.close();
});

test("$batch: mehr als 20 Anfragen -> 400", async () => {
  const app = await buildApp();
  const requests = Array.from({ length: 21 }, (_, i) => ({ id: String(i), method: "GET", url: "/me" }));
  const r = await app.inject({ method: "POST", url: "/v1.0/$batch", payload: { requests } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error.code, "invalidRequest");
  await app.close();
});

test("$batch: unbekannte Abhängigkeit -> 400", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "POST", url: "/v1.0/$batch", payload: { requests: [{ id: "a", method: "GET", url: "/me", dependsOn: ["x"] }] } });
  assert.equal(r.statusCode, 400);
  await app.close();
});

test("search/query ohne Token -> 401", async () => {
  const app = await buildApp();
  const r = await app.inject({ method: "POST", url: "/v1.0/search/query", payload: { requests: [{ entityTypes: ["message"], query: { queryString: "x" } }] } });
  assert.equal(r.statusCode, 401);
  await app.close();
});

test("Drosselung: 429 mit Retry-After", async () => {
  const alt = process.env.THROTTLE_PER_MINUTE;
  process.env.THROTTLE_PER_MINUTE = "2";
  const app = await buildApp();
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: "GET", url: "/v1.0/me" })).statusCode);
  const last = await app.inject({ method: "GET", url: "/v1.0/me" });
  assert.equal(last.statusCode, 429);
  assert.ok(Number(last.headers["retry-after"]) >= 1);
  assert.equal(last.json().error.code, "TooManyRequests");
  if (alt === undefined) delete process.env.THROTTLE_PER_MINUTE; else process.env.THROTTLE_PER_MINUTE = alt;
  await app.close();
});
