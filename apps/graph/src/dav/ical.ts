// Schlanker Parser/Serialisierer für iCalendar (RFC 5545) und vCard (RFC 2426/6350).
// Beide Formate teilen die Zeilensyntax NAME;PARAM=WERT:WERT mit BEGIN/END-Blöcken.

export interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}
export interface Comp {
  name: string;
  props: Prop[];
  comps: Comp[];
}

export function newComp(name: string, props: Prop[] = [], comps: Comp[] = []): Comp {
  return { name, props, comps };
}

function parseLine(line: string): Prop | undefined {
  // Name und Parameter bis zum ersten ':' außerhalb von Anführungszeichen
  let i = 0, inQ = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQ = !inQ;
    else if (c === ":" && !inQ) break;
  }
  if (i >= line.length) return undefined;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts: string[] = [];
  let cur = "";
  inQ = false;
  for (const c of head) {
    if (c === '"') { inQ = !inQ; cur += c; continue; }
    if (c === ";" && !inQ) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  parts.push(cur);
  let name = parts[0].toUpperCase();
  // vCard-Gruppen (item1.EMAIL) abtrennen
  const dot = name.lastIndexOf(".");
  if (dot >= 0) name = name.slice(dot + 1);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf("=");
    if (eq < 0) { params.TYPE = params.TYPE ? `${params.TYPE},${p}` : p; continue; } // vCard 2.1: TEL;CELL
    const k = p.slice(0, eq).toUpperCase();
    const v = decodeParam(p.slice(eq + 1).replace(/^"(.*)"$/, "$1"));
    params[k] = params[k] ? `${params[k]},${v}` : v;
  }
  return { name, params, value };
}

/** Liefert die oberste Komponente (VCALENDAR bzw. VCARD). */
export function parse(text: string): Comp {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const stack: Comp[] = [];
  let root: Comp | undefined;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const p = parseLine(raw);
    if (!p) continue;
    if (p.name === "BEGIN") {
      const c = newComp(p.value.trim().toUpperCase());
      if (stack.length) stack[stack.length - 1].comps.push(c);
      else root ??= c;
      stack.push(c);
    } else if (p.name === "END") {
      stack.pop();
    } else if (stack.length) {
      stack[stack.length - 1].props.push(p);
    }
  }
  if (!root) throw new Error("kein iCalendar/vCard-Inhalt");
  return root;
}

function fold(line: string): string {
  const out: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

// Steuerzeichen (CR, LF, sonstige C0 außer TAB, DEL) haben in einer Inhaltszeile nichts verloren: ein Zeilenumbruch
// in einem Wert (Adresse, Telefonnummer, URL …) begänne sonst eine neue Eigenschaft oder Komponente. Textwerte maskieren
// Zeilenumbrüche vorher selbst (escapeText: "\n"); was hier noch ankommt, wird entfernt.
const CTRL = /[\u0000-\u0008\u000a-\u001f\u007f]/g;
const clean = (s: string) => s.replace(CTRL, "");

/** Parameterwert nach RFC 6868: "^" -> "^^", Zeilenumbruch -> "^n", Anführungszeichen -> "^'". */
function quoteParam(v: string) {
  const e = clean(v.replace(/\^/g, "^^").replace(/\r\n|\r|\n/g, "^n").replace(/"/g, "^'"));
  return /[:;,]/.test(e) ? `"${e}"` : e;
}
function decodeParam(v: string) {
  return v.includes("^") ? v.replace(/\^([n'^])/g, (_m, c: string) => (c === "n" ? "\n" : c === "'" ? '"' : "^")) : v;
}

/** Postfachadresse für ORGANIZER/ATTENDEE/Frei-Gebucht: ein "@", keine Leer-, Steuer- oder Trennzeichen. */
export function isMailAddress(a: unknown): a is string {
  return typeof a === "string" && a.length <= 254 && /^[^\s<>"(),;:\\@\u0000-\u001f\u007f]+@[\p{L}\p{N}](?:[\p{L}\p{N}.\-]*[\p{L}\p{N}])?$/u.test(a);
}

export function serialize(c: Comp): string {
  const lines: string[] = [];
  const walk = (k: Comp) => {
    lines.push(`BEGIN:${clean(k.name)}`);
    for (const p of k.props) {
      const ps = Object.entries(p.params).map(([n, v]) => `;${clean(n)}=${quoteParam(v)}`).join("");
      lines.push(fold(`${clean(p.name)}${ps}:${clean(p.value)}`));
    }
    for (const s of k.comps) walk(s);
    lines.push(`END:${clean(k.name)}`);
  };
  walk(c);
  return lines.join("\r\n") + "\r\n";
}

// --- Hilfen
export const prop = (c: Comp, name: string) => c.props.find((p) => p.name === name);
export const props = (c: Comp, name: string) => c.props.filter((p) => p.name === name);
export const val = (c: Comp, name: string) => prop(c, name)?.value;
export const textVal = (c: Comp, name: string) => {
  const v = val(c, name);
  return v === undefined ? undefined : unescapeText(v);
};
export function removeProps(c: Comp, name: string) {
  c.props = c.props.filter((p) => p.name !== name);
}
export function setProp(c: Comp, name: string, value: string | undefined | null, params: Record<string, string> = {}) {
  removeProps(c, name);
  if (value !== undefined && value !== null && value !== "") c.props.push({ name, params, value });
}
export function setText(c: Comp, name: string, value: string | undefined | null) {
  setProp(c, name, value == null || value === "" ? undefined : escapeText(value));
}

export function escapeText(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
export function unescapeText(s: string) {
  return s.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}
/** Teilt an nicht maskierten Trennzeichen (für N, ADR, ORG, CATEGORIES). */
export function splitEscaped(s: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) { cur += s[i] + s[i + 1]; i++; continue; }
    if (s[i] === sep) { out.push(unescapeText(cur)); cur = ""; continue; }
    cur += s[i];
  }
  out.push(unescapeText(cur));
  return out;
}
