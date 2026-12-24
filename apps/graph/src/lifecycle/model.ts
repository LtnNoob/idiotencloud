// Datenmodell des Lebenszyklus: Soll (AD), Ist (Mailcow, Dovecot-ACL, OpenCloud), Zustand (KvStore), Plan.

/** Person aus der Benutzer-OU des AD. */
export interface AdPerson {
  /** objectGUID in Microsoft-Schreibweise (klein) – stabile Zuordnung, überlebt Umbenennungen */
  guid: string;
  dn: string;
  sam: string;
  upn?: string;
  givenName?: string;
  sn?: string;
  displayName?: string;
  mail?: string;
  /** userAccountControl Bit 2 (ACCOUNTDISABLE) nicht gesetzt */
  enabled: boolean;
  /** accountExpires in der Vergangenheit */
  expired: boolean;
  /** direkte Gruppen (DNs) */
  memberOf?: string[];
  createdDateTime?: string;
}

/** Rolle = AD-Gruppe GR-FP-<lokalteil>: Mitglieder bekommen Zugriff auf das Funktionspostfach + „Senden als". */
export interface AdRole {
  guid: string;
  dn: string;
  cn: string;
  localPart: string;
  mail?: string;
  displayName?: string;
  description?: string;
  /** GUIDs der Mitglieder (Personen, verschachtelt aufgelöst) */
  members: string[];
}

export interface AdSnapshot {
  persons: AdPerson[];
  roles: AdRole[];
}

export interface MailboxIst {
  address: string;
  name: string;
  /** Mailcow: 1 aktiv, 0 inaktiv, 2 Anmeldung verboten (Empfang läuft) */
  active: number;
  authsource: string;
  senderAcl: string[];
  tags: string[];
}

export interface AliasIst {
  address: string;
  goto: string[];
  active: boolean;
}

/** IMAP-ACL eines Postfachs: Ordner → Kennung → Rechte (RFC 4314, Buchstaben). */
export type AclMap = Record<string, Record<string, string>>;

export interface IstSnapshot {
  mailboxes: MailboxIst[];
  aliases: AliasIst[];
  /**
   * ACL je Funktionspostfach. Fehlt ein Postfach, ist sein Ist unbekannt (→ acl.abgleichen);
   * "unveraendert" = zuletzt geprüft, Soll seitdem gleich (kein IMAP-Zugriff nötig).
   */
  acl: Record<string, AclMap | "unveraendert">;
  /** vorhandene OpenCloud-Benutzernamen; undefined = nicht geprüft */
  opencloud?: string[];
}

/** Gemerkte Zuordnung objectGUID → Postfach (überlebt Umbenennungen). */
export interface PersonState {
  guid: string;
  sam: string;
  dn: string;
  mail: string;
  /** frühere Adressen; bleiben als Alias auf dem Postfach */
  alteAdressen: string[];
  gesperrt?: boolean;
  seit: string;
}

export interface RoleState {
  guid: string;
  cn: string;
  adresse: string;
  /** zuletzt durchgesetzte Zuständige (Adressen) und Zeitpunkt der letzten echten ACL-Prüfung */
  zustaendige?: string[];
  geprueft?: string;
}

export interface LifecycleState {
  persons: Record<string, PersonState>;
  roles: Record<string, RoleState>;
}

interface StepBase {
  /** GUIDs und Adressen, die der Schritt berührt (Filter „nur dieser Benutzer", Fehler-Abhängigkeiten) */
  betrifft: string[];
  grund: string;
}

export type Step = StepBase &
  (
    | { art: "zuordnung.uebernehmen"; guid: string; sam: string; adresse: string; gesperrt?: boolean }
    | { art: "ad.mail"; guid: string; dn: string; von: string | null; nach: string }
    | { art: "postfach.umbenennen"; guid: string; alt: string; neu: string }
    | { art: "postfach.anlegen"; guid: string; adresse: string; name: string }
    | { art: "fp.anlegen"; adresse: string; name: string; gruppe: string }
    | { art: "alias.anlegen"; adresse: string; ziel: string }
    | { art: "postfach.authsource"; adresse: string; von: string; nach: "keycloak" | "mailcow" }
    | { art: "postfach.aktivieren"; adresse: string; von: number }
    | { art: "postfach.name"; adresse: string; von: string; nach: string }
    | { art: "senden-als.setzen"; adresse: string; von: string[]; nach: string[] }
    | { art: "acl.setzen"; postfach: string; ordner: string; wer: string; rechte: string; vorher: string | null }
    | { art: "acl.entfernen"; postfach: string; ordner: string; wer: string; vorher: string }
    | { art: "acl.abgleichen"; postfach: string; soll: string[]; rechte: string }
    | { art: "postfach.sperren"; adresse: string; guid: string }
  );

export type StepArt = Step["art"];

export interface Konflikt {
  /** sAMAccountName bzw. Gruppenname */
  wer: string;
  adresse?: string;
  grund: string;
}

/** Ergebnis der Soll-Berechnung je Person/Rolle – Grundlage für die Zustandspflege nach der Ausführung. */
export interface PersonSoll {
  guid: string;
  sam: string;
  dn: string;
  adresse?: string;
  aktiv: boolean;
  /** frühere Adresse, falls in diesem Lauf umbenannt wird */
  alt?: string;
  konflikt?: boolean;
}

export interface RoleSoll {
  guid: string;
  cn: string;
  adresse: string;
  zustaendige: string[];
  /** Rolle existiert im AD nicht mehr (nur noch im Zustand) */
  entfernt?: boolean;
  konflikt?: boolean;
}

export interface Plan {
  schritte: Step[];
  konflikte: Konflikt[];
  hinweise: string[];
  personen: PersonSoll[];
  rollen: RoleSoll[];
}

export interface PlanConfig {
  domain: string;
  /** sAMAccountName-Präfixe, die nie ein Postfach bekommen (adm-, svc-, test-) */
  excludePrefixes: string[];
  /** Rechte der Zuständigen auf allen Ordnern eines Funktionspostfachs (RFC 4314) */
  rights: string;
}

/** Alle Rechte außer „a" (ACL verwalten): Zugriff auf alle Ordner wie Exchange-Vollzugriff. */
export const FP_RIGHTS = "lrswipkxte";
export const DEFAULT_EXCLUDE = ["adm-", "adm_", "svc-", "svc_", "test-", "test_"];
