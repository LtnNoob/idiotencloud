// Einstellungen des Lebenszyklus, ausschließlich aus Umgebungsvariablen (Geheimnisse nie im Code).
// Eigene Datei, damit config.ts unberührt bleibt; server.ts ruft nur startLifecycle() auf.
import { DEFAULT_EXCLUDE, FP_RIGHTS } from "./model.js";
import type { LdapSettings } from "./ad.js";

export type LifecycleMode = "aus" | "trocken" | "scharf";

export interface LifecycleSettings {
  /** aus = kein Abgleich; trocken = nur Plan ins Protokoll; scharf = ausführen */
  mode: LifecycleMode;
  intervalS: number;
  domain: string;
  excludePrefixes: string[];
  rights: string;
  quotaMiB: number;
  aclPruefStunden: number;
  /** Rollen/Gruppen im Token, die Benutzer und Rollen über die Graph pflegen dürfen (delegiert) */
  adminGroups: string[];
  /** erlaubte UPN-Suffixe beim Anlegen */
  upnSuffixes: string[];
  ldap?: LdapSettings;
  mailcow?: { url: string; apiKey: string };
  imap?: { host: string; port: number };
  /** Codex' zuordnung.json einmalig übernehmen (Pfad), falls der Zustand leer ist */
  codexZuordnung?: string;
}

const list = (v: string | undefined, d: string[]) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : d);

export function readSettings(env: NodeJS.ProcessEnv = process.env): LifecycleSettings {
  const base = env.LDAP_BASE_DN ?? "DC=wolke,DC=int";
  const homelab = `OU=Firma,${base}`;
  const ldap: LdapSettings | undefined =
    env.LDAP_BIND_DN && env.LDAP_BIND_PASSWORD
      ? {
          urls: list(env.LDAP_URLS, ["ldaps://dc1.wolke.int", "ldaps://dc2.wolke.int"]),
          caFile: env.LDAP_CA_FILE || undefined,
          baseDn: base,
          usersOu: env.LDAP_USERS_OU ?? `OU=Benutzer,${homelab}`,
          groupsOu: env.LDAP_GROUPS_OU ?? `OU=Gruppen,${homelab}`,
          read: { dn: env.LDAP_BIND_DN, password: env.LDAP_BIND_PASSWORD },
          write: env.LDAP_WRITE_BIND_DN && env.LDAP_WRITE_BIND_PASSWORD ? { dn: env.LDAP_WRITE_BIND_DN, password: env.LDAP_WRITE_BIND_PASSWORD } : undefined,
        }
      : undefined;
  const mode = (env.LIFECYCLE_MODE ?? "trocken") as LifecycleMode;
  return {
    mode: ["aus", "trocken", "scharf"].includes(mode) ? mode : "trocken",
    intervalS: Number(env.LIFECYCLE_INTERVAL_S ?? 300),
    domain: (env.MAIL_DOMAIN ?? "wolke.example").toLowerCase(),
    excludePrefixes: list(env.LIFECYCLE_EXCLUDE_PREFIXES, DEFAULT_EXCLUDE),
    rights: env.LIFECYCLE_FP_RIGHTS ?? FP_RIGHTS,
    quotaMiB: Number(env.LIFECYCLE_QUOTA_MIB ?? 1024),
    aclPruefStunden: Number(env.LIFECYCLE_ACL_PRUEF_STUNDEN ?? 24),
    // Keycloak-Gruppe von AD GR-Plattform-Admins (Broker "ad"/"ad-admin", Claim groups ohne Pfad: tools/keycloak/graph-gruppen-claim.sh)
    adminGroups: list(env.GRAPH_ADMIN_GROUPS, ["plattform-admins"]),
    upnSuffixes: list(env.LDAP_UPN_SUFFIXES, ["wolke.int"]).map((s) => s.toLowerCase()),
    ldap,
    mailcow: env.MAILCOW_URL && env.MAILCOW_API_KEY ? { url: env.MAILCOW_URL, apiKey: env.MAILCOW_API_KEY } : undefined,
    imap: env.MAIL_HOST ? { host: env.MAIL_HOST, port: Number(env.IMAP_PORT ?? 993) } : undefined,
    codexZuordnung: env.LIFECYCLE_CODEX_ZUORDNUNG || undefined,
  };
}
