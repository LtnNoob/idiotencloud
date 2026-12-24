// Echt: Dateien in OpenCloud – kleiner Upload, Upload-Sitzung (Fragmente ohne Anmeldung), lesen, auflisten, löschen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { TAG, api, why } from "./helpers.js";

test("echt: Datei klein hochladen, lesen, in root/children sehen, löschen", async () => {
  const name = `${TAG}-klein.txt`;
  const up = await api("PUT", `/v1.0/me/drive/root:/${name}:/content`, { raw: "Hallo aus dem Echt-Test\n", headers: { "content-type": "text/plain" } });
  assert.ok(up.status === 201 || up.status === 200, why(up));
  const id = up.json.id as string;
  try {
    assert.equal(up.json.name, name);
    const dl = await api("GET", `/v1.0/me/drive/items/${id}/content`);
    assert.equal(dl.status, 200, why(dl));
    assert.equal(dl.text, "Hallo aus dem Echt-Test\n");
    const meta = await api("GET", `/v1.0/me/drive/root:/${name}`);
    assert.equal(meta.status, 200, why(meta));
    assert.equal(meta.json.id, id);
    const kids = await api("GET", "/v1.0/me/drive/root/children");
    assert.equal(kids.status, 200, why(kids));
    assert.ok((kids.json.value as { name: string }[]).some((k) => k.name === name));
    const drive = await api("GET", "/v1.0/me/drive");
    assert.equal(drive.status, 200, why(drive));
  } finally {
    const d = await api("DELETE", `/v1.0/me/drive/items/${id}`);
    assert.equal(d.status, 204, why(d));
  }
});

async function sessionUpload(name: string, data: Buffer, withSize: boolean, fragment: number) {
  const s = await api("POST", `/v1.0/me/drive/root:/${name}:/createUploadSession`, {
    body: { item: { "@microsoft.graph.conflictBehavior": "replace", ...(withSize ? { fileSize: data.length } : {}) } },
  });
  assert.equal(s.status, 200, why(s));
  const url = s.json.uploadUrl as string;
  let last;
  for (let off = 0; off < data.length; off += fragment) {
    const part = data.subarray(off, Math.min(off + fragment, data.length));
    // wie Graph: die uploadUrl ist vorab berechtigt, kein Authorization-Kopf
    last = await api("PUT", url, {
      token: "none",
      raw: part,
      headers: { "content-type": "application/octet-stream", "content-range": `bytes ${off}-${off + part.length - 1}/${data.length}` },
    });
    assert.ok([200, 201, 202].includes(last.status), why(last));
  }
  return last!;
}

test("echt: Upload-Sitzung mit fileSize (3 Fragmente ohne Anmeldung), Inhalt prüfen, löschen", async () => {
  const name = `${TAG}-sitzung.bin`;
  const data = randomBytes(3 * 327_680 + 1234);
  const done = await sessionUpload(name, data, true, 327_680 * 1);
  assert.equal(done.status, 201, why(done));
  const id = done.json.id as string;
  try {
    assert.equal(done.json.size, data.length);
    const dl = await fetchContent(id);
    assert.ok(dl.equals(data), "Inhalt weicht ab");
  } finally {
    const d = await api("DELETE", `/v1.0/me/drive/items/${id}`);
    assert.equal(d.status, 204, why(d));
  }
});

test("echt: Upload-Sitzung ohne fileSize (Token nur im Arbeitsspeicher), löschen", async () => {
  const name = `${TAG}-ohne-groesse.bin`;
  const data = randomBytes(400_000);
  const done = await sessionUpload(name, data, false, 327_680);
  assert.equal(done.status, 201, why(done));
  const d = await api("DELETE", `/v1.0/me/drive/items/${done.json.id}`);
  assert.equal(d.status, 204, why(d));
});

test("echt: preview (Euro-Office) öffnet in der Sprache des Benutzers", async () => {
  const name = `${TAG}-sprache.docx`;
  const up = await api("PUT", `/v1.0/me/drive/root:/${name}:/content`, { raw: Buffer.alloc(0), headers: { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } });
  assert.ok(up.status === 201 || up.status === 200, why(up));
  try {
    for (const [al, want] of [["de-DE,de;q=0.9", "de"], ["en-US", "en"]] as const) {
      const p = await api("POST", `/v1.0/me/drive/items/${up.json.id}/preview`, { body: { allowEdit: true }, headers: { "accept-language": al } });
      assert.equal(p.status, 200, why(p));
      const url = new URL((p.json.postUrl ?? p.json.getUrl) as string);
      // nur Parameternamen und Sprachwerte ausgeben, nie Zugangsdaten
      const sprachen = ["lang", "ui", "rs"].map((k) => `${k}=${url.searchParams.get(k)}`).join(" ");
      console.log(`# preview ${al}: ${url.host}${url.pathname} ${sprachen}`);
      assert.ok(["lang", "ui"].some((k) => (url.searchParams.get(k) ?? "").toLowerCase().startsWith(want)), `Editor-Aufruf ohne Sprache ${want}: ${sprachen}`);
    }
  } finally {
    const d = await api("DELETE", `/v1.0/me/drive/items/${up.json.id}`);
    assert.equal(d.status, 204, why(d));
  }
});

async function fetchContent(id: string): Promise<Buffer> {
  const { userToken, BASE } = await import("./helpers.js");
  const r = await fetch(`${BASE}/v1.0/me/drive/items/${id}/content`, { headers: { authorization: `Bearer ${await userToken()}` } });
  assert.equal(r.status, 200);
  return Buffer.from(await r.arrayBuffer());
}
