// Geräte (Begleiter) und Kopplungscodes in der gemeinsamen Ablage (lib/store.ts).
// - Gerät: gehört genau einem Benutzer (Schlüssel "<Benutzer-ID>/<Geräte-ID>"), das Geräte-Token liegt nur als
//   SHA-256-Hash vor (Namensraum "fern.token" Hash -> Besitzer). Widerruf = beide Einträge weg.
// - Kopplungscode: einmalig und kurzlebig, ebenfalls nur als Hash; das Einlösen ist atomar (putIfAbsent), ein Code
//   kann nicht zweimal ein Gerät ergeben.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { kv } from "../lib/store.js";

export const DEVICES_NS = "fern.geraet";
export const TOKENS_NS = "fern.token";
export const PAIRING_NS = "fern.koppelcode";
const PAIRING_USED_NS = "fern.koppelcode-benutzt";

export interface Device {
  id: string;
  userId: string;
  username: string;
  displayName: string;
  platform: string;
  /** SHA-256 (hex) des Geräte-Tokens */
  tokenHash: string;
  createdDateTime: string;
  lastSeenDateTime?: string;
  version?: string;
}

interface Pairing { userId: string; username: string; expires: number }

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Crockford-Base32 ohne verwechselbare Zeichen (kein I, L, O, U) */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Kopplungscode normalisieren: Gross, ohne Trenner, verwechselbare Zeichen wie Crockford */
export const normCode = (c: string) => c.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");

/** Neuer Kopplungscode (10 Zeichen ≈ 50 Bit, Anzeige XXXXX-XXXXX). */
export async function createPairingCode(userId: string, username: string, ttlMs: number): Promise<{ code: string; expires: number }> {
  let raw = "";
  for (let i = 0; i < 10; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  const expires = Date.now() + ttlMs;
  await kv().put<Pairing>(PAIRING_NS, sha256(raw), { userId, username, expires }, Math.ceil(ttlMs / 1000));
  return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expires };
}

/** Kopplungscode einlösen (genau einmal); undefined = unbekannt, abgelaufen oder schon benutzt. */
export async function redeemPairingCode(code: string): Promise<Pairing | undefined> {
  const n = normCode(code);
  if (!/^[0-9A-Z]{10}$/.test(n)) return undefined;
  const h = sha256(n);
  const p = await kv().get<Pairing>(PAIRING_NS, h);
  if (!p || p.expires <= Date.now()) return undefined;
  if (!(await kv().putIfAbsent(PAIRING_USED_NS, h, { at: Date.now() }, 3600))) return undefined;
  await kv().delete(PAIRING_NS, h);
  return p;
}

const devKey = (userId: string, id: string) => `${userId}/${id}`;

export async function createDevice(p: { userId: string; username: string; displayName: string; platform: string; version?: string }): Promise<{ device: Device; token: string }> {
  const token = `fern_${randomBytes(32).toString("base64url")}`;
  const device: Device = {
    id: randomUUID(),
    userId: p.userId,
    username: p.username,
    displayName: p.displayName,
    platform: p.platform,
    version: p.version,
    tokenHash: sha256(token),
    createdDateTime: new Date().toISOString(),
  };
  await kv().put(DEVICES_NS, devKey(p.userId, device.id), device);
  await kv().put(TOKENS_NS, device.tokenHash, { userId: p.userId, deviceId: device.id });
  return { device, token };
}

export const listDevices = async (userId: string) =>
  (await kv().list<Device>(DEVICES_NS, `${userId}/`)).map((e) => e.value).sort((a, b) => a.createdDateTime.localeCompare(b.createdDateTime));

export const getDevice = (userId: string, id: string) => kv().get<Device>(DEVICES_NS, devKey(userId, id));

export async function deleteDevice(d: Device): Promise<void> {
  await kv().delete(TOKENS_NS, d.tokenHash);
  await kv().delete(DEVICES_NS, devKey(d.userId, d.id));
}

/** Gerät zum vorgelegten Token (nur über den Hash). */
export async function deviceByToken(token: string): Promise<Device | undefined> {
  if (!/^fern_[A-Za-z0-9_-]{40,60}$/.test(token)) return undefined;
  const h = sha256(token);
  const ref = await kv().get<{ userId: string; deviceId: string }>(TOKENS_NS, h);
  if (!ref) return undefined;
  const d = await getDevice(ref.userId, ref.deviceId);
  return d && d.tokenHash === h ? d : undefined;
}

// ---------------------------------------------------------------- wartende Browser-Schlüssel
// Ein neuer Browser meldet seinen öffentlichen Schlüssel als "wartet auf Freigabe". Die Graph lagert ihn nur kurz
// zwischen (je Benutzer und Gerät, wenige Einträge, kurze Lebensdauer) und vertraut ihm nicht: eingetragen wird er
// erst, wenn ein schon bestätigter Browser ihn unterschreibt und der Begleiter diese Unterschrift geprüft hat.

export const PENDING_KEYS_NS = "fern.schluessel-wartet";
export const PENDING_KEYS_MAX = 5;
export const PENDING_KEYS_TTL_S = 15 * 60;

export interface PendingKey { kid: string; key: string; name: string; createdDateTime: string }

const pendingPrefix = (userId: string, deviceId: string) => `${userId}/${deviceId}/`;

/** Kennung eines öffentlichen Schlüssels (Rohformat, base64url): SHA-256 darüber, base64url; undefined = kein Schlüssel */
export function keyId(key: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{87}$/.test(key)) return undefined;
  const raw = Buffer.from(key, "base64url");
  if (raw.length !== 65 || raw[0] !== 4) return undefined;
  return createHash("sha256").update(raw).digest("base64url");
}

export async function listPendingKeys(userId: string, deviceId: string): Promise<PendingKey[]> {
  const min = Date.now() - PENDING_KEYS_TTL_S * 1000;
  return (await kv().list<PendingKey>(PENDING_KEYS_NS, pendingPrefix(userId, deviceId))).map((e) => e.value)
    .filter((p) => Date.parse(p.createdDateTime) > min).sort((a, b) => a.createdDateTime.localeCompare(b.createdDateTime));
}

/** Schlüssel als wartend ablegen; false = schon zu viele für dieses Gerät */
export async function addPendingKey(userId: string, deviceId: string, p: Omit<PendingKey, "createdDateTime">): Promise<boolean> {
  const all = await listPendingKeys(userId, deviceId);
  if (!all.some((x) => x.kid === p.kid) && all.length >= PENDING_KEYS_MAX) return false;
  await kv().put<PendingKey>(PENDING_KEYS_NS, pendingPrefix(userId, deviceId) + p.kid, { ...p, createdDateTime: new Date().toISOString() }, PENDING_KEYS_TTL_S);
  return true;
}

export const removePendingKey = (userId: string, deviceId: string, kid: string) => kv().delete(PENDING_KEYS_NS, pendingPrefix(userId, deviceId) + kid);

/** Zuletzt gesehen / Version merken (höchstens einmal je Minute schreiben). */
export async function touchDevice(d: Device, version?: string): Promise<void> {
  const last = d.lastSeenDateTime ? Date.parse(d.lastSeenDateTime) : 0;
  if (Date.now() - last < 60_000 && (!version || version === d.version)) return;
  const cur = await getDevice(d.userId, d.id);
  if (!cur) return;
  cur.lastSeenDateTime = new Date().toISOString();
  if (version) cur.version = version;
  await kv().put(DEVICES_NS, devKey(d.userId, d.id), cur);
  d.lastSeenDateTime = cur.lastSeenDateTime;
  d.version = cur.version;
}
