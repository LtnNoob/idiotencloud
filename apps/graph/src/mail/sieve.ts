// mailboxSettings + messageRules über Sieve (Dovecot Pigeonhole, ManageSieve).
//
// Ablage: ein eigenes Skript "idiotencloud-graph". Der Graph-Zustand steht als JSON-Kommentar im Skript,
// der ausführbare Teil wird daraus erzeugt. Fremde Skripte (vor allem "sogo", das SOGo bei jedem Speichern
// seiner Einstellungen neu schreibt und aktiviert) werden NIE geändert oder gelöscht:
// - Das Graph-Skript wird das aktive Skript und bindet das bisher aktive Fremdskript per
//   `include :personal :optional` ein. SOGo-Filter, -Weiterleitung und -Abwesenheit bleiben damit wirksam.
// - Graph liest das Fremdskript mit: dessen Abwesenheit erscheint in automaticRepliesSetting, solange Graph
//   die Abwesenheit nicht selbst gesetzt hat; dessen Filter erscheinen als eine schreibgeschützte Regel.
// - Setzt Graph die Abwesenheit, während das Fremdskript selbst eine enthält, bindet Graph eine Kopie des
//   Fremdskripts ohne vacation-Befehl ein ("idiotencloud-graph-fremd"), damit nie zwei Abwesenheitsnotizen laufen.
// - Wer zuletzt schreibt, gewinnt: Hat SOGo sein Skript nach Graph geändert und darin eine Abwesenheit
//   eingeschaltet, gilt wieder die SOGo-Abwesenheit. SOGo aktiviert beim Speichern sein eigenes Skript;
//   Graph stellt beim nächsten Zugriff die Einbindung wieder her (Selbstheilung).
import { createHash } from "node:crypto";
import { GraphError, Upstream, intern } from "../errors.js";
import { text } from "../i18n/index.js";
import { graphToUtc } from "../dav/tz.js";
import { ManageSieve, SieveError, type ManageSieveOptions } from "./managesieve.js";
import { looksLikeHtml, stripTags } from "./html.js";

export const GRAPH_SCRIPT = "idiotencloud-graph";
export const GRAPH_FOREIGN_COPY = "idiotencloud-graph-fremd";

export interface DateTimeTimeZone {
  dateTime: string;
  timeZone: string;
}

export interface AutomaticRepliesSetting {
  status: "disabled" | "alwaysEnabled" | "scheduled";
  externalAudience: "none" | "contactsOnly" | "all";
  internalReplyMessage: string;
  externalReplyMessage: string;
  scheduledStartDateTime: DateTimeTimeZone;
  scheduledEndDateTime: DateTimeTimeZone;
}

export interface MessageRule {
  id: string;
  displayName: string;
  sequence: number;
  isEnabled: boolean;
  hasError: boolean;
  isReadOnly: boolean;
  conditions: {
    fromAddresses?: { emailAddress: { name?: string; address: string } }[];
    senderContains?: string[];
    subjectContains?: string[];
  };
  actions: {
    moveToFolder?: string;
    markAsRead?: boolean;
    stopProcessingRules?: boolean;
  };
}

export interface MailPrefs {
  timeZone: string;
  language: { locale: string; displayName: string };
}

export interface SieveState {
  prefs: MailPrefs;
  /** true: die Sprache steht im Skript (sonst gilt die Voreinstellung des Postfachs); wird nicht geschrieben */
  languageStored?: boolean;
  vacation: AutomaticRepliesSetting;
  rules: MessageRule[];
  /** true: Graph hat die Abwesenheit gesetzt und sie gilt (eine Abwesenheit im Fremdskript wird entschärft) */
  vacationByGraph: boolean;
  /** eingebundenes Fremdskript und sein Fingerabdruck beim letzten Schreiben durch Graph */
  foreign?: { name: string; hash: string };
}

