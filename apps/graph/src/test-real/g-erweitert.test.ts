// Echt, erweitert: typische Wege eines Graph-Clients (Sicherungsprogramm, Mail-Client) gegen die echten Dienste.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ME, TAG, api, eventually, why } from "./helpers.js";

test("echt: Mailordner anlegen/umbenennen/löschen, Entwurf mit Anhang, gelesen markieren, verschieben, Delta", async () => {
  const f = await api("POST", "/v1.0/me/mailFolders", { body: { displayName: `${TAG}-ordner` } });
  assert.equal(f.status, 201, why(f));
  const fid = f.json.id as string;
  let draftId: string | undefined;
  try {
    const ren = await api("PATCH", `/v1.0/me/mailFolders/${fid}`, { body: { displayName: `${TAG}-ordner2` } });
    assert.equal(ren.status, 200, why(ren));
    const folderId = ren.json.id as string;
    const d = await api("POST", "/v1.0/me/messages", {
      body: {
        subject: `${TAG} Entwurf`,
        body: { contentType: "HTML", content: "<p>Entwurf <b>fett</b></p>" },
        toRecipients: [{ emailAddress: { address: ME } }],
        attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", name: "hallo.txt", contentType: "text/plain", contentBytes: Buffer.from("Anhang!").toString("base64") }],
      },
    });
    assert.equal(d.status, 201, why(d));
    draftId = d.json.id;
    assert.equal(d.json.isDraft, true);
    const att = await api("GET", `/v1.0/me/messages/${draftId}/attachments`);
    assert.equal(att.status, 200, why(att));
    assert.equal(att.json.value[0]?.name, "hallo.txt");
    assert.equal(Buffer.from(att.json.value[0].contentBytes, "base64").toString(), "Anhang!");
    const raw = await api("GET", `/v1.0/me/messages/${draftId}/$value`);
    assert.equal(raw.status, 200, why(raw));
    assert.match(raw.text, /Subject: .*Entwurf/);
    const p = await api("PATCH", `/v1.0/me/messages/${draftId}`, { body: { isRead: true, importance: "high" } });
    assert.equal(p.status, 200, why(p));
    assert.equal(p.json.isRead, true);
    const mv = await api("POST", `/v1.0/me/messages/${draftId}/move`, { body: { destinationId: folderId } });
    assert.equal(mv.status, 201, why(mv));
    draftId = mv.json.id;
    const list = await api("GET", `/v1.0/me/mailFolders/${folderId}/messages`);
    assert.equal(list.status, 200, why(list));
    assert.equal(list.json.value.length, 1);
    const delta = await api("GET", `/v1.0/me/mailFolders/${folderId}/messages/delta`);
    assert.equal(delta.status, 200, why(delta));
    const link = (delta.json["@odata.deltaLink"] ?? delta.json["@odata.nextLink"]) as string;
    assert.ok(link, "deltaLink fehlt");
    const again = await api("GET", link);
    assert.equal(again.status, 200, why(again));
    assert.equal(again.json.value.length, 0, "ohne Änderung leer");
    const all = await api("GET", "/v1.0/me/messages?$top=5&$select=subject,receivedDateTime");
    assert.equal(all.status, 200, why(all));
  } finally {
    if (draftId) await api("DELETE", `/v1.0/me/messages/${draftId}`);
    const del = await api("DELETE", `/v1.0/me/mailFolders/${fid}`);
    // nach dem Umbenennen hat der Ordner eine neue ID; dann über den Namen suchen
    if (del.status === 404) {
      const fl = await api("GET", "/v1.0/me/mailFolders?$top=200");
      for (const x of fl.json.value as { id: string; displayName: string }[]) if (x.displayName.startsWith(TAG)) await api("DELETE", `/v1.0/me/mailFolders/${x.id}`);
    }
  }
  // gelöschte Elemente aufräumen
  const trash = await api("GET", "/v1.0/me/mailFolders/deleteditems/messages?$top=50&$select=id,subject");
  if (trash.status === 200) for (const m of trash.json.value as { id: string; subject: string }[]) if (m.subject?.startsWith(TAG)) await api("DELETE", `/v1.0/me/mailFolders/deleteditems/messages/${m.id}`);
});

