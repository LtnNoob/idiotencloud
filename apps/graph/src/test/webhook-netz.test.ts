// Netzschutz für Webhooks (Pentest 13.12.2026, F-16): webhookFetch verbindet nie zu privaten/lokalen Zielen,
// ausser der Host steht in WEBHOOK_ALLOW_HOSTS; keine Umleitungen; Antwort begrenzt.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { webhookFetch, webhookHostProblem, webhookLookup } from "../lib/netguard.js";

test("webhookHostProblem: IP-Literale, interne Namen, Anmeldedaten", () => {
  for (const u of ["https://10.0.0.1/x", "https://172.16.1.1/x", "https://192.168.220.40/x", "https://100.64.0.1/x", "https://127.0.0.1/x", "https://0.0.0.0/x",
    "https://169.254.169.254/x", "https://[::1]/x", "https://[fd00::5]/x", "https://[fe80::1]/x", "https://[::ffff:10.0.0.1]/x",
    "https://localhost/x", "https://a.localhost/x", "https://nas.local/x", "https://dc.homelab.internal/x", "https://keycloak/x", "https://u:p@hook.example/x", "kaputt"])
    assert.ok(webhookHostProblem(u), u);
  for (const u of ["https://hook.example/n", "https://8.8.8.8/x", "https://[2606:4700::1111]/x", "https://webhook.site/abc"])
    assert.equal(webhookHostProblem(u), undefined, u);
});

test("webhookFetch: gesperrte Ziele ohne Verbindungsversuch abgelehnt", async () => {
  let hits = 0;
  const srv = http.createServer((_q, s) => { hits++; s.end("ok"); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  try {
    for (const u of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, "https://10.0.0.1/", "https://169.254.169.254/latest/meta-data", "https://[::1]/"])
      await assert.rejects(webhookFetch(u, { method: "POST", body: "x", signal: AbortSignal.timeout(2000) }), /webhook netz gesperrt/, u);
    await assert.rejects(webhookFetch("file:///etc/passwd"), /Schema/);
    assert.equal(hits, 0);
  } finally { srv.close(); }
});

test("webhookLookup: interner Name gesperrt, Ausnahmeliste hebt die Sperre auf", async () => {
  const run = (h: string) => new Promise<string>((res, rej) => webhookLookup(h, {}, (e, a) => (e ? rej(e) : res(String(a)))));
  await assert.rejects(run("localhost"), /interner Name/);
  process.env.WEBHOOK_ALLOW_HOSTS = "localhost";
  try { assert.match(await run("localhost"), /^(127\.0\.0\.1|::1)$/); } finally { delete process.env.WEBHOOK_ALLOW_HOSTS; }
});

test("webhookFetch mit Ausnahme: Zustellung, Status, keine Umleitung, Antwort höchstens 64 KB", async () => {
  const got: string[] = [];
  const srv = http.createServer((q, s) => {
    let b = "";
    q.on("data", (c) => { b += c; });
    q.on("end", () => {
      got.push(`${q.method} ${q.url} ${q.headers["content-type"]} ${b}`);
      if (q.url === "/weiter") { s.writeHead(302, { location: "http://10.0.0.1/" }); return s.end(); }
      if (q.url === "/gross") return s.end("a".repeat(200_000));
      if (q.url === "/leer") { s.writeHead(202); return s.end(); }
      s.end(new URL(q.url!, "http://x").searchParams.get("validationToken") ?? "");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  process.env.WEBHOOK_ALLOW_HOSTS = "127.0.0.1";
  try {
    let r = await webhookFetch(`${base}/n?validationToken=abc`, { method: "POST", headers: { "content-type": "text/plain" } });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "abc");
    r = await webhookFetch(`${base}/leer`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"value":[]}' });
    assert.equal(r.status, 202);
    assert.equal(got.at(-1), 'POST /leer application/json {"value":[]}');
    r = await webhookFetch(`${base}/weiter`, { method: "POST" });
    assert.equal(r.status, 302, "Umleitung wird nicht verfolgt");
    r = await webhookFetch(`${base}/gross`);
    assert.ok((await r.text()).length <= 64 * 1024);
  } finally { delete process.env.WEBHOOK_ALLOW_HOSTS; srv.close(); }
});
