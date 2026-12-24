// Echt: Mailordner, Mail an sich selbst senden, lesen, löschen; fremdes Postfach 403.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, TAG, api, eventually, why } from "./helpers.js";

type Msg = { id: string; subject: string };

async function findIn(folder: string, subject: string): Promise<Msg | undefined> {
  const r = await api("GET", `/v1.0/me/mailFolders/${folder}/messages?$top=50&$select=id,subject`);
  assert.equal(r.status, 200, why(r));
  return (r.json.value as Msg[]).find((m) => m.subject === subject);
}

test("echt: Mailordner", async () => {
  const r = await api("GET", "/v1.0/me/mailFolders");
  assert.equal(r.status, 200, why(r));
  const wk = (r.json.value as { wellKnownName?: string }[]).map((f) => f.wellKnownName);
  assert.ok(wk.includes("inbox"), JSON.stringify(wk));
  const inbox = await api("GET", "/v1.0/me/mailFolders/inbox");
  assert.equal(inbox.status, 200, why(inbox));
});

test("echt: Mail an sich selbst senden, im Posteingang lesen, löschen (auch aus Gesendet)", async () => {
  const subject = `${TAG} Mailtest`;
  const ids: { folder: string; id: string }[] = [];
  try {
    const s = await api("POST", "/v1.0/me/sendMail", {
      body: { message: { subject, body: { contentType: "Text", content: "Echt-Test der IdiotenCloud Graph." }, toRecipients: [{ emailAddress: { address: ME } }] }, saveToSentItems: true },
    });
    assert.equal(s.status, 202, why(s));
    const got = await eventually(() => findIn("inbox", subject), 90_000);
    assert.ok(got, "Mail kam nicht im Posteingang an");
    ids.push({ folder: "inbox", id: got.id });
    const one = await api("GET", `/v1.0/me/messages/${got.id}`);
    assert.equal(one.status, 200, why(one));
    assert.equal(one.json.subject, subject);
    assert.equal(one.json.from.emailAddress.address, ME);
    assert.match(one.json.body.content, /Echt-Test/);
    const sent = await eventually(() => findIn("sentitems", subject), 20_000);
    if (sent) ids.push({ folder: "sentitems", id: sent.id });
  } finally {
    for (const x of ids) {
      const d = await api("DELETE", `/v1.0/me/messages/${x.id}`);
      assert.ok(d.status === 204 || d.status === 404, why(d));
    }
  }
  // gelöschte Nachrichten liegen bei Graph in "Gelöschte Elemente" – dort ebenfalls entfernen
  const trash = await api("GET", "/v1.0/me/mailFolders/deleteditems/messages?$top=50&$select=id,subject");
  if (trash.status === 200) for (const m of trash.json.value as Msg[]) if (m.subject === subject) await api("DELETE", `/v1.0/me/mailFolders/deleteditems/messages/${m.id}`);
});

test("echt: fremdes Postfach -> 403 ErrorAccessDenied", async () => {
  for (const p of ["/v1.0/users/jemand-anderes@wolke.example/messages", "/v1.0/users/jemand-anderes@wolke.example/events"]) {
    const r = await api("GET", p);
    assert.equal(r.status, 403, why(r));
    assert.equal(r.json.error.code, "ErrorAccessDenied");
  }
  const self = await api("GET", `/v1.0/users/${ME}/mailFolders/inbox`);
  assert.equal(self.status, 200, why(self));
});
