import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, matches, notifyChange, setFetch, setSubscriptionStore, validateEndpoint, type Subscription } from "../lib/subscriptions.js";

const sub = (over: Partial<Subscription> = {}): Subscription => ({
  id: "s1", ownerId: "u1", creatorId: "u1", resource: "me/mailFolders('inbox')/messages", changeType: "created,updated",
  notificationUrl: "https://hook.example/n", clientState: "geheim", expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
  latestSupportedTlsVersion: "v1_2", ...over,
});

test("Validierung: Endpunkt gibt validationToken zurück -> ok", async () => {
  setFetch(async (u) => new Response(new URL(String(u)).searchParams.get("validationToken")!, { status: 200 }));
  assert.equal(await validateEndpoint("https://hook.example/n"), true);
});

test("Validierung: falscher Token -> abgelehnt", async () => {
  setFetch(async () => new Response("falsch", { status: 200 }));
  assert.equal(await validateEndpoint("https://hook.example/n"), false);
});

test("matches: me/... passt auf users/<owner>/...", () => {
  assert.equal(matches(sub({ resource: "me/messages" }), "u1", "users/u1/messages/abc"), true);
  assert.equal(matches(sub({ resource: "me/messages" }), "u2", "users/u2/messages/abc"), false);
  assert.equal(matches(sub({ resource: "me/events" }), "u1", "users/u1/messages/abc"), false);
});

test("notifyChange: nur passende, nicht abgelaufene Abos, mit clientState", async () => {
  const store = new MemoryStore();
  setSubscriptionStore(store);
  await store.create(sub({ id: "a", resource: "me/messages" }));
  await store.create(sub({ id: "b", resource: "me/events" }));
  await store.create(sub({ id: "c", resource: "me/messages", expirationDateTime: new Date(Date.now() - 1000).toISOString() }));
  await store.create(sub({ id: "d", resource: "me/messages", changeType: "deleted" }));
  const sent: unknown[] = [];
  setFetch(async (_u, init) => { sent.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); });
  const n = await notifyChange("u1", "users/u1/messages/m1", "created", "m1", "#Microsoft.Graph.Message");
  assert.equal(n, 1);
  const v = (sent[0] as { value: { subscriptionId: string; clientState: string; changeType: string }[] }).value[0];
  assert.equal(v.subscriptionId, "a"); assert.equal(v.clientState, "geheim"); assert.equal(v.changeType, "created");
});
