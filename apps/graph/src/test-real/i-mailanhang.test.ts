// Echt: grosser Mail-Anhang per Upload-Sitzung. Die Teilstücke kommen ohne Anmeldung (vorab berechtigte uploadUrl);
// das letzte schreibt den Entwurf per IMAP – die echte Anbindung muss dafür allein mit dem Tresor auskommen (kein Token).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ME, TAG, api, why } from "./helpers.js";

test("echt: Anhang 5 MB per Upload-Sitzung, Teilstücke ohne Token, Entwurf enthält ihn, aufräumen", async () => {
  const d = await api("POST", "/v1.0/me/messages", { body: { subject: `${TAG} grosser Anhang`, toRecipients: [{ emailAddress: { address: ME } }] } });
  assert.equal(d.status, 201, why(d));
  let id = d.json.id as string;
  try {
    const data = randomBytes(5 * 1024 * 1024 + 123);
    const s = await api("POST", `/v1.0/me/messages/${id}/attachments/createUploadSession`, {
      body: { AttachmentItem: { attachmentType: "file", name: "gross.bin", size: data.length, contentType: "application/octet-stream" } },
    });
    assert.equal(s.status, 201, why(s));
    const url = s.json.uploadUrl as string;
    const step = 3 * 1024 * 1024;
    let last;
    for (let off = 0; off < data.length; off += step) {
      const part = data.subarray(off, Math.min(off + step, data.length));
      last = await api("PUT", url, { token: "none", raw: part, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${off}-${off + part.length - 1}/${data.length}` } });
      assert.ok([200, 201].includes(last.status), why(last));
    }
    assert.equal(last!.status, 201, why(last!));
    // Graph: der Entwurf bekommt beim Anhängen ggf. eine neue ID (IMAP: neue UID) – über die Liste nachsehen
    const loc = last!.headers.get("location");
    const fresh = await api("GET", `/v1.0/me/mailFolders/drafts/messages?$top=50&$select=id,subject,hasAttachments`);
    const m = (fresh.json.value as { id: string; subject: string; hasAttachments: boolean }[]).find((x) => x.subject === `${TAG} grosser Anhang`);
    assert.ok(m, `Entwurf nicht gefunden (Location: ${loc ? "gesetzt" : "fehlt"})`);
    id = m.id;
    assert.equal(m.hasAttachments, true);
    const att = await api("GET", `/v1.0/me/messages/${id}/attachments?$select=name,size`);
    assert.equal(att.status, 200, why(att));
    const a = (att.json.value as { name: string; size: number }[]).find((x) => x.name === "gross.bin");
    assert.ok(a, "Anhang fehlt");
    assert.ok(a.size >= data.length, `Grösse ${a.size}`);
  } finally {
    await api("DELETE", `/v1.0/me/messages/${id}`);
    const trash = await api("GET", "/v1.0/me/mailFolders/deleteditems/messages?$top=50&$select=id,subject");
    if (trash.status === 200) for (const x of trash.json.value as { id: string; subject: string }[]) if (x.subject?.startsWith(TAG)) await api("DELETE", `/v1.0/me/mailFolders/deleteditems/messages/${x.id}`);
  }
});
