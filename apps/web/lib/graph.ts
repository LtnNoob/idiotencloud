"use client";
// Zugriff auf die IdiotenCloud Graph aus dem Browser – ausschliesslich über die BFF-Durchreiche /api/graph.
import useSWR, { type SWRConfiguration, mutate as globalMutate } from "swr";

export const GRAPH_BASE = "/api/graph/v1.0";

export interface GraphErrorBody {
  error?: { code?: string; message?: string; innerError?: { "request-id"?: string; date?: string } };
}

export class GraphError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string,
  ) {
    super(message);
  }
  get notImplemented() {
    return this.status === 501 || this.code === "notImplemented";
  }
}

export interface Page<T> {
  value: T[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
  "@odata.count"?: number;
}

/** Absolute Graph-URL (nextLink, uploadUrl, downloadUrl …) auf die Durchreiche umschreiben. */
export function toProxy(url: string): string {
  if (url.startsWith("/api/graph/")) return url;
  const i = url.indexOf("/v1.0/");
  return i >= 0 ? `/api/graph${url.slice(i)}` : url;
}

function resolve(path: string) {
  if (/^https?:/.test(path) || path.startsWith("/api/graph/")) return toProxy(path);
  return `${GRAPH_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

let redirecting = false;
const LOGIN_MARK = "ic_login_redirect";

/**
 * Bei 401 zur Anmeldung, aber höchstens einmal je Minute: kommt direkt nach der Anmeldung wieder 401 (z. B. ein Dienst
 * hinter der Graph lehnt ab), bleibt die Seite mit Fehler stehen, statt endlos zwischen Seite und Keycloak zu springen.
 */
function loginOnce(): boolean {
  try {
    const last = Number(sessionStorage.getItem(LOGIN_MARK) ?? 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(LOGIN_MARK, String(Date.now()));
  } catch { /* ohne Speicher: einmal je Seitenaufruf über "redirecting" */ }
  return true;
}

export interface GraphInit extends Omit<RequestInit, "body"> {
  body?: unknown;
  /** Rohkörper (Datei, Blob) statt JSON */
  raw?: BodyInit;
  /** Antwort nicht als JSON lesen */
  asResponse?: boolean;
  /** Zeiten als UTC anfordern (Standard) */
  utc?: boolean;
}

export async function graph<T = unknown>(path: string, init: GraphInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const prefer = [headers.get("prefer"), init.utc === false ? null : 'outlook.timezone="UTC"'].filter(Boolean).join(", ");
  if (prefer) headers.set("prefer", prefer);
  let body: BodyInit | undefined = init.raw;
  if (init.body !== undefined && body === undefined) {
    body = JSON.stringify(init.body);
    headers.set("content-type", "application/json");
  }
  let res: Response;
  try {
    res = await fetch(resolve(path), { ...init, headers, body, credentials: "same-origin" });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new GraphError(0, "network", (e as Error).message);
  }
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as GraphErrorBody;
    const err = new GraphError(res.status, j.error?.code ?? `http${res.status}`, j.error?.message ?? res.statusText, j.error?.innerError?.["request-id"] ?? res.headers.get("request-id") ?? undefined);
    if (res.status === 401 && typeof window !== "undefined" && !redirecting && loginOnce()) {
      redirecting = true;
      window.location.assign(`/api/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
    }
    throw err;
  }
  if (init.asResponse) return res as unknown as T;
  if (res.status === 204 || res.status === 202 || res.headers.get("content-length") === "0") return undefined as T;
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("json")) return (await res.text()) as unknown as T;
  return (await res.json()) as T;
}

/** Alle Seiten einer Sammlung holen (folgt @odata.nextLink, höchstens max Elemente). */
export async function graphAll<T>(path: string, max = 2000): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = path;
  while (next && out.length < max) {
    const p: Page<T> = await graph<Page<T>>(next);
    out.push(...(p.value ?? []));
    next = p["@odata.nextLink"];
  }
  return out;
}

const fetcher = (path: string) => graph(path);

/** SWR-Haken für einen Graph-Pfad; null = nicht laden. */
export function useGraph<T>(path: string | null, cfg?: SWRConfiguration<T, GraphError>) {
  return useSWR<T, GraphError>(path, fetcher as (p: string) => Promise<T>, { revalidateOnFocus: true, shouldRetryOnError: (e: unknown) => !(e instanceof GraphError) || e.status >= 500, errorRetryCount: 2, ...cfg });
}

/** Alle gecachten Pfade, die mit prefix beginnen, neu laden. */
export function revalidate(prefix: string) {
  return globalMutate((key) => typeof key === "string" && key.startsWith(prefix));
}

/** Graph-Zeit ({dateTime, timeZone}) in ein Date. Ohne Zonenangabe gilt UTC (wir fordern UTC an). */
export function graphDate(v: { dateTime?: string; timeZone?: string } | string | null | undefined): Date | undefined {
  if (!v) return undefined;
  const s = typeof v === "string" ? v : v.dateTime;
  if (!s) return undefined;
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return new Date(s);
  return new Date(s.replace(/(\.\d{3})\d*$/, "$1") + "Z");
}

/** Wandzeit in der Zone tz -> {dateTime, timeZone} für die Graph (z. B. neue Termine). */
export function toGraphDateTime(d: Date, timeZone: string): { dateTime: string; timeZone: string } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return { dateTime: `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}:${g("second")}`, timeZone };
}
