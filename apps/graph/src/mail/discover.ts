// Servereinstellungen für ein weiteres E-Mail-Konto vorschlagen (wie Outlook/Thunderbird "Konto hinzufügen").
// Reihenfolge: eingebaute Anbieter → Mozilla-ISPDB (autoconfig.thunderbird.net) → autoconfig.<domain> des Anbieters →
// MX-Eintrag (eingebaute Anbieter nach MX-Domain, dann ISPDB der MX-Domain). Jede Abfrage mit Zeitlimit; Abrufe nur
// über https mit geprüfter Adresse (mail/netguard.ts). Das Ergebnis ist nur ein Vorschlag – geprüft wird beim Anlegen.
// Greppbar: "fremdkonto erkennung".
import { resolveMx as dnsResolveMx } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { rootCertificates } from "node:tls";
import { SECURITY_OF, guardedLookup, isPublicIp, type Security } from "./netguard.js";

export interface ServerSuggestion { host: string; port: number; security: Security }

export type DiscoverSource = "builtin" | "ispdb" | "autoconfig" | "mx" | "guess";

export interface Discovery {
  emailAddress: string;
  domain: string;
  source: DiscoverSource;
  /** Name des Anbieters, soweit bekannt */
  provider?: string;
  /** false: Anbieter erlaubt keine Anmeldung per Passwort (z. B. Microsoft-Privatkonten) */
  supported: boolean;
  userName: string;
  imap?: ServerSuggestion;
  smtp?: ServerSuggestion;
  /** Anbieter legt per SMTP gesendete Mails selbst in "Gesendet" ab (Gmail) */
  saveToSentItems: boolean;
  appPasswordRequired: boolean;
  /** Hinweise für die Oberfläche (Schlüssel im Katalog, Text erzeugt die Route) */
  hints: ("appPassword" | "enableImap" | "mailPassword" | "oauthOnly" | "guess")[];
}

interface Provider {
  name: string;
  domains: string[];
  /** MX-Hosts, an denen der Anbieter auch für eigene Domains erkannt wird (Endung) */
  mx?: string[];
  imap?: ServerSuggestion;
  smtp?: ServerSuggestion;
  saveToSentItems?: boolean;
  appPassword?: boolean;
  hints?: Discovery["hints"];
  unsupported?: boolean;
  /** Benutzername nur der Teil vor dem @ */
  localPart?: boolean;
}

const tls = (host: string, port = 993): ServerSuggestion => ({ host, port, security: "tls" });
const sub = (host: string): ServerSuggestion => ({ host, port: 587, security: "starttls" });