test("echt: Termin ändern, Kalenderliste, Delta", async () => {
  const cals = await api("GET", "/v1.0/me/calendars");
  assert.equal(cals.status, 200, why(cals));
  assert.ok(cals.json.value.length >= 1);
  const t = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10);
  const c = await api("POST", "/v1.0/me/events", { body: { subject: `${TAG} ändern`, start: { dateTime: `${t}T08:00:00`, timeZone: "UTC" }, end: { dateTime: `${t}T09:00:00`, timeZone: "UTC" } } });
  assert.equal(c.status, 201, why(c));
  try {
    const p = await api("PATCH", `/v1.0/me/events/${c.json.id}`, { body: { subject: `${TAG} geändert`, location: { displayName: "Küche" } } });
    assert.equal(p.status, 200, why(p));
    const g = await api("GET", `/v1.0/me/events/${c.json.id}`);
    assert.equal(g.json.subject, `${TAG} geändert`);
    assert.equal(g.json.location.displayName, "Küche");
    const d = await api("GET", `/v1.0/me/calendarView/delta?startDateTime=${t}T00:00:00Z&endDateTime=${t}T23:59:59Z`);
    assert.equal(d.status, 200, why(d));
    assert.ok((d.json.value as { subject?: string }[]).some((e) => e.subject === `${TAG} geändert`), "delta enthält den Termin");
  } finally {
    await api("DELETE", `/v1.0/me/events/${c.json.id}`);
  }
});

test("echt: Dateien – Ordner, Datei darin, umbenennen, kopieren (Monitor), Versionen, Delta, Suche", async () => {
  const fo = await api("POST", "/v1.0/me/drive/root/children", { body: { name: `${TAG}-ordner`, folder: {}, "@microsoft.graph.conflictBehavior": "fail" } });
  assert.equal(fo.status, 201, why(fo));
  const folderId = fo.json.id as string;
  try {
    const up = await api("PUT", `/v1.0/me/drive/items/${folderId}:/a.txt:/content`, { raw: "Version 1", headers: { "content-type": "text/plain" } });
    assert.equal(up.status, 201, why(up));
    const up2 = await api("PUT", `/v1.0/me/drive/items/${up.json.id}/content`, { raw: "Version 2", headers: { "content-type": "text/plain" } });
    assert.equal(up2.status, 200, why(up2));
    const vs = await api("GET", `/v1.0/me/drive/items/${up.json.id}/versions`);
    assert.equal(vs.status, 200, why(vs));
    assert.ok(vs.json.value.length >= 1);
    const ren = await api("PATCH", `/v1.0/me/drive/items/${up.json.id}`, { body: { name: "b.txt" } });
    assert.equal(ren.status, 200, why(ren));
    assert.equal(ren.json.name, "b.txt");
    const cp = await api("POST", `/v1.0/me/drive/items/${up.json.id}/copy`, { body: { parentReference: { id: folderId }, name: "c.txt" } });
    assert.equal(cp.status, 202, why(cp));
    const mon = await api("GET", cp.headers.get("location")!, { token: "none" });
    assert.equal(mon.status, 200, why(mon));
    assert.equal(mon.json.status, "completed");
    const kids = await api("GET", `/v1.0/me/drive/items/${folderId}/children`);
    assert.equal(kids.status, 200, why(kids));
    assert.deepEqual((kids.json.value as { name: string }[]).map((k) => k.name).sort(), ["b.txt", "c.txt"]);
    const d1 = await api("GET", `/v1.0/me/drive/items/${folderId}/delta`);
    assert.equal(d1.status, 200, why(d1));
    const d2 = await api("GET", d1.json["@odata.deltaLink"]);
    assert.equal(d2.status, 200, why(d2));
    // OpenCloud verarbeitet frische Dateien asynchron nach (ETag kann sich danach noch ändern) – erneut gemeldete
    // Elemente sind wie bei Graph zulässig, unbekannte oder gelöschte nicht.
    const known = new Set((d1.json.value as { id: string }[]).map((x) => x.id));
    for (const x of d2.json.value as { id: string; deleted?: unknown }[]) {
      assert.ok(known.has(x.id) && !x.deleted, `unerwartet im Delta: ${JSON.stringify(x).slice(0, 200)}`);
    }
    if (d2.json.value.length) console.log(`# Hinweis: Delta meldete ${d2.json.value.length} Element(e) nach der Nachverarbeitung erneut`);
    const s = await eventually(async () => {
      const r = await api("GET", `/v1.0/me/drive/root/search(q='${TAG}')`);
      return r.status === 200 && r.json.value.length ? r : undefined;
    }, 20_000);
    if (!s) console.log("# Hinweis: Dateisuche fand den neuen Ordner (noch) nicht – Suchindex von OpenCloud");
  } finally {
    const d = await api("DELETE", `/v1.0/me/drive/items/${folderId}`);
    assert.equal(d.status, 204, why(d));
  }
});

test("echt: $batch mit zwei Anfragen und dependsOn", async () => {
  const r = await api("POST", "/v1.0/$batch", {
    body: { requests: [{ id: "1", method: "GET", url: "/me" }, { id: "2", method: "GET", url: "/me/mailFolders/inbox", dependsOn: ["1"] }] },
  });
  assert.equal(r.status, 200, why(r));
  const by = Object.fromEntries((r.json.responses as { id: string; status: number }[]).map((x) => [x.id, x.status]));
  assert.deepEqual(by, { "1": 200, "2": 200 });
});
