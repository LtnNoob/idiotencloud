// Adapter-Schnittstelle zum Postfach. Die Routen sprechen nur hiermit; die echte Umsetzung (imap.ts)
// nutzt imapflow + nodemailer, Tests nutzen die Attrappe (fake.ts).
import type { Readable } from "node:stream";

/** Teilmenge der IMAP-SEARCH-Kriterien, Form wie imapflow (SearchObject). */
export interface SearchCriteria {
  all?: boolean;
  seen?: boolean;
  flagged?: boolean;
  draft?: boolean;
  answered?: boolean;
  from?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  /** UID-Menge, z. B. "7" oder "1:5,9" */
  uid?: string;
  body?: string;
  text?: string;
  since?: Date;
  before?: Date;
  sentSince?: Date;
  sentBefore?: Date;
  keyword?: string;
  unKeyword?: string;
  header?: Record<string, string>;
  or?: SearchCriteria[];
  not?: SearchCriteria;
}

export interface FolderInfo {
  path: string;
  /** letzter Teil des Pfads */
  name: string;
  delimiter: string;
  /** IMAP SPECIAL-USE, z. B. "\\Sent" */
  specialUse?: string;
  /** liegt in einem fremden/geteilten Namensraum (NAMESPACE other/shared, z. B. "Shared/…"), nicht im eigenen Baum */
  foreign?: boolean;
  /** bei foreign: Präfix des Namensraums (z. B. "Shared/"); dahinter folgt das Postfach, dann dessen Ordner */
  sharedPrefix?: string;
}

export interface FolderStatus {
  uidValidity: number;
  messages: number;
  unseen: number;
  /** CONDSTORE; fehlt, wenn der Server es nicht kann */
  highestModseq?: number;
}

export interface RawMessage {
  uid: number;
  flags: string[];
  internalDate: Date;
  size: number;
  source: Buffer;
  modseq?: number;
}

export interface SearchHit {
  uid: number;
  date: Date;
}

export interface MailBackend {
  /** Adresse des Postfachs (Absender beim Senden) */
  readonly address: string;
  /** true, sobald in dieser Anfrage eine Anmeldung am Server gelungen ist (fehlt = unbekannt) */
  readonly connected?: boolean;
  /** Präfix des persönlichen Namensraums (z. B. "INBOX."), nach der ersten Verbindung bekannt */
  readonly namespacePrefix?: string;
  listFolders(): Promise<FolderInfo[]>;
  status(path: string): Promise<FolderStatus>;
  createFolder(path: string): Promise<void>;
  renameFolder(from: string, to: string): Promise<void>;
  deleteFolder(path: string): Promise<void>;
  search(path: string, criteria: SearchCriteria): Promise<SearchHit[]>;
  /**
   * maxSourceBytes: nur so viele Bytes der Rohmail holen (size bleibt die volle Grösse);
   * source: false = gar keinen Quelltext (source leer), nur Flags, Datum, Grösse
   */
  fetch(path: string, uids: number[], opts?: { maxSourceBytes?: number; source?: false }): Promise<RawMessage[]>;
  /**
   * Nur ausgewählte Kopfzeilen (BODY.PEEK[HEADER.FIELDS (...)]) für viele Nachrichten auf einmal, z. B. für die
   * Einordnung Relevant/Sonstige oder die Personenliste; billig auch bei grossen Ordnern.
   */
  headerFields(path: string, uids: number[], fields: string[]): Promise<{ uid: number; date: Date; headers: Buffer }[]>;
  /**
   * Rohmail als Datenstrom (grosse Nachrichten/Anhänge ohne alles in den Speicher zu laden).
   * Der Adapter darf erst geschlossen werden, wenn der Strom zu Ende gelesen ist. undefined = UID fehlt.
   */
  openSource(path: string, uid: number): Promise<Readable | undefined>;
  addFlags(path: string, uids: number[], flags: string[]): Promise<void>;
  removeFlags(path: string, uids: number[], flags: string[]): Promise<void>;
  /** liefert alte UID -> neue UID */
  move(path: string, uids: number[], dest: string): Promise<Map<number, number>>;
  copy(path: string, uids: number[], dest: string): Promise<Map<number, number>>;
  append(path: string, raw: Buffer, flags: string[], date?: Date): Promise<{ uid: number; uidValidity: number }>;
  /** \Deleted setzen + UID EXPUNGE */
  expunge(path: string, uids: number[]): Promise<void>;
  /** UIDs, deren MODSEQ grösser als modseq ist (CONDSTORE CHANGEDSINCE) */
  changedSince(path: string, modseq: number): Promise<number[]>;
  send(raw: Buffer, envelope: { from: string; to: string[] }): Promise<void>;
  close(): Promise<void>;
}
