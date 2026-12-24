// Attrappe des MailBackend für Tests: Ordner und Nachrichten im Speicher, einfache SEARCH-Auswertung.
import { Readable } from "node:stream";
import { decodeUidSet } from "./ids.js";
import type { FolderInfo, FolderStatus, MailBackend, RawMessage, SearchCriteria, SearchHit } from "./types.js";

interface FMsg {
  uid: number;
  flags: Set<string>;
  date: Date;
  source: Buffer;
  modseq: number;
}
interface FBox {
  info: FolderInfo;
  uidValidity: number;
  uidNext: number;
  msgs: FMsg[];
}

export class FakeMailBackend implements MailBackend {
  readonly boxes = new Map<string, FBox>();
  readonly sent: { raw: Buffer; envelope: { from: string; to: string[] } }[] = [];
  private modseq = 1;
  /** über alle Attrappen fortlaufend (wie echte UIDVALIDITY): Merker je UID dürfen nicht zwischen Tests kollidieren */
  private static validityNext = 1000;
  private get validity() { return FakeMailBackend.validityNext; }
  private set validity(v: number) { FakeMailBackend.validityNext = v; }

  /** wie ImapBackend.connected: hier immer "angemeldet", Tests können es abschalten */
  connected = true;
  /** Präfix des persönlichen Namensraums (Tests für Server wie Courier/Cyrus mit "INBOX.") */
  namespacePrefix?: string;
  /** Testhilfe: APPEND in diese Ordner scheitert (z. B. Gesendet nach dem Versand) */
  readonly failAppend = new Set<string>();
  /** Testhilfe: CREATE scheitert (z. B. Server erlaubt Ordner nur unter dem Namensraum-Präfix) */
  failCreate?: (path: string) => boolean;

  constructor(readonly address = "alex@wolke.example") {
    this.addFolder("INBOX", "\\Inbox");
    this.addFolder("Drafts", "\\Drafts");
    this.addFolder("Sent", "\\Sent");
    this.addFolder("Trash", "\\Trash");
    this.addFolder("Junk", "\\Junk");
    this.addFolder("Archive", "\\Archive");
  }

  addFolder(path: string, specialUse?: string) {
    const i = path.lastIndexOf("/");
    this.boxes.set(path, {
      info: { path, name: i < 0 ? path : path.slice(i + 1), delimiter: "/", specialUse },
      uidValidity: this.validity++,
      uidNext: 1,
      msgs: [],
    });
  }

  /**
   * Testhilfe: Ordner eines anderen Postfachs, auf das dieser Benutzer eine ACL hat – wie Dovecot ihn im geteilten
   * Namensraum listet ("Shared/<postfach>/<ordner>", ohne SPECIAL-USE wie bei Mailcow). Liefert den vollen Pfad.
   */
  addSharedFolder(address: string, folder: string, specialUse?: string): string {
    const path = `Shared/${address}/${folder}`;
    this.addFolder(path, specialUse);
    this.boxes.get(path)!.info = { ...this.boxes.get(path)!.info, foreign: true, sharedPrefix: "Shared/" };
    return path;
  }

  private box(path: string): FBox {
    const b = this.boxes.get(path);
    if (!b) throw new Error(`Ordner ${path} fehlt`);
    return b;
  }

  /** Testhilfe: Rohmail direkt einlegen */
  put(path: string, raw: string | Buffer, flags: string[] = [], date = new Date()): number {
    const b = this.box(path);
    const uid = b.uidNext++;
    b.msgs.push({ uid, flags: new Set(flags), date, source: Buffer.isBuffer(raw) ? raw : Buffer.from(raw.replace(/\r?\n/g, "\r\n")), modseq: ++this.modseq });
    return uid;
  }

  async listFolders() {
    return [...this.boxes.values()].map((b) => b.info);
  }
  async status(path: string): Promise<FolderStatus> {
    const b = this.box(path);
    return { uidValidity: b.uidValidity, messages: b.msgs.length, unseen: b.msgs.filter((m) => !m.flags.has("\\Seen")).length, highestModseq: this.modseq };
  }
  async createFolder(path: string) {
    if (this.boxes.has(path)) throw new Error("existiert");
    if (this.failCreate?.(path)) throw new Error("CREATE abgelehnt");
    this.addFolder(path);
  }
  async renameFolder(from: string, to: string) {
    for (const [p, b] of [...this.boxes]) {
      if (p === from || p.startsWith(from + "/")) {
        this.boxes.delete(p);
        const np = to + p.slice(from.length);
        const i = np.lastIndexOf("/");
        b.info = { ...b.info, path: np, name: i < 0 ? np : np.slice(i + 1) };
        this.boxes.set(np, b);
      }
    }
  }
  async deleteFolder(path: string) {
    this.box(path);
    this.boxes.delete(path);
  }

  private header(m: FMsg, name: string): string {
    const head = m.source.toString("utf8").split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    const re = new RegExp(`^${name}:\\s*(.*)$`, "im");
    return re.exec(head)?.[1] ?? "";
  }

