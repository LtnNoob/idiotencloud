// Meldungen aufs Handy für "Meine Sitzungen" per Web Push (RFC 8030/8291/8292), ohne Fremdbibliothek:
// - Abo: der Browser meldet Endpunkt + Schlüssel (p256dh, auth); Ablage je Benutzer in kv "fern.push" (Schlüssel
//   "<Benutzer-ID>/<sha256(Endpunkt)>"). Endpunkte nur bei bekannten Push-Diensten (kein Abfluss an beliebige Adressen).
// - Versand: Inhalt Ende-zu-Ende verschlüsselt (aes128gcm, RFC 8291), der Push-Dienst sieht nur Ciphertext; Anmeldung
//   beim Dienst mit VAPID (ES256-JWT, RFC 8292). 404/410 vom Dienst = Abo erloschen -> gelöscht.
// - Inhalt: nur Titel/Text/Adresse ("Freigabe nötig: Bash", "Fertig"), keine Nachrichten oder Befehle.
// Einstellungen (Umgebung):
//   FERN_PUSH_PUBLIC_KEY   öffentlicher P-256-Schlüssel, unkomprimiert (65 Byte), base64url
//   FERN_PUSH_PRIVATE_KEY  privater Schlüssel (d, 32 Byte), base64url
//   FERN_PUSH_SUBJECT      Kontakt für die Push-Dienste (mailto:… oder https://…), Standard https://wolke.example
// Ohne Schlüssel ist die Funktion aus (publicKey null). Greppbar: "fern push gesendet|erloschen|fehler|abo".
import { createCipheriv, createECDH, createHash, createHmac, createPrivateKey, randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { kv } from "../lib/store.js";

export const PUSH_NS = "fern.push";

export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  lang: "de" | "en";
  createdDateTime: string;
}

export interface PushMessage { title: string; body: string; url: string; tag: string }

export type PushLog = (msg: string, extra?: Record<string, unknown>) => void;

/** bekannte Push-Dienste (Chrome/Android, Firefox, Edge/Windows, Safari/iOS) */
const HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.apple\.com$/];

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export const pushConfig = {
  get publicKey(): string | null { return process.env.FERN_PUSH_PUBLIC_KEY?.trim() || null; },
  get privateKey(): string | null { return process.env.FERN_PUSH_PRIVATE_KEY?.trim() || null; },
  get subject(): string { return process.env.FERN_PUSH_SUBJECT?.trim() || "https://wolke.example"; },
  get enabled(): boolean { return !!(this.publicKey && this.privateKey); },
};

/** Abo-Daten des Browsers prüfen; liefert die bereinigte Form oder undefined. */
export function validSubscription(x: unknown): { endpoint: string; keys: { p256dh: string; auth: string } } | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof o.endpoint !== "string" || o.endpoint.length > 2000) return undefined;
  let u: URL;
  try { u = new URL(o.endpoint); } catch { return undefined; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || !HOSTS.some((h) => h.test(u.hostname))) return undefined;
  const p256dh = typeof o.keys?.p256dh === "string" ? o.keys.p256dh : "";
  const auth = typeof o.keys?.auth === "string" ? o.keys.auth : "";
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || unb64u(p256dh).length !== 65 || unb64u(p256dh)[0] !== 4) return undefined;
  if (!/^[A-Za-z0-9_-]{20,24}$/.test(auth) || unb64u(auth).length !== 16) return undefined;
  return { endpoint: u.toString(), keys: { p256dh, auth } };
}

const subKey = (userId: string, endpoint: string) => `${userId}/${createHash("sha256").update(endpoint).digest("hex")}`;

export async function saveSubscription(userId: string, s: { endpoint: string; keys: { p256dh: string; auth: string } }, lang: "de" | "en") {
  await kv().put<PushSubscription>(PUSH_NS, subKey(userId, s.endpoint), { ...s, lang, createdDateTime: new Date().toISOString() });
}
export const removeSubscription = (userId: string, endpoint: string) => kv().delete(PUSH_NS, subKey(userId, endpoint));
export const listSubscriptions = async (userId: string) => (await kv().list<PushSubscription>(PUSH_NS, `${userId}/`)).map((e) => e.value);

/** Inhalt nach RFC 8291 verschlüsseln (ein Datensatz, aes128gcm). salt/asKeys nur für Tests vorgebbar. */
export function encrypt(payload: Buffer, p256dh: string, authSecret: string, opts: { salt?: Buffer; asPrivate?: Buffer } = {}): Buffer {
  const uaPublic = unb64u(p256dh);
  const auth = unb64u(authSecret);
  const ecdh = createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
  // HKDF (ein Block genügt jeweils): IKM aus ECDH-Geheimnis und auth, dann CEK und Nonce aus salt
  const prkKey = hmac(auth, secret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const salt = opts.salt ?? randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([payload, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

let signingKey: { pub: string; key: ReturnType<typeof createPrivateKey> } | undefined;
function vapidKey() {
  const pub = pushConfig.publicKey!, d = pushConfig.privateKey!;
  if (signingKey?.pub === pub) return signingKey.key;
  const p = unb64u(pub);
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", d, x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33, 65)) }, format: "jwk" });
  signingKey = { pub, key };
  return key;
}

/** VAPID-Kopf für den Push-Dienst (gilt 12 h). */
export async function vapidHeader(endpoint: string): Promise<string> {
  const aud = new URL(endpoint).origin;
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "ES256", typ: "JWT" }).setAudience(aud).setSubject(pushConfig.subject)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 12 * 3600).sign(vapidKey());
  return `vapid t=${jwt}, k=${pushConfig.publicKey}`;
}

/** An alle Abos eines Benutzers senden; erloschene Abos werden entfernt. Fehler werden nur protokolliert. */
export async function sendPush(userId: string, msg: (lang: "de" | "en") => PushMessage, log: PushLog = () => undefined, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (!pushConfig.enabled) return 0;
  const subs = await listSubscriptions(userId);
  let ok = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      const body = encrypt(Buffer.from(JSON.stringify(msg(s.lang)), "utf8"), s.keys.p256dh, s.keys.auth);
      const r = await fetchImpl(s.endpoint, {
        method: "POST",
        headers: { authorization: await vapidHeader(s.endpoint), "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "3600", urgency: "high" },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (r.status === 404 || r.status === 410) {
        await removeSubscription(userId, s.endpoint);
        log("fern push erloschen", { userId, status: r.status });
      } else if (!r.ok) log("fern push fehler", { userId, status: r.status, host: new URL(s.endpoint).hostname });
      else ok++;
    } catch (e) {
      log("fern push fehler", { userId, grund: (e as Error).name });
    }
  }));
  if (ok) log("fern push gesendet", { userId, anzahl: ok });
  return ok;
}
