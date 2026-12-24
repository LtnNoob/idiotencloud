// Drosselung wie Microsoft Graph: pro Aufrufer ein Token-Eimer; ist er leer -> 429 mit Retry-After (Sekunden).
import type { FastifyInstance } from "fastify";
import { GraphError } from "../errors.js";

export function installThrottle(app: FastifyInstance, opts = { perMinute: Number(process.env.THROTTLE_PER_MINUTE ?? 600) }) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const rate = opts.perMinute / 60_000;
  app.addHook("onRequest", async (req) => {
    if (req.url === "/healthz" || req.url === "/readyz") return;
    const key = req.headers.authorization?.slice(-32) ?? req.ip;
    const now = Date.now();
    const b = buckets.get(key) ?? { tokens: opts.perMinute, at: now };
    b.tokens = Math.min(opts.perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    if (b.tokens < 1) {
      const wait = Math.ceil((1 - b.tokens) / rate / 1000);
      buckets.set(key, b);
      const e = new GraphError(429, "TooManyRequests", "request.throttled");
      (e as GraphError & { retryAfter?: number }).retryAfter = wait;
      throw e;
    }
    b.tokens -= 1;
    buckets.set(key, b);
    if (buckets.size > 10_000) for (const [k, v] of buckets) if (now - v.at > 300_000) buckets.delete(k);
  });
}