export const PROVIDERS: Provider[] = [
  { name: "Gmail", domains: ["gmail.com", "googlemail.com"], mx: ["google.com", "googlemail.com"], imap: tls("imap.gmail.com"), smtp: tls("smtp.gmail.com", 465), saveToSentItems: false, appPassword: true, hints: ["appPassword"] },
  { name: "GMX", domains: ["gmx.de", "gmx.net", "gmx.at", "gmx.ch", "gmx.eu"], imap: tls("imap.gmx.net"), smtp: tls("mail.gmx.net", 465), hints: ["enableImap"] },
  { name: "GMX", domains: ["gmx.com", "gmx.us", "gmx.co.uk", "gmx.fr", "gmx.es"], imap: tls("imap.gmx.com"), smtp: sub("mail.gmx.com"), hints: ["enableImap"] },
  { name: "WEB.DE", domains: ["web.de"], imap: tls("imap.web.de"), smtp: sub("smtp.web.de"), hints: ["enableImap"] },
  { name: "T-Online", domains: ["t-online.de", "magenta.de"], imap: tls("secureimap.t-online.de"), smtp: tls("securesmtp.t-online.de", 465), hints: ["mailPassword"] },
  { name: "Yahoo", domains: ["yahoo.com", "yahoo.de", "yahoo.co.uk", "yahoo.fr", "ymail.com", "rocketmail.com"], mx: ["yahoodns.net"], imap: tls("imap.mail.yahoo.com"), smtp: tls("smtp.mail.yahoo.com", 465), appPassword: true, hints: ["appPassword"] },
  { name: "AOL", domains: ["aol.com", "aol.de"], imap: tls("imap.aol.com"), smtp: tls("smtp.aol.com", 465), appPassword: true, hints: ["appPassword"] },
  { name: "iCloud", domains: ["icloud.com", "me.com", "mac.com"], imap: tls("imap.mail.me.com"), smtp: sub("smtp.mail.me.com"), appPassword: true, hints: ["appPassword"] },
  { name: "Posteo", domains: ["posteo.de", "posteo.net", "posteo.at", "posteo.ch", "posteo.org", "posteo.eu", "posteo.com"], imap: tls("posteo.de"), smtp: sub("posteo.de") },
  { name: "mailbox.org", domains: ["mailbox.org"], mx: ["mailbox.org"], imap: tls("imap.mailbox.org"), smtp: tls("smtp.mailbox.org", 465) },
  { name: "IONOS", domains: ["ionos.de", "ionos.com", "online.de", "1und1.de"], mx: ["ionos.de", "kundenserver.de", "ionos.com"], imap: tls("imap.ionos.de"), smtp: tls("smtp.ionos.de", 465) },
  { name: "freenet", domains: ["freenet.de"], imap: tls("mx.freenet.de"), smtp: sub("mx.freenet.de"), hints: ["enableImap"] },
  { name: "mail.de", domains: ["mail.de"], imap: tls("imap.mail.de"), smtp: tls("smtp.mail.de", 465) },
  // Microsoft hat die Anmeldung per Passwort (IMAP/SMTP Basic Auth) für Privatkonten und Exchange Online abgeschaltet: nur OAuth
  { name: "Microsoft (Outlook.com)", domains: ["outlook.com", "outlook.de", "hotmail.com", "hotmail.de", "live.com", "live.de", "msn.com", "passport.com"], mx: ["protection.outlook.com", "olc.protection.outlook.com"], unsupported: true, hints: ["oauthOnly"] },
];

export const providerFor = (domain: string) => PROVIDERS.find((p) => p.domains.includes(domain));
const providerForMx = (mx: string) => PROVIDERS.find((p) => p.mx?.some((m) => mx === m || mx.endsWith(`.${m}`)));

// ---------------------------------------------------------------- Abrufe
export interface DiscoverDeps {
  /** HTTPS-GET mit Zeitlimit; undefined bei Fehler/Nicht-200 */
  get: (url: string) => Promise<string | undefined>;
  mx: (domain: string) => Promise<string[]>;
}

/** Autoconfig-Dateien sind wenige KB gross; mehr wird nicht gelesen */
export const MAX_BYTES = 32 * 1024;
/** Gesamtfrist je Abruf (Verbinden, TLS, Antwort, Umleitungen zusammen) */
export const GET_DEADLINE_MS = 5000;

/**
 * GET nur über https (Port 443), Adresse im Moment des Verbindens geprüft – auch nach Umleitungen und bei IP-Literalen
 * (dort ruft Node keinen lookup auf) –, höchstens 3 Umleitungen, 32 KB, harte Gesamtfrist. Zertifikate nur gegen die
 * öffentlichen Wurzeln, nicht gegen die interne CA (NODE_EXTRA_CA_CERTS).
 */
export function safeGet(url: string, deadlineMs = GET_DEADLINE_MS, redirects = 3, until = Date.now() + deadlineMs): Promise<string | undefined> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(url); } catch { return resolve(undefined); }
    if (u.protocol !== "https:" || (u.port && u.port !== "443")) return resolve(undefined);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && !isPublicIp(host)) return resolve(undefined);
    const left = until - Date.now();
    if (left <= 0) return resolve(undefined);
    let settled = false;
    const done = (v: string | undefined) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const req = https.get(u, { lookup: guardedLookup as never, ca: [...rootCertificates], headers: { accept: "application/xml, text/xml" } }, (res) => {
      const loc = res.headers.location;
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
        res.resume();
        clearTimeout(timer);
        settled = true;
        return resolve(safeGet(new URL(loc, u).toString(), deadlineMs, redirects - 1, until));
      }
      if (res.statusCode !== 200) { res.resume(); return done(undefined); }
      const chunks: Buffer[] = [];
      let n = 0;
      res.on("data", (c: Buffer) => { n += c.length; if (n > MAX_BYTES) { req.destroy(); done(undefined); } else chunks.push(c); });
      res.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
      res.on("error", () => done(undefined));
    });
    const timer = setTimeout(() => { req.destroy(); done(undefined); }, left);
    timer.unref();
    req.on("error", () => done(undefined));
  });
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref())]);