  private match(m: FMsg, c: SearchCriteria): boolean {
    const has = (s: string, v: string) => s.toLowerCase().includes(v.toLowerCase());
    const day = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    if (c.seen !== undefined && m.flags.has("\\Seen") !== c.seen) return false;
    if (c.flagged !== undefined && m.flags.has("\\Flagged") !== c.flagged) return false;
    if (c.draft !== undefined && m.flags.has("\\Draft") !== c.draft) return false;
    if (c.answered !== undefined && m.flags.has("\\Answered") !== c.answered) return false;
    if (c.from !== undefined && !has(this.header(m, "From"), c.from)) return false;
    if (c.to !== undefined && !has(this.header(m, "To"), c.to)) return false;
    if (c.cc !== undefined && !has(this.header(m, "Cc"), c.cc)) return false;
    if (c.bcc !== undefined && !has(this.header(m, "Bcc"), c.bcc)) return false;
    if (c.uid !== undefined && !decodeUidSet(c.uid).includes(m.uid)) return false;
    if (c.subject !== undefined && !has(this.header(m, "Subject"), c.subject)) return false;
    if (c.body !== undefined && !has(m.source.toString("utf8").split(/\r?\n\r?\n/).slice(1).join("\n"), c.body)) return false;
    if (c.text !== undefined && !has(m.source.toString("utf8"), c.text)) return false;
    if (c.since && day(m.date) < day(c.since)) return false;
    if (c.before && day(m.date) >= day(c.before)) return false;
    if (c.keyword !== undefined && !m.flags.has(c.keyword)) return false;
    if (c.unKeyword !== undefined && m.flags.has(c.unKeyword)) return false;
    for (const [k, v] of Object.entries(c.header ?? {})) if (!has(this.header(m, k), v)) return false;
    if (c.or && !c.or.some((x) => this.match(m, x))) return false;
    if (c.not && this.match(m, c.not)) return false;
    return true;
  }

  lastCriteria?: SearchCriteria;
  /** letzte Suche je Ordner (die Einordnung Relevant/Sonstige sucht zusätzlich in Gesendet) */
  readonly criteriaByPath = new Map<string, SearchCriteria>();
  async search(path: string, c: SearchCriteria): Promise<SearchHit[]> {
    this.lastCriteria = c;
    if (!c.keyword) this.criteriaByPath.set(path, c);
    return this.box(path).msgs.filter((m) => this.match(m, c)).map((m) => ({ uid: m.uid, date: m.date }));
  }
  /** Testhilfe: geholte Quelltext-Bytes (ganz bzw. teilweise) – Markieren soll keinen Quelltext holen */
  sourceBytesFetched = 0;
  /** Testhilfe: wie oft die ganze Rohmail geholt wurde */
  fullFetches = 0;
  async fetch(path: string, uids: number[], opts: { maxSourceBytes?: number; source?: false } = {}): Promise<RawMessage[]> {
    return this.box(path)
      .msgs.filter((m) => uids.includes(m.uid))
      .map((m) => {
        const source = opts.source === false ? Buffer.alloc(0) : opts.maxSourceBytes !== undefined ? m.source.subarray(0, opts.maxSourceBytes) : m.source;
        this.sourceBytesFetched += source.length;
        if (opts.source !== false && opts.maxSourceBytes === undefined) this.fullFetches++;
        return { uid: m.uid, flags: [...m.flags], internalDate: m.date, size: m.source.length, modseq: m.modseq, source };
      });
  }
  /** Testhilfe: zählt Kopfzeilen-Abrufe (Einordnung soll Ergebnisse wiederverwenden) */
  headerFetches = 0;
  async headerFields(path: string, uids: number[], fields: string[]) {
    this.headerFetches++;
    const want = new Set(fields.map((f) => f.toLowerCase()));
    return this.box(path).msgs.filter((m) => uids.includes(m.uid)).map((m) => {
      const head = m.source.toString("utf8").split(/\r?\n\r?\n/)[0];
      const lines = head.split(/\r?\n(?![ \t])/).filter((l) => want.has(l.slice(0, l.indexOf(":")).trim().toLowerCase()));
      return { uid: m.uid, date: m.date, headers: Buffer.from(lines.join("\r\n") + "\r\n\r\n") };
    });
  }
  /** Testhilfe: zählt geöffnete Datenströme */
  streamsOpened = 0;
  async openSource(path: string, uid: number) {
    const m = this.box(path).msgs.find((x) => x.uid === uid);
    if (!m) return undefined;
    this.streamsOpened++;
    // in Stücken liefern, wie IMAP-Teilabrufe
    const chunks: Buffer[] = [];
    for (let i = 0; i < m.source.length; i += 64 * 1024) chunks.push(m.source.subarray(i, i + 64 * 1024));
    return Readable.from(chunks);
  }
  async addFlags(path: string, uids: number[], flags: string[]) {
    for (const m of this.box(path).msgs) if (uids.includes(m.uid)) { flags.forEach((f) => m.flags.add(f)); m.modseq = ++this.modseq; }
  }
  async removeFlags(path: string, uids: number[], flags: string[]) {
    for (const m of this.box(path).msgs) if (uids.includes(m.uid)) { flags.forEach((f) => m.flags.delete(f)); m.modseq = ++this.modseq; }
  }
  async copy(path: string, uids: number[], dest: string) {
    const map = new Map<number, number>();
    for (const m of this.box(path).msgs.filter((x) => uids.includes(x.uid))) map.set(m.uid, this.put(dest, m.source, [...m.flags], m.date));
    return map;
  }
  async move(path: string, uids: number[], dest: string) {
    const map = await this.copy(path, uids, dest);
    await this.expunge(path, uids);
    return map;
  }
  async append(path: string, raw: Buffer, flags: string[], date?: Date) {
    if (this.failAppend.has(path)) throw new Error("APPEND abgelehnt");
    const uid = this.put(path, raw, flags, date ?? new Date());
    return { uid, uidValidity: this.box(path).uidValidity };
  }
  async expunge(path: string, uids: number[]) {
    const b = this.box(path);
    b.msgs = b.msgs.filter((m) => !uids.includes(m.uid));
    this.modseq++;
  }
  async changedSince(path: string, modseq: number) {
    return this.box(path).msgs.filter((m) => m.modseq > modseq).map((m) => m.uid);
  }
  async send(raw: Buffer, envelope: { from: string; to: string[] }) {
    this.sent.push({ raw, envelope });
  }
  async close() {}
}