export const DEFAULT_STATE = (): SieveState => ({
  prefs: { timeZone: "W. Europe Standard Time", language: { locale: "de-DE", displayName: "Deutsch (Deutschland)" } },
  vacation: {
    status: "disabled",
    externalAudience: "all",
    internalReplyMessage: "",
    externalReplyMessage: "",
    scheduledStartDateTime: { dateTime: "", timeZone: "UTC" },
    scheduledEndDateTime: { dateTime: "", timeZone: "UTC" },
  },
  rules: [],
  vacationByGraph: false,
});

// ---------------------------------------------------------------- Erzeugen
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const list = (a: string[]) => (a.length === 1 ? q(a[0]) : `[${a.map(q).join(", ")}]`);
const plain = (h: string) =>
  stripTags(h.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n"), "").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
const isHtml = looksLikeHtml;

/** Sieve-Mehrzeilentext (text: ... .), Zeilen mit Punkt am Anfang werden verdoppelt. */
function multiline(s: string): string {
  const body = s.replace(/\r?\n/g, "\r\n").split("\r\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n");
  return `text:\r\n${body}\r\n.\r\n`;
}

/** Sieve-Zeitstempel in UTC ohne Bruchteile, passend zu `currentdate :zone "+0000" ... "iso8601"`. */
function sieveUtc(dt: DateTimeTimeZone): string {
  const ms = graphToUtc(dt);
  if (Number.isNaN(ms)) throw new GraphError(400, "invalidRequest", "request.invalidDateTime", { value: dt.dateTime });
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Betreff der Abwesenheitsnotiz wie Exchange in der Sprache des Postfachs ("Automatische Antwort: …" / "Automatic reply: …"). */
function vacationAction(message: string, self: string, locale: string): string {
  const addrs = self ? ` :addresses ${q(self)}` : "";
  const head = `vacation :days 1 :subject ${q(text(locale, "mail.autoReplySubject", { subject: "${graph_betreff}" }))}${addrs}`;
  if (isHtml(message)) {
    const mime = `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${message}`;
    return `${head} :mime ${multiline(mime)};`;
  }
  return `${head} ${q(plain(message))};`;
}

export interface GenerateOpts {
  /** Adresse des Postfachs: interne Absender = gleiche Domain; Abwesenheit auch für Mails an diese Adresse */
  address?: string;
  /** einzubindendes Fremdskript */
  include?: string;
}

/** Erzeugt das Sieve-Skript. folderPath löst die Ordner-ID einer Regel in den IMAP-Pfad auf. */
export function generateSieve(st: SieveState, folderPath: (id: string) => string | undefined, o: GenerateOpts = {}): string {
  const out: string[] = ["# idiotencloud-graph: automatisch erzeugt, bitte nicht von Hand ändern"];
  out.push(`# prefs ${JSON.stringify(st.prefs)}`);
  out.push(`# vacation ${JSON.stringify(st.vacation)}`);
  for (const r of st.rules) out.push(`# rule ${JSON.stringify(r)}`);
  out.push(`# meta ${JSON.stringify({ vacationByGraph: st.vacationByGraph, foreign: st.foreign ?? null })}`);
  out.push('require ["fileinto", "imap4flags", "vacation", "date", "relational", "variables", "include"];');

  // Abwesenheit zuerst: "stop" in einer Regel darf die automatische Antwort nicht verhindern (wie Exchange)
  const v = st.vacation;
  if (st.vacationByGraph && v.status !== "disabled") {
    const self = o.address ?? "";
    const locale = st.prefs.language.locale;
    const domain = self.includes("@") ? self.split("@")[1] : "";
    const internal = v.internalReplyMessage || v.externalReplyMessage;
    const external = v.externalReplyMessage || v.internalReplyMessage;
    const inner: string[] = [];
    // externalAudience "contactsOnly": Kontakte kann Sieve nicht prüfen -> vorsichtig wie "none"
    const toExternal = v.externalAudience === "all";
    if (domain) {
      inner.push(`if address :domain :is "from" ${q(domain)} {\n    ${vacationAction(internal, self, locale)}\n  }`);
      if (toExternal) inner[0] += ` else {\n    ${vacationAction(external, self, locale)}\n  }`;
    } else {
      inner.push(vacationAction(toExternal ? external : internal, self, locale));
    }
    const body = [`if header :matches "subject" "*" { set "graph_betreff" "\${1}"; }`, ...inner].join("\n  ");
    if (v.status === "scheduled" && v.scheduledStartDateTime.dateTime && v.scheduledEndDateTime.dateTime) {
      const s = sieveUtc(v.scheduledStartDateTime);
      const e = sieveUtc(v.scheduledEndDateTime);
      out.push(`# Abwesenheit (geplant)`);
      out.push(`if allof(currentdate :zone "+0000" :value "ge" "iso8601" ${q(s)}, currentdate :zone "+0000" :value "lt" "iso8601" ${q(e)}) {\n  ${body}\n}`);
    } else {
      out.push(`# Abwesenheit`);
      out.push(`if true {\n  ${body}\n}`);
    }
  }

  const rules = [...st.rules].sort((a, b) => a.sequence - b.sequence);
  for (const r of rules) {
    if (!r.isEnabled) continue;
    const tests: string[] = [];
    const c = r.conditions;
    if (c.fromAddresses?.length) tests.push(`address :is "from" ${list(c.fromAddresses.map((x) => x.emailAddress.address))}`);
    if (c.senderContains?.length) tests.push(`address :contains "from" ${list(c.senderContains)}`);
    if (c.subjectContains?.length) tests.push(`header :contains "subject" ${list(c.subjectContains)}`);
    const acts: string[] = [];
    if (r.actions.markAsRead) acts.push('addflag "\\\\Seen";');
    if (r.actions.moveToFolder) {
      const p = folderPath(r.actions.moveToFolder);
      if (p !== undefined) acts.push(`fileinto ${q(p)};`);
    }
    if (r.actions.stopProcessingRules) acts.push("stop;");
    if (!acts.length) continue;
    const cond = tests.length === 0 ? "true" : tests.length === 1 ? tests[0] : `allof(${tests.join(", ")})`;
    out.push(`# ${r.displayName.replace(/[\r\n]/g, " ")}`);
    out.push(`if ${cond} {\n  ${acts.join("\n  ")}\n}`);
  }

  if (o.include) {
    out.push(`# eingebundenes Skript (SOGo bzw. anderes Programm)`);
    out.push(`include :personal :optional ${q(o.include)};`);
  }
  return out.join("\n") + "\n";
}

export function parseSieveState(script: string | undefined): SieveState {
  const st = DEFAULT_STATE();
  if (!script) return st;
  let sawMeta = false;
  for (const line of script.split(/\r?\n/)) {
    const m = /^# (prefs|vacation|rule|meta) (\{.*\})$/.exec(line);
    if (!m) continue;
    try {
      const v = JSON.parse(m[2]);
      if (m[1] === "prefs") {
        st.prefs = { ...st.prefs, ...v };
        if (typeof v.language?.locale === "string") st.languageStored = true;
      }
      if (m[1] === "vacation") st.vacation = { ...st.vacation, ...v };
      if (m[1] === "rule") st.rules.push(v as MessageRule);
      if (m[1] === "meta") {
        sawMeta = true;
        st.vacationByGraph = !!v.vacationByGraph;
        if (v.foreign?.name) st.foreign = { name: String(v.foreign.name), hash: String(v.foreign.hash ?? "") };
      }
    } catch {
      /* fremde Zeile */
    }
  }
  // ältere Skripte ohne meta: die Abwesenheit stammte immer von Graph
  if (!sawMeta) st.vacationByGraph = st.vacation.status !== "disabled";
  return st;
}

// ---------------------------------------------------------------- Fremdskripte lesen (SOGo u. a.)
type STok = { t: "id" | "tag" | "str" | "num" | "sym"; v: string; start: number; end: number };

/** Kleiner Sieve-Zerleger (RFC 5228 Lexik): Kommentare, "Strings", text:-Blöcke, Tags, Zahlen, Zeichen. */
export function tokenizeSieve(src: string): STok[] {
  const out: STok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "#") { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e + 1; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === '"') {
      let j = i + 1, v = "";
      while (j < src.length && src[j] !== '"') { if (src[j] === "\\" && j + 1 < src.length) j++; v += src[j++]; }
      out.push({ t: "str", v, start: i, end: Math.min(j + 1, src.length) });
      i = j + 1;
      continue;
    }
    if (/^text:/i.test(src.slice(i, i + 5))) {
      // bis zum Zeilenende (Rest = Leerraum/Kommentar), dann bis "\n.\n"
      const nl = src.indexOf("\n", i);
      if (nl < 0) { i = src.length; continue; }
      const lines: string[] = [];
      let j = nl + 1;
      for (;;) {
        const e = src.indexOf("\n", j);
        const line = (e < 0 ? src.slice(j) : src.slice(j, e)).replace(/\r$/, "");
        if (line === "." || e < 0) { j = e < 0 ? src.length : e + 1; break; }
        lines.push(line.startsWith("..") ? line.slice(1) : line);
        j = e + 1;
      }
      out.push({ t: "str", v: lines.join("\n"), start: i, end: j });
      i = j;
      continue;
    }
    if (c === ":") {
      const m = /^:[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      if (m) { out.push({ t: "tag", v: m[0].toLowerCase(), start: i, end: i + m[0].length }); i += m[0].length; continue; }
    }
    const num = /^\d+[KMG]?/i.exec(src.slice(i));
    if (num) { out.push({ t: "num", v: num[0], start: i, end: i + num[0].length }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0].toLowerCase(), start: i, end: i + id[0].length }); i += id[0].length; continue; }
    out.push({ t: "sym", v: c, start: i, end: i + 1 });
    i++;
  }
  return out;
}