const defaultDeps: DiscoverDeps = {
  get: (url) => safeGet(url),
  mx: async (d) => (await withTimeout(dnsResolveMx(d), 5000, [])).sort((a, b) => a.priority - b.priority).map((m) => m.exchange.toLowerCase().replace(/\.$/, "")),
};

let deps: DiscoverDeps = defaultDeps;
export function setDiscoverDeps(d: Partial<DiscoverDeps> | undefined) {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

// ---------------------------------------------------------------- Mozilla-Autoconfig (clientConfig v1.1)
interface ParsedConfig { provider?: string; imap?: ServerSuggestion & { user?: string }; smtp?: ServerSuggestion & { user?: string } }

// Lesen ohne rückverfolgende Regex (die Eingabe kommt von autoconfig.<domain>, also von beliebigen Servern):
// nur indexOf/Teilstrings, Laufzeit linear in der Länge.
const lower = (s: string) => s.toLowerCase();

/** Text des ersten <tag>…</tag> (ohne Attribute), gekürzt um Leerraum; fehlt das Ende, undefined. */
function tagText(block: string, tag: string): string | undefined {
  const low = lower(block);
  const open = `<${lower(tag)}>`;
  const i = low.indexOf(open);
  if (i < 0) return undefined;
  const start = i + open.length;
  const end = low.indexOf(`</${lower(tag)}>`, start);
  if (end < 0) return undefined;
  const v = block.slice(start, end);
  return v.includes("<") ? undefined : v.trim();
}

/** Blöcke <kind …type="t"…>…</kind> der Reihe nach; ein Block ohne Ende beendet die Suche. */
function blocks(xml: string, kind: string, type: string): string[] {
  const low = lower(xml);
  const out: string[] = [];
  const open = `<${lower(kind)}`;
  const close = `</${lower(kind)}>`;
  let pos = 0;
  for (;;) {
    const i = low.indexOf(open, pos);
    if (i < 0) break;
    const gt = low.indexOf(">", i);
    if (gt < 0) break;
    const end = low.indexOf(close, gt);
    if (end < 0) break;
    const head = low.slice(i + open.length, gt);
    if (/^\s/.test(head) && head.includes(`type="${lower(type)}"`)) out.push(xml.slice(gt + 1, end));
    pos = end + close.length;
  }
  return out;
}

/** clientConfig-XML lesen (nur das Nötige, ohne XML-Bibliothek); nur verschlüsselte Server mit gültigem Port-Paar. */
export function parseAutoconfig(xml: string, email: string): ParsedConfig | undefined {
  if (!lower(xml).includes("<clientconfig")) return undefined;
  const [local, domain] = [email.slice(0, email.lastIndexOf("@")), email.slice(email.lastIndexOf("@") + 1)];
  const fill = (s: string | undefined) => s?.split("%EMAILADDRESS%").join(email).split("%EMAILLOCALPART%").join(local).split("%EMAILDOMAIN%").join(domain);
  const pick = (kind: "incomingServer" | "outgoingServer", type: "imap" | "smtp") => {
    const found: (ServerSuggestion & { user?: string })[] = [];
    for (const b of blocks(xml, kind, type)) {
      const host = fill(tagText(b, "hostname"))?.toLowerCase();
      const port = Number(tagText(b, "port"));
      const sock = (tagText(b, "socketType") ?? "").toUpperCase();
      const security: Security | undefined = sock === "SSL" ? "tls" : sock === "STARTTLS" ? "starttls" : undefined;
      // nur Paare, die auch beim Anlegen gelten (993/tls, 143/starttls, 465/tls, 587/starttls)
      if (host && security && SECURITY_OF[type][port] === security) found.push({ host, port, security, user: fill(tagText(b, "username")) });
    }
    // direktes TLS vor STARTTLS (wie die Anbieter es meist empfehlen)
    return found.sort((a, b) => (a.security === b.security ? 0 : a.security === "tls" ? -1 : 1))[0];
  };
  const imap = pick("incomingServer", "imap");
  const smtp = pick("outgoingServer", "smtp");
  if (!imap && !smtp) return undefined;
  return { provider: tagText(xml, "displayName") ?? tagText(xml, "displayShortName"), imap, smtp };
}

const strip = (s: ServerSuggestion & { user?: string }): ServerSuggestion => ({ host: s.host, port: s.port, security: s.security });

function fromProvider(email: string, domain: string, p: Provider, source: DiscoverSource): Discovery {
  return {
    emailAddress: email, domain, source, provider: p.name, supported: !p.unsupported,
    userName: p.localPart ? email.slice(0, email.lastIndexOf("@")) : email,
    imap: p.imap, smtp: p.smtp, saveToSentItems: p.saveToSentItems ?? true, appPasswordRequired: !!p.appPassword, hints: p.hints ?? [],
  };
}

function fromConfig(email: string, domain: string, c: ParsedConfig, source: DiscoverSource): Discovery {
  // Gmail-Server hinter eigener Domain (Google Workspace) legen Gesendetes selbst ab
  const google = [c.imap?.host, c.smtp?.host].some((h) => h?.endsWith(".gmail.com") || h?.endsWith(".googlemail.com"));
  return {
    emailAddress: email, domain, source, provider: c.provider, supported: true,
    userName: c.imap?.user ?? c.smtp?.user ?? email,
    imap: c.imap && strip(c.imap), smtp: c.smtp && strip(c.smtp),
    saveToSentItems: !google, appPasswordRequired: google, hints: google ? ["appPassword"] : [],
  };
}

/** Registrierbare Domain grob (letzte zwei bzw. drei Teile bei zweistufigen Endungen wie co.uk). */
function baseDomain(host: string): string[] {
  const parts = host.split(".");
  const out = [parts.slice(-2).join(".")];
  if (parts.length >= 3) out.push(parts.slice(-3).join("."));
  return out;
}

async function ispdb(domain: string, email: string): Promise<ParsedConfig | undefined> {
  const xml = await deps.get(`https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`);
  return xml ? parseAutoconfig(xml, email) : undefined;
}

/** Gesamtfrist der Erkennung über alle Quellen; danach wird nur noch geraten */
export const DISCOVER_DEADLINE_MS = 12_000;

export async function discover(emailRaw: string, deadlineMs = DISCOVER_DEADLINE_MS): Promise<Discovery> {
  const email = emailRaw.trim().toLowerCase();
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const known = providerFor(domain);
  if (known) return fromProvider(email, domain, known, "builtin");
  const until = Date.now() + deadlineMs;
  const late = () => Date.now() >= until;
  // jeder Schritt höchstens bis zur Gesamtfrist
  const capped = <T>(p: Promise<T>, fallback: T) => withTimeout(p, Math.max(0, until - Date.now()), fallback);

  const isp = await capped(ispdb(domain, email), undefined);
  if (isp?.imap) return fromConfig(email, domain, isp, "ispdb");

  if (!late()) {
    const own = await capped(deps.get(`https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`), undefined);
    const ownCfg = own ? parseAutoconfig(own, email) : undefined;
    if (ownCfg?.imap) return fromConfig(email, domain, ownCfg, "autoconfig");
  }

  const mx = late() ? undefined : (await capped(deps.mx(domain).catch(() => [] as string[]), [] as string[]))[0];
  if (mx) {
    const p = providerForMx(mx);
    if (p) return { ...fromProvider(email, domain, p, "mx"), userName: email };
    for (const d of baseDomain(mx)) {
      if (d === domain || late()) continue;
      const c = await capped(ispdb(d, email), undefined);
      if (c?.imap) return fromConfig(email, domain, c, "mx");
    }
  }
  // nichts gefunden: übliche Namen raten (nur Vorschlag, Oberfläche klappt die Serverfelder auf)
  return {
    emailAddress: email, domain, source: "guess", supported: true, userName: email,
    imap: tls(`imap.${domain}`), smtp: sub(`smtp.${domain}`), saveToSentItems: true, appPasswordRequired: false, hints: ["guess"],
  };
}