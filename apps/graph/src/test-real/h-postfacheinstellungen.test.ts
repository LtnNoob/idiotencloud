// Echt: mailboxSettings (Abwesenheit) und messageRules über ManageSieve (App-Passwort mit sieve_access).
// Am Ende wird der Ausgangszustand wiederhergestellt (Abwesenheit aus, Testregel gelöscht).
import { test } from "node:test";
import assert from "node:assert/strict";
import { TAG, api, why } from "./helpers.js";

test("echt: Abwesenheitsnotiz setzen, lesen, zurücksetzen; Regel anlegen, lesen, löschen", async () => {
  const before = await api("GET", "/v1.0/me/mailboxSettings");
  assert.equal(before.status, 200, why(before));
  const prev = before.json.automaticRepliesSetting;
  let ruleId: string | undefined;
  try {
    const p = await api("PATCH", "/v1.0/me/mailboxSettings", {
      body: { automaticRepliesSetting: { status: "alwaysEnabled", internalReplyMessage: `${TAG} bin weg`, externalReplyMessage: `${TAG} bin weg` } },
    });
    assert.equal(p.status, 200, why(p));
    const g = await api("GET", "/v1.0/me/mailboxSettings");
    assert.equal(g.status, 200, why(g));
    assert.equal(g.json.automaticRepliesSetting.status, "alwaysEnabled");
    assert.match(g.json.automaticRepliesSetting.internalReplyMessage, /bin weg/);
    const r = await api("POST", "/v1.0/me/mailFolders/inbox/messageRules", {
      body: { displayName: `${TAG} Regel`, sequence: 1, isEnabled: true, conditions: { subjectContains: [TAG] }, actions: { markAsRead: true } },
    });
    assert.equal(r.status, 201, why(r));
    ruleId = r.json.id;
    const l = await api("GET", "/v1.0/me/mailFolders/inbox/messageRules");
    assert.equal(l.status, 200, why(l));
    assert.ok((l.json.value as { displayName: string }[]).some((x) => x.displayName === `${TAG} Regel`));
  } finally {
    if (ruleId) {
      const d = await api("DELETE", `/v1.0/me/mailFolders/inbox/messageRules/${ruleId}`);
      assert.equal(d.status, 204, why(d));
    }
    const back = await api("PATCH", "/v1.0/me/mailboxSettings", { body: { automaticRepliesSetting: { ...(prev ?? {}), status: prev?.status ?? "disabled" } } });
    assert.equal(back.status, 200, why(back));
  }
});