export interface ForeignVacation {
  message: string;
  subject?: string;
  start?: string;
  end?: string;
  /** Zeichenbereiche der vacation-Befehle (zum Entschärfen) */
  spans: [number, number][];
}

export interface ForeignInfo {
  vacation?: ForeignVacation;
  /** enthält das Skript ausser require/vacation weitere Befehle (Filter, Weiterleitung …)? */
  hasFilters: boolean;
}

/** Liest Abwesenheit und Filter-Anteil eines fremden Skripts (z. B. von SOGo). */
export function analyzeForeign(src: string): ForeignInfo {
  const toks = tokenizeSieve(src);
  const info: ForeignInfo = { hasFilters: false };
  // Testbedingungen der umgebenden if-Blöcke merken (für SOGo-Zeitraum: currentdate "ge"/"le")
  const blockTests: STok[][] = [];
  let pendingTest: STok[] | undefined;
  let atStatement = true;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === "sym" && t.v === "{") { blockTests.push(pendingTest ?? []); pendingTest = undefined; atStatement = true; continue; }
    if (t.t === "sym" && t.v === "}") { blockTests.pop(); atStatement = true; continue; }
    if (t.t === "sym" && t.v === ";") { atStatement = true; continue; }
    if (!atStatement || t.t !== "id") continue;
    atStatement = false;
    if (t.v === "if" || t.v === "elsif") {
      const test: STok[] = [];
      let j = k + 1;
      while (j < toks.length && !(toks[j].t === "sym" && toks[j].v === "{")) test.push(toks[j++]);
      pendingTest = test;
      k = j - 1;
      continue;
    }
    if (t.v === "else") { pendingTest = []; continue; }
    if (t.v === "require") continue;
    if (t.v !== "vacation") { info.hasFilters = true; continue; }
    // vacation [:tags] <reason>;
    let j = k + 1;
    const vac: ForeignVacation = info.vacation ?? { message: "", spans: [] };
    let mime = false;
    let reason = "";
    while (j < toks.length && !(toks[j].t === "sym" && toks[j].v === ";")) {
      const a = toks[j];
      if (a.t === "tag") {
        if (a.v === ":mime") { mime = true; j++; continue; }
        if (a.v === ":subject" && toks[j + 1]?.t === "str") { vac.subject = toks[j + 1].v; j += 2; continue; }
        if (a.v === ":addresses" && toks[j + 1]?.t === "sym" && toks[j + 1].v === "[") {
          j += 2;
          while (j < toks.length && !(toks[j].t === "sym" && toks[j].v === "]")) j++;
          j++;
          continue;
        }
        j += toks[j + 1] && toks[j + 1].t !== "tag" && toks[j + 1].t !== "sym" && toks[j + 2] && !(toks[j + 2].t === "sym" && toks[j + 2].v === ";") ? 2 : 1;
        continue;
      }
      if (a.t === "str") reason = a.v;
      j++;
    }
    if (mime) {
      const sep = reason.search(/\r?\n\r?\n/);
      reason = sep >= 0 ? reason.slice(sep).trim() : reason;
    }
    vac.message = reason;
    vac.spans.push([t.start, toks[j]?.end ?? src.length]);
    // Zeitraum aus den umgebenden Bedingungen
    for (const test of blockTests) {
      for (let m = 0; m < test.length; m++) {
        if (test[m].t !== "id" || test[m].v !== "currentdate") continue;
        const strs: string[] = [];
        let n = m + 1;
        while (n < test.length && !(test[n].t === "id") && !(test[n].t === "sym" && (test[n].v === "," || test[n].v === ")"))) {
          if (test[n].t === "tag" && /^:(zone|originalzone|comparator)$/.test(test[n].v)) { n += test[n].v === ":originalzone" ? 1 : 2; continue; }
          if (test[n].t === "str") strs.push(test[n].v);
          n++;
        }
        // :value "ge" "date" "2026-12-20"
        const [rel, , value] = strs;
        if (!value) continue;
        if (rel === "ge" || rel === "gt") vac.start = value;
        if (rel === "le" || rel === "lt") vac.end = value;
      }
    }
    info.vacation = vac;
    k = j;
    atStatement = true;
  }
  return info;
}

