// Zugangsdaten-Tresor: Werte AES-256-GCM-verschlüsselt im KvStore (Namensraum "vault", für Benutzer-Sitzungen "sitzung").
// Der Schlüssel kommt aus GRAPH_VAULT_KEY (32 Byte, base64 oder hex) und liegt nie in der Ablage.
// Namensraum und Schlüssel sind als AAD gebunden: ein Eintrag lässt sich nicht unter anderem Namen unterschieben.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { kv } from "./store.js";

export interface Sealed {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

/** Schlüssel aus Text: 64 Hex-Zeichen oder base64/base64url mit genau 32 Byte. */
export function parseVaultKey(s: string): Buffer {
  const t = s.trim();
  const k = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (k.length !== 32) throw new Error("GRAPH_VAULT_KEY muss 32 Byte lang sein (64 Hex-Zeichen oder base64).");
  return k;
}

export class Vault {
  private key: Buffer;
  /** ns: Namensraum im KvStore (zugleich Teil der AAD) */
  constructor(key: string | Buffer, readonly ns = "vault") {
    this.key = typeof key === "string" ? parseVaultKey(key) : key;
    if (this.key.length !== 32) throw new Error("Tresor-Schlüssel muss 32 Byte lang sein.");
  }

  seal(name: string, value: unknown): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(`${this.ns}\u0000${name}`));
    const data = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
    return { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
  }

  /** undefined, wenn der Eintrag mit diesem Schlüssel nicht lesbar ist (anderer Schlüssel, manipuliert). */
  open<T>(name: string, s: Sealed): T | undefined {
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(s.iv, "base64"));
      d.setAAD(Buffer.from(`${this.ns}\u0000${name}`));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      const out = Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]);
      return JSON.parse(out.toString("utf8")) as T;
    } catch {
      return undefined;
    }
  }

  async get<T>(name: string): Promise<T | undefined> {
    const s = await kv().get<Sealed>(this.ns, name);
    return s ? this.open<T>(name, s) : undefined;
  }
  async put(name: string, value: unknown): Promise<void> {
    await kv().put(this.ns, name, this.seal(name, value));
  }
  async delete(name: string): Promise<void> {
    await kv().delete(this.ns, name);
  }
}
