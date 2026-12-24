// Netzschutz für weitere E-Mail-Konten (fremde IMAP/SMTP-Server, Erkennung): die Graph läuft im RZ in einer DMZ mit
// Wegen zu DC/LDAPS, Keycloak und der Mailcow-API. Ein Benutzer darf sie nicht als Sprungbrett ins eigene Netz nutzen.
// - Name auflösen; jede Antwort muss öffentlich sein (Loopback, privat, Link-Local, CGNAT, ULA, Multicast,
//   Dokumentations- und Übergangsnetze sind gesperrt). Eine gemischte Antwort gilt als Angriff (Rebinding).
// - Verbunden wird mit der geprüften IP, der Name geht als TLS-servername (SNI + Zertifikatsprüfung) mit: ein zweites
//   Auflösen (DNS-Rebinding) findet nicht statt.
// - Nur Ports der Mail-Zustellung durch Benutzer (IMAP 993/143, SMTP 465/587). 25 nicht: das ist der Weg zwischen
//   Mailservern, Einreichung mit Anmeldung gehört auf 465/587, und offen wäre die Graph ein Relais zu jedem Port-25-Server.
// - Ausnahmen (z. B. eigener Server im privaten Netz, Echttest auf dem Entwicklungsserver): EXTERNAL_MAIL_ALLOW_HOSTS, Komma-Liste,
//   standardmässig leer. Die Ausnahme hebt nur die Adressprüfung auf, nicht Ports und TLS-Pflicht.
// Greppbar: "fremdkonto netz".
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { BadRequest, GraphError } from "../errors.js";

export type Security = "tls" | "starttls";
export type Protocol = "imap" | "smtp";

export const ALLOWED_PORTS: Record<Protocol, readonly number[]> = { imap: [993, 143], smtp: [465, 587] };

// getrennte Listen: Node prüft IPv4-Adressen sonst auch gegen IPv6-Regeln (::ffff:0:0/96 würde alles sperren)
const blocked4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked4.addSubnet(net, bits, "ipv4");
const blocked6 = new BlockList();
for (const [net, bits] of [
  ["::", 96], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked6.addSubnet(net, bits, "ipv6");

/** Öffentlich erreichbare Unicast-Adresse? (eingebettete IPv4 in ::ffff:… gilt immer als gesperrt) */
export function isPublicIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return !blocked4.check(ip, "ipv4");
  if (fam === 6) return !blocked6.check(ip, "ipv6");
  return false;
}

/** Hostname wie im DNS (oder IP-Literal); nur Kleinbuchstaben, ohne Punkt am Ende. */
export function normalizeHost(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const h = raw.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!h || h.length > 253) return undefined;
  if (isIP(h)) return h;
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(h) ? h : undefined;
}

export type Resolver = (host: string) => Promise<string[]>;
const systemResolve: Resolver = async (h) => (await lookup(h, { all: true, verbatim: true })).map((a) => a.address);

let resolver: Resolver = systemResolve;
/** Tests: Namensauflösung ersetzen (undefined = System). */
export function setResolver(r: Resolver | undefined) {
  resolver = r ?? systemResolve;
}

/** Ausnahmeliste aus EXTERNAL_MAIL_ALLOW_HOSTS (bei jedem Aufruf gelesen, damit Tests sie setzen können). */
export function allowedHosts(): Set<string> {
  return new Set((process.env.EXTERNAL_MAIL_ALLOW_HOSTS ?? "").split(",").map((s) => normalizeHost(s)).filter((s): s is string => !!s));
}

/**
 * Gesperrt oder nicht auflösbar – nach aussen absichtlich dieselbe Meldung, sonst liesse sich abfragen, welche internen
 * Namen es gibt. status: 400 beim Anlegen/Prüfen, 502 im laufenden Betrieb (DNS-Störung ist dann kein Eingabefehler).
 */
