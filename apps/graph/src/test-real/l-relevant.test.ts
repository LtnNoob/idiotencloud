// Echt: Relevant/Sonstige am echten Postfach (Dovecot): Einordnung mit Grund, Umstellen per IMAP-Schlüsselwort,
// $filter über den Posteingang, Absender-Regel im KvStore (MSSQL). Mails nur an sich selbst.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, TAG, api, eventually, why } from "./helpers.js";

type Msg = { id: string; subject: string; inferenceClassification?: string; "@idiotencloud.inferenceReason"?: string };

async function inInbox(subject: string, filter = ""): Promise<Msg | undefined> {
  const r = await api("GET", `/v1.0/me/mailFolders/inbox/messages?$top=50${filter ? `&$filter=${encodeURIComponent(filter)}` : ""}`);
  assert.equal(r.status, 200, why(r));
  return (r.json.value as Msg[]).find((m) => m.subject === subject);
}

test("echt: Relevant/Sonstige – eigene Mail relevant (self), umstellen, $filter, Absender-Regel anlegen/ändern/löschen", async () => {
  const subject = `${TAG} Relevant`;
  const cleanup: string[] = [];
  let overrideId: string | undefined;
  try {
    const s = await api("POST", "/v1.0/me/sendMail", { body: { message: { subject, body: { contentType: "Text", content: "Relevant-Test" }, toRecipients: [{ emailAddress: { address: ME } }] }, saveToSentItems: false } });
    assert.equal(s.status, 202, why(s));
    const got = await eventually(() => inInbox(subject), 90_000);
    assert.ok(got, "Mail kam nicht im Posteingang an");
    cleanup.push(got.id);
    assert.equal(got.inferenceClassification, "focused");
    assert.equal(got["@idiotencloud.inferenceReason"], "self");
    assert.ok(await inInbox(subject, "inferenceClassification eq 'focused'"), "im Filter Relevant");
    assert.equal(await inInbox(subject, "inferenceClassification eq 'other'"), undefined);

    const p = await api("PATCH", `/v1.0/me/messages/${got.id}`, { body: { inferenceClassification: "other" } });
    assert.equal(p.status, 200, why(p));
    assert.equal(p.json.inferenceClassification, "other");
    assert.equal(p.json["@idiotencloud.inferenceReason"], "message");
    assert.ok(await inInbox(subject, "inferenceClassification eq 'other'"), "nach dem Umstellen im Filter Sonstige (IMAP-Schlüsselwort)");

    const o = await api("POST", "/v1.0/me/inferenceClassification/overrides", { body: { classifyAs: "other", senderEmailAddress: { name: "Test", address: `${TAG}@example.invalid` } } });
    assert.equal(o.status, 201, why(o));
    overrideId = o.json.id;
    const l = await api("GET", "/v1.0/me/inferenceClassification/overrides");
    assert.equal(l.status, 200, why(l));
    assert.ok((l.json.value as { id: string }[]).some((x) => x.id === overrideId));
    const pa = await api("PATCH", `/v1.0/me/inferenceClassification/overrides/${overrideId}`, { body: { classifyAs: "focused" } });
    assert.equal(pa.status, 200, why(pa));
    assert.equal(pa.json.classifyAs, "focused");
  } finally {
    if (overrideId) {
      const d = await api("DELETE", `/v1.0/me/inferenceClassification/overrides/${overrideId}`);
      assert.equal(d.status, 204, why(d));
    }
    for (const id of cleanup) await api("POST", `/v1.0/me/messages/${id}/permanentDelete`);
  }
});
