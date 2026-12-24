// Echt: Anwendungszugriff (client_credentials des App-Test-Clients mit Lese-Rollen, ohne Mail.Send).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, api, hasApp, why } from "./helpers.js";

const skip = !hasApp() && "GRAPH_APP_TEST_* fehlt in der dev.env";

test("echt (App): Mails des Testpostfachs lesen", { skip }, async () => {
  const r = await api("GET", `/v1.0/users/${ME}/messages?$top=5`, { token: "app" });
  assert.equal(r.status, 200, why(r));
  assert.ok(Array.isArray(r.json.value));
  const f = await api("GET", `/v1.0/users/${ME}/mailFolders`, { token: "app" });
  assert.equal(f.status, 200, why(f));
});

test("echt (App): Kalender des Testpostfachs lesen, Benutzer lesen", { skip }, async () => {
  const r = await api("GET", `/v1.0/users/${ME}/calendars`, { token: "app" });
  assert.equal(r.status, 200, why(r));
  const u = await api("GET", "/v1.0/users?$top=5", { token: "app" });
  assert.equal(u.status, 200, why(u));
});

test("echt (App): /me ist 400, ohne Mail.Send kein Senden (403), Dateien über App-Token (kein 501)", { skip }, async () => {
  const me = await api("GET", "/v1.0/me", { token: "app" });
  assert.equal(me.status, 400, why(me));
  assert.equal(me.json.error.code, "BadRequest");
  const send = await api("POST", `/v1.0/users/${ME}/sendMail`, { token: "app", body: { message: { subject: "darf nicht", toRecipients: [{ emailAddress: { address: ME } }] } } });
  assert.equal(send.status, 403, why(send));
  assert.equal(send.json.error.code, "ErrorAccessDenied");
  const w = await api("POST", `/v1.0/users/${ME}/events`, { token: "app", body: { subject: "darf nicht" } });
  assert.equal(w.status, 403, why(w));
  // 200; solange das Dienstkonto in OpenCloud nicht Admin ist, verständlich 403 (k-anwendung-dateien prüft gezielt)
  const files = await api("GET", `/v1.0/users/${ME}/drive`, { token: "app" });
  assert.ok(files.status === 200 || (files.status === 403 && files.json.error.code === "accessDenied" && /Admin role/.test(files.json.error.message)), why(files));
  const nobody = await api("GET", "/v1.0/users/gibt-es-nicht-igraph@wolke.example/messages", { token: "app" });
  assert.equal(nobody.status, 404, why(nobody));
  assert.equal(nobody.json.error.code, "ErrorInvalidUser");
});
