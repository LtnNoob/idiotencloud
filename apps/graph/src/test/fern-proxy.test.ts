// Meine Sitzungen hinter Tunnel/WAF: die Zähler der Kopplung (fern/routes.ts, je req.ip) sehen mit gesetztem
// TRUST_PROXY die echte Adresse aus X-Forwarded-For – und nur dann. Ohne das teilen sich alle die Adresse des Proxys:
// zehn falsche Codes von irgendwem drosseln dann jeden. Eigene Datei, weil TRUST_PROXY beim Laden der Konfiguration
// gelesen wird (vor dem Import der App setzen).
import { test, after } from "node:test";
import assert from "node:assert/strict";

const PROXY = "10.20.30.10";
process.env.TRUST_PROXY = `${PROXY}, 10.0.0.0/8`;

const kit = await import("./assistent-kit.js");
const { buildApp } = await import("../app.js");
const { MemoryKv, setKvStore } = await import("../lib/store.js");
const { setFernLog, setPairDelayMs } = await import("../fern/routes.js");

kit.installAuth();
setKvStore(new MemoryKv());
const logs: { msg: string; extra?: Record<string, unknown> }[] = [];
setFernLog((msg, extra) => { logs.push({ msg, extra }); });
setPairDelayMs(1);
const app = await buildApp();
after(async () => { setPairDelayMs(undefined); await app.close(); });

/** falscher Kopplungscode: vom Proxy (mit X-Forwarded-For) oder von einer fremden Gegenstelle, die den Kopf nur behauptet */
const falsch = (remoteAddress: string, xff?: string) =>
  app.inject({ method: "POST", url: "/companion/v1/pair", remoteAddress, headers: { "content-type": "application/json", ...(xff ? { "x-forwarded-for": xff } : {}) }, payload: JSON.stringify({ code: "ZZZZZ-ZZZZZ" }) });

test("Kopplung hinter dem Proxy: Fehlversuche zählen je echter Adresse (TRUST_PROXY), nicht je Proxy; fremde Gegenstellen können keine Adresse vortäuschen", async () => {
  // Angreifer 203.0.113.5 probiert Codes durch den Tunnel
  let r = await falsch(PROXY, "203.0.113.5");
  assert.equal(r.statusCode, 400);
  for (let i = 0; i < 10; i++) r = await falsch(PROXY, "203.0.113.5");
  assert.equal(r.statusCode, 429, "elfter Fehlversuch derselben Adresse: gedrosselt");
  assert.ok(Number(r.headers["retry-after"]) > 0);
  // jemand anderes hinter demselben Proxy ist davon nicht betroffen
  assert.equal((await falsch(PROXY, "198.51.100.7")).statusCode, 400);
  // das Protokoll nennt die echte Adresse, nie die des Proxys
  const ips = new Set(logs.filter((l) => l.msg === "fern abgelehnt").map((l) => l.extra?.ip));
  assert.deepEqual([...ips].sort(), ["198.51.100.7", "203.0.113.5"]);
  assert.ok(logs.some((l) => l.extra?.grund === "kopplung gedrosselt" && l.extra?.ip === "203.0.113.5"));
  // eine Gegenstelle, die kein benannter Proxy ist, zählt mit ihrer eigenen Adresse – ihr Kopf gilt nicht:
  // sie kann weder der Drosselung entgehen (wechselnde Köpfe) noch sie einem anderen anhängen
  for (let i = 0; i < 11; i++) r = await falsch("192.0.2.66", `198.51.100.${100 + i}`);
  assert.equal(r.statusCode, 429, "wechselnde X-Forwarded-For-Werte helfen nicht");
  assert.ok(logs.some((l) => l.extra?.grund === "kopplung gedrosselt" && l.extra?.ip === "192.0.2.66"));
  assert.equal((await falsch(PROXY, "198.51.100.105")).statusCode, 400, "die vorgetäuschte Adresse ist nicht gedrosselt");
});
