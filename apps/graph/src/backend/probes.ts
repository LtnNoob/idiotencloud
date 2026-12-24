// Proben für den Dienstzustand im Admin Center (lib/health.ts, /admin/serviceAnnouncement/healthOverviews):
// je angebundenem Dienst ein leichter Aufruf, der zeigt, ob er antwortet – ohne Daten eines Benutzers zu lesen.
import { connect as tcpConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { config as defaultConfig } from "../config.js";
import { addServiceProbe } from "../lib/health.js";
import type { DirectoryWriter } from "../lifecycle/ad.js";
import type { RealServices } from "./real.js";

type Config = typeof defaultConfig;

/** HTTP-Antwort unter 500 zählt als "Dienst antwortet" (401/403 ohne Anmeldung sind in Ordnung). */
async function answers(url: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(7000) });
  await r.body?.cancel().catch(() => {});
  if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
  return r;
}

/** IMAP-Begrüßung ("* OK") abwarten; 993 mit TLS, sonst Klartext bis STARTTLS. */
function imapGreeting(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = port === 993 ? tlsConnect({ host, port, servername: host }) : tcpConnect({ host, port });
    const done = (e?: Error) => { s.destroy(); if (e) reject(e); else resolve(); };
    s.setTimeout(7000, () => done(new Error("IMAP: keine Begrüßung")));
    s.once("error", (e) => done(e));
    s.once("data", (b) => (/^\* (OK|PREAUTH)/.test(b.toString("latin1")) ? done() : done(new Error(`IMAP: ${b.toString("latin1").slice(0, 60).trim()}`))));
  });
}

export function registerServiceProbes(c: Config, deps: { services: RealServices; ping?: () => Promise<void>; writer?: () => DirectoryWriter | undefined }) {
  const issuer = c.oidc.issuer.replace(/\/$/, "");
  addServiceProbe({
    id: "identity",
    service: "Identity and sign-in",
    product: "Keycloak",
    run: async () => {
      const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(7000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await r.json();
    },
  });
  // Admin-API mit dem Dienstkonto: bricht z. B., wenn ein Keycloak-Update neue Scopes verlangt (10.11.2026)
  addServiceProbe({
    id: "directory",
    service: "Directory",
    product: "Keycloak Admin API",
    run: async () => {
      const token = await deps.services.serviceToken();
      const r = await fetch(`${c.keycloak.adminUrl.replace(/\/$/, "")}/users?max=1&briefRepresentation=true`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(7000) });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    },
  });
  addServiceProbe({
    id: "activeDirectory",
    service: "Active Directory",
    product: "AD (LDAPS)",
    run: async () => {
      const w = deps.writer?.();
      if (!w) return "nicht eingerichtet";
      // Suche nach einem Konto, das es nicht gibt: zeigt Bindung und Suche, liest keine Daten
      await w.findUser({ sam: "zustand-probe" });
    },
  });
  addServiceProbe({
    id: "mail",
    service: "Mail",
    product: "Mailcow",
    run: async () => {
      const [version] = await Promise.all([deps.services.mailcow.version(), imapGreeting(c.mail.host, c.mail.imapPort)]);
      return version ? `Mailcow ${version}` : undefined;
    },
  });
  addServiceProbe({
    id: "calendar",
    service: "Calendar and contacts",
    product: "SOGo",
    run: async () => { await answers(`${c.sogoDavUrl.replace(/\/$/, "")}/`, { method: "OPTIONS" }); },
  });
  addServiceProbe({
    id: "files",
    service: "Files and spaces",
    product: "OpenCloud",
    run: async () => { await answers(`${c.opencloudUrl.replace(/\/$/, "")}/status.php`); },
  });
  if (deps.ping) {
    const ping = deps.ping;
    addServiceProbe({ id: "database", service: "Database", product: "SQL Server", run: async () => { await ping(); } });
  }
}
