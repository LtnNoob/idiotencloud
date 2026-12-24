// Bereitschaft (/readyz): der Betrieb meldet Prüfungen an (Postgres, JWKS …); ohne Prüfungen gilt "bereit".
// Dienstzustand (/admin/serviceAnnouncement/healthOverviews): je angebundenem Dienst eine Probe, für das Admin Center.
export type ReadinessCheck = () => Promise<void>;

const checks = new Map<string, ReadinessCheck>();

export function addReadinessCheck(name: string, f: ReadinessCheck) {
  checks.set(name, f);
  ready = undefined;
}
export function clearReadinessChecks() {
  checks.clear();
  ready = undefined;
}

export interface Readiness {
  ok: boolean;
  /** je Prüfung nur "ok" oder "nicht bereit" – das darf nach aussen (/readyz ist öffentlich) */
  checks: Record<string, "ok" | "nicht bereit">;
  /** Fehlertexte der fehlgeschlagenen Prüfungen: nur fürs Log (interne Hostnamen, Treibermeldungen) */
  details: Record<string, string>;
  /** eben geprüft (nicht aus dem Zwischenspeicher) */
  fresh: boolean;
}

/** So lange gilt ein Ergebnis, bevor erneut geprüft wird (jede Prüfung kostet z. B. ein SELECT 1). */
export const READY_CACHE_MS = 3000;
let ready: { at: number; value: Readiness } | undefined;
let readyRunning: Promise<Readiness> | undefined;

/** f mit Zeitgrenze; der Zeitgeber wird in jedem Fall aufgeräumt. */
async function within<T>(f: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      f(),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("Zeitüberschreitung")), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Alle Prüfungen parallel, je höchstens timeoutMs; das Ergebnis gilt maxAgeMs, gleichzeitige Abfragen teilen sich einen
 * Lauf (der Weg ist öffentlich und nicht gedrosselt).
 */
export async function readiness(timeoutMs = 5000, maxAgeMs = READY_CACHE_MS): Promise<Readiness> {
  if (ready && Date.now() - ready.at < maxAgeMs) return { ...ready.value, fresh: false };
  if (readyRunning) return { ...(await readyRunning), fresh: false };
  readyRunning = (async () => {
    const out: Readiness["checks"] = {};
    const details: Record<string, string> = {};
    const asked = checks.size;
    await Promise.all(
      [...checks].map(async ([name, f]) => {
        try {
          await within(f, timeoutMs);
          out[name] = "ok";
        } catch (e) {
          out[name] = "nicht bereit";
          details[name] = (e as Error).message || "Fehler";
        }
      }),
    );
    const value: Readiness = { ok: Object.values(out).every((v) => v === "ok"), checks: out, details, fresh: true };
    // nur merken, wenn sich die Prüfungen währenddessen nicht geändert haben
    if (checks.size === asked) ready = { at: Date.now(), value };
    return value;
  })().finally(() => {
    readyRunning = undefined;
  });
  return readyRunning;
}

// ---------------------------------------------------------------- Dienstzustand

/** Status wie Microsoft serviceHealth (serviceHealthStatus), nur die drei, die eine Probe unterscheiden kann. */
export type ServiceStatus = "serviceOperational" | "serviceDegradation" | "serviceInterruption";

export interface ServiceProbe {
  /** Kennung in der URL (/healthOverviews/{id}) */
  id: string;
  /** Anzeigename (englisch wie bei Microsoft; die Oberfläche übersetzt über die id) */
  service: string;
  /** Unterbau, z. B. "Mailcow" */
  product: string;
  /** wirft bei Störung; darf eine Zusatzangabe liefern (z. B. Version) */
  run: () => Promise<string | void>;
}

export interface ServiceHealth {
  id: string;
  service: string;
  status: ServiceStatus;
  product: string;
  detail: string | null;
  latencyMs: number;
  checkedDateTime: string;
}

const probes = new Map<string, ServiceProbe>();
let cached: { at: number; value: ServiceHealth[] } | undefined;
let running: Promise<ServiceHealth[]> | undefined;

export function addServiceProbe(p: ServiceProbe) {
  probes.set(p.id, p);
  cached = undefined;
}
export function clearServiceProbes() {
  probes.clear();
  cached = undefined;
}

/** Ab dieser Laufzeit gilt ein Dienst als eingeschränkt (antwortet, aber zäh). */
export const SLOW_MS = 3000;

/**
 * Alle Proben parallel, je höchstens timeoutMs; Ergebnis maxAgeMs zwischengespeichert, gleichzeitige Abfragen teilen sich
 * einen Lauf (das Admin Center fragt je offenem Fenster jede Minute).
 */
export async function serviceHealth(opts: { maxAgeMs?: number; timeoutMs?: number; now?: () => number } = {}): Promise<ServiceHealth[]> {
  const { maxAgeMs = 30_000, timeoutMs = 8000, now = Date.now } = opts;
  if (cached && now() - cached.at < maxAgeMs) return cached.value;
  running ??= (async () => {
    const value = await Promise.all(
      [...probes.values()].map(async (p): Promise<ServiceHealth> => {
        const t0 = now();
        let status: ServiceStatus = "serviceOperational";
        let detail: string | null = null;
        try {
          detail = (await within(p.run, timeoutMs)) || null;
        } catch (e) {
          status = "serviceInterruption";
          detail = (e as Error).message || "Fehler";
        }
        const latencyMs = Math.max(0, now() - t0);
        if (status === "serviceOperational" && latencyMs >= SLOW_MS) status = "serviceDegradation";
        return { id: p.id, service: p.service, status, product: p.product, detail, latencyMs, checkedDateTime: new Date(t0).toISOString() };
      }),
    );
    cached = { at: now(), value };
    return value;
  })().finally(() => {
    running = undefined;
  });
  return running;
}