export const HostNotUsable = (host: string, status = 400) => new GraphError(status, "ErrorExternalHostNotAllowed", "mail.externalHostNotUsable", { host });
export function checkPort(protocol: Protocol, port: unknown): number {
  const allowed = ALLOWED_PORTS[protocol];
  if (typeof port !== "number" || !Number.isInteger(port) || !allowed.includes(port))
    throw BadRequest("mail.externalPortNotAllowed", { port: String(port), protocol: protocol.toUpperCase(), allowed: allowed.join(", ") });
  return port;
}

/** Einzig gültige Verschlüsselung je Port: 993/465 direkt TLS, 143/587 STARTTLS (andere Paare gibt es nicht). */
export const SECURITY_OF: Record<Protocol, Record<number, Security>> = { imap: { 993: "tls", 143: "starttls" }, smtp: { 465: "tls", 587: "starttls" } };

/** Port und Verschlüsselung als Paar prüfen (API, Erkennung und als letzte Sperre vor dem Verbinden). */
export function checkPortSecurity(protocol: Protocol, port: unknown, security: unknown): { port: number; security: Security } {
  const p = checkPort(protocol, port);
  const want = SECURITY_OF[protocol][p];
  if (security !== want) throw BadRequest("mail.externalSecurityPort", { protocol: protocol.toUpperCase(), port: p, security: want });
  return { port: p, security: want };
}

export interface Endpoint {
  /** geprüfte IP, mit der verbunden wird */
  address: string;
  /** Name für SNI und Zertifikatsprüfung */
  servername: string;
}

/** Frist für eine Namensauflösung (hängende DNS-Server dürfen keine Anfrage festhalten) */
const dnsTimeoutMs = () => Number(process.env.EXTERNAL_MAIL_DNS_TIMEOUT_MS ?? 5000);

export interface ResolveOptions {
  /** HTTP-Status für gesperrt/nicht auflösbar: 400 beim Anlegen/Prüfen (Standard), 502 im laufenden Betrieb */
  status?: number;
  /** Protokoll-Rückmeldung mit dem eigentlichen Grund (nur intern, nie an den Aufrufer) */
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/**
 * Host auflösen und prüfen; liefert die IP, mit der verbunden werden muss. IPv4 zuerst (Container-Netze haben oft
 * kein IPv6). Wirft ErrorExternalHostNotAllowed (gesperrt oder nicht auflösbar, gleiche Meldung).
 */
export async function resolveEndpoint(hostRaw: string, o: ResolveOptions = {}): Promise<Endpoint> {
  const host = normalizeHost(hostRaw) ?? (/^\s*localhost\.?\s*$/i.test(hostRaw) ? "localhost" : undefined);
  if (!host) throw BadRequest("request.invalidValue", { name: "host" });
  const status = o.status ?? 400;
  const deny = (grund: string) => {
    o.log?.("fremdkonto netz abgelehnt", { host, grund });
    return HostNotUsable(host, status);
  };
  const allow = allowedHosts().has(host);
  if (!allow && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || !host.includes(".") && !isIP(host)))
    throw deny("interner Name");
  let ips: string[];
  try {
    ips = isIP(host) ? [host] : await withTimeout(resolver(host), dnsTimeoutMs());
  } catch {
    throw deny("nicht auflösbar");
  }
  if (!ips.length) throw deny("nicht auflösbar");
  if (!allow && ips.some((ip) => !isPublicIp(ip))) throw deny("nicht öffentliche Adresse");
  const v4 = ips.find((ip) => isIP(ip) === 4);
  return { address: v4 ?? ips[0], servername: host };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("DNS-Zeitüberschreitung")), ms);
    t.unref();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
/** lookup-Funktion für node:https/net: dieselbe Prüfung im Moment des Verbindens (kein Rebinding zwischen Prüfen und Verbinden). */
export function guardedLookup(
  hostname: string,
  options: unknown,
  cb: (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void,
) {
  const all = !!(options && typeof options === "object" && (options as { all?: boolean }).all);
  resolveEndpoint(hostname).then(
    (ep) => (all ? cb(null, [{ address: ep.address, family: isIP(ep.address) }]) : cb(null, ep.address, isIP(ep.address))),
    (e: Error) => cb(Object.assign(new Error(e.message), { code: "EBLOCKED" }), "", 4),
  );
}
