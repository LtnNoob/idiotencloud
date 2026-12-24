// Netzschutz für Webhooks der Abonnements (notificationUrl, lifecycleNotificationUrl): die Graph läuft im RZ in einer
// DMZ mit Wegen zu DC/LDAPS, Keycloak und der Mailcow-API. Ein Benutzer darf sie nicht als Sprungbrett ins eigene Netz
// nutzen (Pentest 13.12.2026, F-16: über die Wartezeit der Prüf-Anfrage liessen sich interne Dienste abtasten).
// - Sperrliste wie bei den weiteren E-Mail-Konten (mail/netguard.ts isPublicIp: Loopback, privat, Link-Local, CGNAT,
//   ULA, Multicast, Dokumentations- und Übergangsnetze); gemischte DNS-Antwort = gesperrt (Rebinding)
// - Prüfung beim Anlegen/Ändern (webhookHostProblem: IP-Literale, interne Namen) UND im Moment jedes Verbindens
//   (webhookFetch mit eigener lookup-Funktion: kein zweites Auflösen zwischen Prüfen und Verbinden)
// - keine Umleitungen, höchstens 64 KB Antwort
// - Ausnahmen (eigener Empfänger im privaten Netz, Echttest): WEBHOOK_ALLOW_HOSTS, Komma-Liste, standardmässig leer
// Greppbar: "webhook netz".
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { isPublicIp } from "../mail/netguard.js";

/** Ausnahmeliste aus WEBHOOK_ALLOW_HOSTS (bei jedem Aufruf gelesen, damit Tests sie setzen können). */
export function webhookAllowedHosts(): Set<string> {
  return new Set((process.env.WEBHOOK_ALLOW_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "")).filter(Boolean));
}

const internalName = (h: string) =>
  h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || (!h.includes(".") && !isIP(h));

/** Vorprüfung ohne DNS (beim Anlegen/Ändern und vor jedem Verbinden): Grund der Ablehnung oder undefined. */
export function webhookHostProblem(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return "keine URL"; }
  const raw = u.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (webhookAllowedHosts().has(raw)) return undefined;
  if (u.username || u.password) return "Anmeldedaten in der URL";
  if (isIP(raw)) return isPublicIp(raw) ? undefined : "nicht öffentliche Adresse";
  if (internalName(raw)) return "interner Name";
  return undefined;
}

export class BlockedAddressError extends Error {
  readonly code = "EBLOCKED";
  constructor(readonly host: string, readonly grund: string) {
    super(`webhook netz gesperrt: ${host} (${grund})`);
  }
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;

/** lookup für node:http(s): alle Adressen müssen öffentlich sein (ausser der Host steht in der Ausnahmeliste). */
export function webhookLookup(hostname: string, options: unknown, cb: LookupCb) {
  const all = !!(options && typeof options === "object" && (options as { all?: boolean }).all);
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const allow = webhookAllowedHosts().has(host);
  if (!allow && internalName(host)) return cb(new BlockedAddressError(host, "interner Name"), "", 4);
  lookup(host, { all: true, verbatim: true }, (err, list) => {
    if (err) return cb(err, "", 4);
    if (!list.length) return cb(new BlockedAddressError(host, "nicht auflösbar"), "", 4);
    if (!allow && list.some((a) => !isPublicIp(a.address))) return cb(new BlockedAddressError(host, "nicht öffentliche Adresse"), "", 4);
    const pick = list.find((a) => a.family === 4) ?? list[0];
    if (all) cb(null, [pick]);
    else cb(null, pick.address, pick.family);
  });
}

const MAX_BODY = 64 * 1024;

/** fetch-Ersatz für Webhooks: Netzschutz beim Verbinden, keine Umleitungen, Antwort höchstens 64 KB (als Text). */
export function webhookFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let u: URL;
    try { u = new URL(input instanceof Request ? input.url : String(input)); } catch (e) { return reject(e); }
    if (u.protocol !== "https:" && u.protocol !== "http:") return reject(new TypeError(`webhook netz: Schema ${u.protocol} nicht erlaubt`));
    // IP-Literale löst Node nicht auf (lookup wird übergangen) – deshalb hier vorab
    const problem = webhookHostProblem(u.toString());
    if (problem) return reject(new BlockedAddressError(u.hostname, problem));
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const body = init.body == null ? undefined : String(init.body);
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, { method: init.method ?? "GET", headers, lookup: webhookLookup as never, signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        const st = res.statusCode ?? 502;
        const status = st < 200 || st > 599 ? 502 : st;
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(new Response([204, 205, 304].includes(status) ? null : text, { status }));
      };
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
        else { done(); res.destroy(); }
      });
      res.on("end", done);
      res.on("close", done);
      res.on("error", (e) => { if (!finished) { finished = true; reject(e); } });
    });
    req.on("error", reject);
    req.end(body);
  });
}
