// Verschlüsseln/Entschlüsseln kleiner JSON-Werte (AES-256-GCM, Schlüssel aus WEB_SESSION_SECRET).
import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { serverConfig } from "./config";

let cachedKey: { secret: string; key: Buffer } | undefined;
function key(): Buffer {
  const secret = serverConfig.sessionSecret;
  if (cachedKey?.secret !== secret) cachedKey = { secret, key: createHash("sha256").update(`idiotencloud-web:${secret}`).digest() };
  return cachedKey.key;
}

const b64u = (b: Buffer) => b.toString("base64url");

export function seal(value: unknown, purpose: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  c.setAAD(Buffer.from(purpose));
  const ct = Buffer.concat([c.update(deflateRawSync(Buffer.from(JSON.stringify(value)))), c.final()]);
  return ["v1", b64u(iv), b64u(ct), b64u(c.getAuthTag())].join(".");
}

export function unseal<T>(token: string | undefined, purpose: string): T | undefined {
  if (!token) return undefined;
  const [v, iv, ct, tag] = token.split(".");
  if (v !== "v1" || !iv || !ct || !tag) return undefined;
  try {
    const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(purpose));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    const plain = Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]);
    return JSON.parse(inflateRawSync(plain).toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
