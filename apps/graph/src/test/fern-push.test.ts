// Web Push für Meine Sitzungen: Verschlüsselung nach RFC 8291 (Testvektor Anhang A + Gegenprobe mit Entschlüsseln),
// Prüfung der Abo-Daten, VAPID-Kopf, Versand an eine Attrappe (erloschene Abos werden gelöscht).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, createPublicKey, generateKeyPairSync } from "node:crypto";
import { jwtVerify } from "jose";
import { encrypt, listSubscriptions, saveSubscription, sendPush, validSubscription, vapidHeader } from "../fern/push.js";

const u = (s: string) => Buffer.from(s, "base64url");

test("RFC 8291 Anhang A: gleicher Ciphertext wie im Testvektor", () => {
  const out = encrypt(Buffer.from("When I grow up, I want to be a watermelon"),
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", "BTBZMqHH6r4Tts7J_aSIgg",
    { salt: u("DGv6ra1nlYgDCS1FRnbzlw"), asPrivate: u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") });
  assert.equal(out.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("Gegenprobe: Empfänger entschlüsselt mit eigenem Schlüssel", () => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = Buffer.alloc(16, 7);
  const msg = JSON.stringify({ title: "Freigabe nötig: Bash", body: "alex", url: "/sitzungen", tag: "t" });
  const enc = encrypt(Buffer.from(msg), ua.getPublicKey().toString("base64url"), auth.toString("base64url"));
  const salt = enc.subarray(0, 16), idlen = enc[20], asPublic = enc.subarray(21, 21 + idlen), ct = enc.subarray(21 + idlen);
  assert.equal(enc.readUInt32BE(16), 4096);
  const hmac = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
  const ikm = hmac(hmac(auth, ua.computeSecret(asPublic)), Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, "Trenner des letzten Datensatzes");
  assert.equal(plain.subarray(0, -1).toString(), msg);
});

const KEYS = (() => {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  return { p256dh: ua.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") };
})();

test("Abo-Daten: nur bekannte Push-Dienste, gültige Schlüssel", () => {
  assert.ok(validSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: KEYS }));
  assert.ok(validSubscription({ endpoint: "https://web.push.apple.com/QGx", keys: KEYS }));
  assert.ok(validSubscription({ endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", keys: KEYS }));
  assert.equal(validSubscription({ endpoint: "https://evil.example/fcm.googleapis.com", keys: KEYS }), undefined);
  assert.equal(validSubscription({ endpoint: "http://fcm.googleapis.com/x", keys: KEYS }), undefined);
  assert.equal(validSubscription({ endpoint: "https://fcm.googleapis.com:8443/x", keys: KEYS }), undefined);
  assert.equal(validSubscription({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "kurz", auth: KEYS.auth } }), undefined);
  assert.equal(validSubscription({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: KEYS.p256dh, auth: "AAAA" } }), undefined);
});

function vapidEnv() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string; y: string };
  const pub = Buffer.concat([Buffer.from([4]), u(jwk.x), u(jwk.y)]).toString("base64url");
  process.env.FERN_PUSH_PUBLIC_KEY = pub;
  process.env.FERN_PUSH_PRIVATE_KEY = jwk.d;
  process.env.FERN_PUSH_SUBJECT = "mailto:test@example.org";
  return { publicKey, pub };
}

test("VAPID: ES256-JWT für die Herkunft des Endpunkts, k = öffentlicher Schlüssel", async () => {
  const { publicKey, pub } = vapidEnv();
  const h = await vapidHeader("https://fcm.googleapis.com/fcm/send/abc");
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.ok(m);
  assert.equal(m[2], pub);
  const { payload, protectedHeader } = await jwtVerify(m[1], createPublicKey(publicKey.export({ format: "pem", type: "spki" })), { audience: "https://fcm.googleapis.com" });
  assert.equal(protectedHeader.alg, "ES256");
  assert.equal(payload.sub, "mailto:test@example.org");
  assert.ok((payload.exp ?? 0) - Date.now() / 1000 <= 24 * 3600);
});

test("Versand: verschlüsselt an jedes Abo, 410 löscht das Abo", async () => {
  vapidEnv();
  const user = "push-test-user";
  await saveSubscription(user, { endpoint: "https://fcm.googleapis.com/fcm/send/lebt", keys: KEYS }, "de");
  await saveSubscription(user, { endpoint: "https://fcm.googleapis.com/fcm/send/tot", keys: KEYS }, "en");
  const calls: { url: string; headers: Record<string, string>; len: number }[] = [];
  const fake = (async (url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
    calls.push({ url, headers: init.headers, len: init.body.length });
    return new Response(null, { status: url.endsWith("/tot") ? 410 : 201 });
  }) as unknown as typeof fetch;
  const titles: string[] = [];
  const n = await sendPush(user, (l) => { titles.push(l); return { title: l, body: "b", url: "/sitzungen", tag: "t" }; }, () => undefined, fake);
  assert.equal(n, 1);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.headers["content-encoding"], "aes128gcm");
    assert.match(c.headers.authorization, /^vapid t=/);
    assert.ok(c.len > 86, "Kopf + Inhalt");
  }
  assert.deepEqual(titles.sort(), ["de", "en"]);
  const rest = await listSubscriptions(user);
  assert.deepEqual(rest.map((s) => s.endpoint), ["https://fcm.googleapis.com/fcm/send/lebt"]);
});
