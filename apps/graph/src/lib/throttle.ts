// Drosselung wie Microsoft Graph: ein Token-Eimer je Aufrufer; ist er leer -> 429 mit Retry-After (Sekunden).
// - Ohne Authorization-Kopf: Eimer je Absender-Adresse (req.ip; hinter Tunnel/WAF nur mit TRUST_PROXY die echte).
// - Mit Kopf: erst NACH der Prüfung des Tokens, dann Eimer je Benutzer bzw. Anwendung (sub). Ein ungeprüfter Kopf
//   bekommt nie einen eigenen Eimer (sonst genügt je Anfrage ein neuer Zufallswert); scheitert die Prüfung oder prüft
//   die Route selbst (/mcp, /internal, /companion), zählt die Anfrage auf die Adresse.
// Die Eimer liegen in einer begrenzten Map (zuletzt benutzte bleiben, älteste fallen heraus) – kein Durchlauf je Anfrage.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { GraphError } from "../errors.js";

const DEFAULT_PER_MINUTE = 600;
const DEFAULT_MAX_BUCKETS = 50_000;

export interface Throttle {
  /** Anfrage ihrem Eimer zurechnen (geprüfter Aufrufer, sonst Adresse); je Anfrage nur einmal. Wirft 429. */
  charge(req: FastifyRequest): void;
  /** Zahl der Eimer (für Tests) */
  size(): number;
}

const positive = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Schlüssel einer Adresse: IPv4 ganz, IPv6 das /64 (ein Anschluss verfügt über alle Adressen darin). */
export function ipKey(ip: string | undefined): string {
  const a = (ip ?? "").split("%")[0].toLowerCase();
  if (!a.includes(":")) return a;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (v4) return v4[1];
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export function installThrottle(app: FastifyInstance, opts: { perMinute?: number; maxBuckets?: number } = {}): Throttle {
  // nicht-numerische oder nicht-positive Werte schalten die Drosselung nicht ab, sondern fallen auf den Standard
  const perMinute = positive(opts.perMinute) ?? positive(process.env.THROTTLE_PER_MINUTE) ?? DEFAULT_PER_MINUTE;
  const maxBuckets = Math.max(1, Math.floor(positive(opts.maxBuckets) ?? DEFAULT_MAX_BUCKETS));
  const buckets = new Map<string, { tokens: number; at: number }>();
  const rate = perMinute / 60_000;
  const charged = new WeakSet<object>();

  function take(key: string) {
    const now = Date.now();
    let b = buckets.get(key);
    if (b) buckets.delete(key); // wieder ans Ende: zuletzt benutzt
    else b = { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    buckets.set(key, b);
    if (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value as string);
    if (b.tokens < 1) {
      const e = new GraphError(429, "TooManyRequests", "request.throttled");
      (e as GraphError & { retryAfter?: number }).retryAfter = Math.ceil((1 - b.tokens) / rate / 1000);
      throw e;
    }
    b.tokens -= 1;
  }

  // Betriebsproben nie drosseln (/readyz antwortet aus einem kurzen Zwischenspeicher, lib/health.ts)
  const exempt = (req: FastifyRequest) => req.url === "/healthz" || req.url === "/readyz";

  function charge(req: FastifyRequest) {
    if (charged.has(req.raw)) return;
    charged.add(req.raw);
    if (exempt(req)) return;
    take(req.caller ? `sub:${req.caller.id}` : `ip:${ipKey(req.ip)}`);
  }

  // vor der Anmeldung: nur Anfragen ohne Authorization-Kopf (je Adresse); mit Kopf rechnet der Berechtigungs-Hook
  // nach der Prüfung des Tokens ab (installPermissions ruft charge)
  app.addHook("onRequest", async (req) => {
    if (!req.headers.authorization) charge(req);
  });
  // Netz: was mit Kopf bis hierher kam, ohne abgerechnet zu sein, zählt auf die Adresse
  app.addHook("preValidation", async (req) => {
    charge(req);
  });
  return { charge, size: () => buckets.size };
}