/** Fremdskript ohne vacation-Befehle (Kopie für die Einbindung, wenn die Graph-Abwesenheit gilt). */
export function stripVacation(src: string, spans: [number, number][]): string {
  let out = src;
  for (const [s, e] of [...spans].sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + "/* Abwesenheit: von idiotencloud-graph ersetzt */" + out.slice(e);
  return out;
}

/** Datum aus SOGo ("2026-12-20" oder ISO) als Graph-dateTimeTimeZone in UTC. */
function foreignDate(v: string | undefined, endOfDay: boolean): DateTimeTimeZone {
  if (!v) return { dateTime: "", timeZone: "UTC" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return { dateTime: `${v}T${endOfDay ? "23:59:59" : "00:00:00"}.0000000`, timeZone: "UTC" };
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? { dateTime: "", timeZone: "UTC" } : { dateTime: new Date(ms).toISOString().replace(/\.\d{3}Z$/, ".0000000"), timeZone: "UTC" };
}

export function foreignVacationSetting(v: ForeignVacation): AutomaticRepliesSetting {
  const scheduled = !!(v.start || v.end);
  return {
    status: scheduled ? "scheduled" : "alwaysEnabled",
    externalAudience: "all",
    internalReplyMessage: v.message,
    externalReplyMessage: v.message,
    scheduledStartDateTime: foreignDate(v.start, false),
    scheduledEndDateTime: foreignDate(v.end, true),
  };
}

const hashOf = (s: string) => createHash("sha256").update(s).digest("base64url").slice(0, 22);

// ---------------------------------------------------------------- Ablage (ManageSieve oder Attrappe)
export interface SieveScriptInfo {
  name: string;
  active: boolean;
}

/** Skriptablage eines Postfachs. */
export interface SieveRepo {
  list(): Promise<SieveScriptInfo[]>;
  get(name: string): Promise<string | undefined>;
  put(name: string, content: string): Promise<void>;
  /** "" schaltet alle Skripte ab */
  setActive(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  close(): Promise<void>;
}

/** Attrappe im Speicher (Tests); `script` ist das Graph-Skript. */
export class MemorySieveClient implements SieveRepo {
  readonly scripts = new Map<string, string>();
  active = "";
  get script(): string | undefined {
    return this.scripts.get(GRAPH_SCRIPT);
  }
  async list() {
    return [...this.scripts.keys()].map((name) => ({ name, active: name === this.active }));
  }
  async get(name: string) {
    return this.scripts.get(name);
  }
  async put(name: string, content: string) {
    this.scripts.set(name, content);
  }
  async setActive(name: string) {
    if (name && !this.scripts.has(name)) throw new SieveError("SETACTIVE: Skript fehlt", "NO", "NONEXISTENT");
    this.active = name;
  }
  async remove(name: string) {
    if (name === this.active) throw new SieveError("DELETESCRIPT: aktives Skript", "NO", "ACTIVE");
    this.scripts.delete(name);
  }
  async close() {}
}

const sieveFail = (e: unknown): never => {
  if (e instanceof GraphError) throw e;
  const se = e as SieveError;
  if (se?.code?.startsWith("QUOTA")) throw intern(new GraphError(507, "ErrorQuotaExceeded", "upstream.quota", { service: "Mailcow ManageSieve" }), se.message);
  throw Upstream("Mailcow ManageSieve", (e as Error).message);
};

/** Echte Ablage über ManageSieve; Verbindung wird beim ersten Zugriff aufgebaut. */
export class ManageSieveRepo implements SieveRepo {
  private conn?: Promise<ManageSieve>;
  constructor(private readonly o: ManageSieveOptions) {}
  private async c(): Promise<ManageSieve> {
    this.conn ??= ManageSieve.connect(this.o);
    try {
      return await this.conn;
    } catch (e) {
      return sieveFail(e);
    }
  }
  private async run<T>(fn: (c: ManageSieve) => Promise<T>): Promise<T> {
    const c = await this.c();
    try {
      return await fn(c);
    } catch (e) {
      return sieveFail(e);
    }
  }
  list() { return this.run((c) => c.listScripts()); }
  get(name: string) { return this.run((c) => c.getScript(name)); }
  put(name: string, content: string) { return this.run(async (c) => { await c.putScript(name, content); }); }
  setActive(name: string) { return this.run((c) => c.setActive(name)); }
  remove(name: string) { return this.run((c) => c.deleteScript(name)); }
  async close() {
    if (!this.conn) return;
    try {
      (await this.conn).logout().catch(() => undefined);
    } catch {
      /* Verbindung kam nie zustande */
    }
  }
}

/** Was Graph anzeigt: eigener Zustand + Sicht auf das Fremdskript. */
export interface SieveView {
  state: SieveState;
  /** angezeigte Abwesenheit (Graph oder Fremdskript) */
  vacation: AutomaticRepliesSetting;
  /** schreibgeschützte Regeln aus Fremdskripten */
  readOnlyRules: MessageRule[];
}

/** Anzeigename der schreibgeschützten Regel eines Fremdskripts in der Sprache des Postfachs. */
export function readOnlyRuleName(foreignName: string, locale: string): string {
  return foreignName === "sogo" ? text(locale, "rule.sogoFilters") : text(locale, "rule.foreignScript", { name: foreignName });
}

/** Name des Fremdskripts aus der ID seiner schreibgeschützten Regel (fremd-<base64url>). */
export const foreignNameOfRule = (id: string): string | undefined =>
  id.startsWith("fremd-") ? Buffer.from(id.slice(6), "base64url").toString("utf8") : undefined;

export class SieveSettingsStore {
  constructor(
    private readonly repo: SieveRepo,
    /** Postfach-Adresse (interne Absender, :addresses der Abwesenheit) */
    private readonly address = "",
  ) {}

  private async snapshot() {
    const scripts = await this.repo.list();
    const ours = scripts.find((s) => s.name === GRAPH_SCRIPT);
    const st = parseSieveState(ours ? await this.repo.get(GRAPH_SCRIPT) : undefined);
    const active = scripts.find((s) => s.active);
    const exists = (n: string) => scripts.some((s) => s.name === n);
    // eingebunden wird das bisher aktive Fremdskript, sonst das zuletzt eingebundene (falls noch vorhanden)
    let foreignName: string | undefined;
    if (active && active.name !== GRAPH_SCRIPT && active.name !== GRAPH_FOREIGN_COPY) foreignName = active.name;
    else if (st.foreign && exists(st.foreign.name)) foreignName = st.foreign.name;
    const foreignSrc = foreignName ? ((await this.repo.get(foreignName)) ?? "") : undefined;
    const info = foreignSrc !== undefined ? analyzeForeign(foreignSrc) : undefined;
    const hash = foreignSrc !== undefined ? hashOf(foreignSrc) : undefined;
    // Fremdskript seit dem letzten Graph-Schreiben geändert und darin eine Abwesenheit: die gilt jetzt
    if (ours && foreignName && (st.foreign?.name !== foreignName || st.foreign?.hash !== hash) && info?.vacation) st.vacationByGraph = false;
    return { scripts, ours: !!ours, oursActive: !!ours && active?.name === GRAPH_SCRIPT, st, foreignName, foreignSrc, info, hash };
  }

  private view(s: Awaited<ReturnType<SieveSettingsStore["snapshot"]>>): SieveView {
    const readOnlyRules: MessageRule[] = [];
    if (s.foreignName && s.info?.hasFilters) {
      readOnlyRules.push({
        id: `fremd-${Buffer.from(s.foreignName).toString("base64url")}`,
        displayName: readOnlyRuleName(s.foreignName, s.st.prefs.language.locale),
        sequence: 1000,
        isEnabled: true,
        hasError: false,
        isReadOnly: true,
        conditions: {},
        actions: {},
      });
    }
    const vacation = !s.st.vacationByGraph && s.info?.vacation ? foreignVacationSetting(s.info.vacation) : s.st.vacation;
    return { state: s.st, vacation, readOnlyRules };
  }

  /** Lesen. Ist das Graph-Skript nicht mehr aktiv (SOGo hat gespeichert), wird die Einbindung erneuert. */
  async load(folderPath?: (id: string) => string | undefined): Promise<SieveView> {
    const s = await this.snapshot();
    if (s.ours && !s.oursActive && folderPath) {
      try {
        await this.write(s, s.st, folderPath);
      } catch {
        /* Selbstheilung ist best effort; die Anzeige bleibt richtig */
      }
    }
    return this.view(s);
  }

  /** Zustand schreiben und das Graph-Skript aktivieren (Fremdskript wird eingebunden, nie verändert). */
  async save(st: SieveState, folderPath: (id: string) => string | undefined): Promise<void> {
    await this.write(await this.snapshot(), st, folderPath);
  }

  private async write(s: Awaited<ReturnType<SieveSettingsStore["snapshot"]>>, st: SieveState, folderPath: (id: string) => string | undefined) {
    let include: string | undefined = s.foreignName;
    const needCopy = !!(s.foreignName && st.vacationByGraph && s.info?.vacation);
    if (needCopy) {
      await this.repo.put(GRAPH_FOREIGN_COPY, stripVacation(s.foreignSrc!, s.info!.vacation!.spans));
      include = GRAPH_FOREIGN_COPY;
    }
    const next: SieveState = { ...st, foreign: s.foreignName ? { name: s.foreignName, hash: s.hash! } : undefined };
    await this.repo.put(GRAPH_SCRIPT, generateSieve(next, folderPath, { address: this.address, include }));
    if (!s.oursActive) await this.repo.setActive(GRAPH_SCRIPT);
    if (!needCopy && s.scripts.some((x) => x.name === GRAPH_FOREIGN_COPY)) await this.repo.remove(GRAPH_FOREIGN_COPY).catch(() => undefined);
  }

  close(): Promise<void> {
    return this.repo.close();
  }
}
