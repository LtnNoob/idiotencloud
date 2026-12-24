// Gemeinsame Ablage für Zustand, der Neustarts und mehrere Instanzen überleben muss
// (Upload-Sitzungen, Webhook-Abos, Delta-Merker, Zugangsdaten-Tresor). Arbeitsspeicher für Tests,
// Postgres im Betrieb – beide hinter derselben Schnittstelle. Werte sind JSON.

export interface KvEntry<T> {
  key: string;
  value: T;
}

export interface KvStore {
  get<T>(ns: string, key: string): Promise<T | undefined>;
  /** ttlSeconds: danach gilt der Eintrag als gelöscht (ohne Angabe: unbegrenzt). */
  put<T>(ns: string, key: string, value: T, ttlSeconds?: number): Promise<void>;
  /**
   * Atomar nur anlegen, wenn kein gültiger Eintrag existiert (abgelaufene zählen als fehlend).
   * true = angelegt. Grundlage für Sperren zwischen mehreren Instanzen.
   */
  putIfAbsent<T>(ns: string, key: string, value: T, ttlSeconds?: number): Promise<boolean>;
  delete(ns: string, key: string): Promise<void>;
  /** Alle gültigen Einträge eines Namensraums, optional nur mit Schlüssel-Präfix. */
  list<T>(ns: string, prefix?: string): Promise<KvEntry<T>[]>;
  close?(): Promise<void>;
}

export class MemoryKv implements KvStore {
  private m = new Map<string, { value: unknown; expires?: number }>();
  private live(k: string) {
    const e = this.m.get(k);
    if (e && e.expires !== undefined && e.expires <= Date.now()) {
      this.m.delete(k);
      return undefined;
    }
    return e;
  }
  async get<T>(ns: string, key: string) {
    return this.live(`${ns}\u0000${key}`)?.value as T | undefined;
  }
  async put<T>(ns: string, key: string, value: T, ttlSeconds?: number) {
    // Kopie ablegen, damit sich Arbeitsspeicher und Postgres gleich verhalten
    this.m.set(`${ns}\u0000${key}`, { value: structuredClone(value), expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined });
  }
  async putIfAbsent<T>(ns: string, key: string, value: T, ttlSeconds?: number) {
    // ohne await zwischen Prüfen und Schreiben: in einem Prozess atomar
    if (this.live(`${ns}\u0000${key}`)) return false;
    this.m.set(`${ns}\u0000${key}`, { value: structuredClone(value), expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined });
    return true;
  }
  async delete(ns: string, key: string) {
    this.m.delete(`${ns}\u0000${key}`);
  }
  async list<T>(ns: string, prefix = "") {
    const out: KvEntry<T>[] = [];
    const head = `${ns}\u0000${prefix}`;
    for (const k of [...this.m.keys()]) {
      if (!k.startsWith(head)) continue;
      const e = this.live(k);
      if (e) out.push({ key: k.slice(ns.length + 1), value: e.value as T });
    }
    return out;
  }
}

let current: KvStore = new MemoryKv();
export const setKvStore = (s: KvStore) => { current = s; };
export const kv = () => current;
