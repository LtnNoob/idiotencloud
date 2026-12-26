// Zugänge zu den Maschinen hinter der Graph. Jede Route bekommt ihre Dienste nur über diese Schnittstelle,
// damit Tests mit Attrappen laufen und die echte Anbindung (Zugangsdaten, App-Passwörter) an einer Stelle liegt.
import type { Caller } from "../auth.js";

/** IMAP/SMTP-Zugang eines Postfachs (Mailcow). */
export interface MailAccess {
  host: string;
  imapPort: number;
  smtpPort: number;
  user: string;
  pass: string;
  secure: boolean;
  /** ManageSieve (4190, STARTTLS); gleiches App-Passwort */
  sievePort?: number;
  /** Absender-Adresse, wenn sie vom Anmeldenamen abweicht (fremdes Konto, z. B. Kundennummer als Benutzer) */
  address?: string;
  /** Weiteres E-Mail-Konto (mail/external.ts): eigener SMTP-Server, TLS erzwungen, eigener kleiner Pool */
  external?: ExternalMailAccess;
}

/** Fremder IMAP/SMTP-Server: host oben ist die geprüfte IP (mail/netguard.ts), servername der Name fürs Zertifikat. */
export interface ExternalMailAccess {
  /** Name in Fehlermeldungen (der fremde IMAP-Host, nie "Mailcow") */
  label: string;
  servername: string;
  /** IMAP über STARTTLS (143, erzwungen) statt direkt TLS (993) */
  starttls: boolean;
  /** Pool-Gruppe (Benutzer + Konto); beim Entfernen des Kontos werden ihre Verbindungen abgemeldet */
  poolTag: string;
  poolMax: number;
  /** SMTP erst beim Senden auflösen und prüfen */
  smtp: () => Promise<{ host: string; servername: string; port: number; secure: boolean; label: string }>;
}

/** CalDAV/CardDAV-Zugang (SOGo). */
export interface DavAccess {
  baseUrl: string; // z. B. https://mail.wolke.example/SOGo/dav/<user>/
  user: string;
  pass: string;
}

/** OpenCloud (LibreGraph, WebDAV) mit Token des Aufrufers, aus der laufenden Anmeldung eines Benutzers oder als App-Token. */
export interface OpenCloudAccess {
  baseUrl: string; // z. B. https://cloud.wolke.example
  token: string;
  /** Keycloak-ID, wenn das Token für diesen Benutzer gilt (nicht das des Aufrufers) */
  userId?: string;
  /** gesetzt: token ist ein OpenCloud-App-Token dieses Benutzers (Anmeldung per Basic statt Bearer) */
  basicUser?: string;
}

/** Wer den Hintergrundzugang braucht: eine Anwendung (App-Token, ohne Anmeldung) statt des Benutzers selbst. */
export interface OpenCloudForOptions {
  app?: string;
}

/** Verzeichnis (Keycloak-Admin-API + AD). */
export interface DirectoryAccess {
  keycloakAdminUrl: string;
  getServiceToken(): Promise<string>;
  /** Profil aus dem AD (Realm ad-verzeichnis, nur lesen); fehlt, wenn nicht eingerichtet (directory/profile.ts) */
  profile?: { keycloakAdminUrl: string; getServiceToken(): Promise<string> };
}

/**
 * mailbox/userId: wie im Pfad /users/{id} (Keycloak-ID, Benutzername oder UPN/Mail); ohne Angabe der Aufrufer selbst.
 * Die echte Umsetzung (backend/real.ts) prüft zusätzlich, dass delegierte Aufrufer nur ihr eigenes Postfach bekommen.
 */
export interface Services {
  mail(caller: Caller, mailbox?: string): Promise<MailAccess>;
  dav(caller: Caller, mailbox?: string): Promise<DavAccess>;
  /**
   * Gilt der Dauer-Zugang zu Postfächern (Zugriff ohne Anmeldung einer Person: Abos, Anwendungen)? Fehlt die Methode
   * (Attrappen), gibt es keine Einschränkung.
   */
  standingMailAccess?(): Promise<boolean>;
  /**
   * Delegiert: Token des Aufrufers (OpenCloud prüft Freigaben selbst). Anwendung: App-Token des Benutzers userId
   * (/users/{id}/drive…, wie die Anwendungsberechtigung bei Microsoft, unabhängig von seiner Anmeldung); ohne userId 501.
   */
  opencloud(caller: Caller, userId?: string): Promise<OpenCloudAccess>;
  /**
   * Hintergrund (Upload-Sitzungen, Webhooks) für den Benutzer (Keycloak-ID): für eine Anwendung (opts.app) das App-Token,
   * sonst das Token aus seiner laufenden Anmeldung (ohne Anmeldung 403).
   */
  opencloudFor(userId: string, opts?: OpenCloudForOptions): Promise<OpenCloudAccess>;
  directory(): Promise<DirectoryAccess>;
  /** Kontingent und Belegung aller Postfächer (Mailcow-API, für Berichte im Admin Center); fehlt in Attrappen ohne Mail */
  mailboxUsage?(): Promise<MailboxUsage[]>;
}

export interface MailboxUsage {
  address: string;
  displayName: string;
  active: boolean;
  /** Bytes; 0 = unbegrenzt, null = unbekannt */
  quota: number | null;
  used: number | null;
  items: number | null;
  created: string | null;
  lastActivity: string | null;
}

let current: Services | undefined;
export function setServices(s: Services) {
  current = s;
}
/** Dienstzugänge, falls eingerichtet (Routen, die auch ohne sie etwas Sinnvolles tun). */
export const servicesIfSet = (): Services | undefined => current;

export function services(): Services {
  if (!current) throw new Error("Dienstzugänge nicht eingerichtet");
  return current;
}
