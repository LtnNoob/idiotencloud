// Echt: Anwendungszugriff auf Dateien wie bei Microsoft (Vorgabe 03.11.2026) – der App-Test-Client (Files.Read.All, in
// Keycloak vergeben) liest das Laufwerk von graph-test, OHNE dass graph-test an der Graph angemeldet ist (App-Token von
// OpenCloud über das Dienstkonto der Graph). Solange das Dienstkonto in OpenCloud nicht Admin ist, wird übersprungen.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { ME, TAG, api, hasApp, why } from "./helpers.js";

const E = process.env;
const skip = !hasApp() ? "GRAPH_APP_TEST_* fehlt in der dev.env" : !E.GRAPH_INTERNAL_SECRET ? "GRAPH_INTERNAL_SECRET fehlt" : false;
const cleanup: (() => Promise<unknown>)[] = [];
after(async () => { for (const c of cleanup.reverse()) await c().catch(() => undefined); });

test("echt (App): Dateien von graph-test lesen ohne dessen Anmeldung (Liste, Inhalt, delta)", { skip }, async (t) => {
  // keine Sitzung von graph-test in der Graph
  const d = await api("DELETE", "/internal/v1/sessions/me", { headers: { "x-graph-internal-secret": E.GRAPH_INTERNAL_SECRET! } });
  assert.equal(d.status, 204, why(d));
  const s = await api("GET", "/internal/v1/sessions/me", { headers: { "x-graph-internal-secret": E.GRAPH_INTERNAL_SECRET! } });
  assert.equal(s.json.value.length, 0, why(s));

  const children = `/v1.0/users/${ME}/drive/root/children`;
  const probe = await api("GET", children, { token: "app" });
  if (probe.status === 403 && /Admin role/.test(probe.json?.error?.message ?? "")) {
    t.skip("Dienstkonto der Graph ist in OpenCloud noch nicht Admin");
    return;
  }
  assert.equal(probe.status, 200, why(probe));

  const name = `${TAG}-anwendung.txt`;
  const up = await api("PUT", `/v1.0/me/drive/root:/${name}:/content`, { raw: "Anwendung liest\n", headers: { "content-type": "text/plain" } });
  assert.ok(up.status === 201 || up.status === 200, why(up));
  cleanup.push(() => api("DELETE", `/v1.0/me/drive/items/${up.json.id}`));

  const r = await api("GET", children, { token: "app" });
  assert.equal(r.status, 200, why(r));
  assert.ok((r.json.value as { name: string }[]).some((x) => x.name === name), "Testdatei in der Liste der Anwendung");
  const dl = await api("GET", `/v1.0/users/${ME}/drive/items/${up.json.id}/content`, { token: "app" });
  assert.equal(dl.status, 200, why(dl));
  assert.equal(dl.text, "Anwendung liest\n");
  const delta = await api("GET", `/v1.0/users/${ME}/drive/root/delta`, { token: "app" });
  assert.equal(delta.status, 200, why(delta));
  assert.ok(delta.json["@odata.deltaLink"] || delta.json["@odata.nextLink"], "delta liefert einen Folgelink");

  // ohne Schreibrolle kein Schreiben, /drives/{id} bleibt delegiert
  const w = await api("PUT", `/v1.0/users/${ME}/drive/root:/${TAG}-darf-nicht.txt:/content`, { token: "app", raw: "x", headers: { "content-type": "text/plain" } });
  assert.equal(w.status, 403, why(w));
});
