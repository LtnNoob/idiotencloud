// Pseudo-Übersetzung aus dem englischen Katalog: längere Texte mit Akzenten (en-XA) bzw. RTL-Spiegelung (ar-XB).
// ICU-Platzhalter ({name}, {count, plural, …}) und Rich-Text-Tags (<b>…</b>) bleiben unverändert.
const ACC: Record<string, string> = {
  a: "á", e: "é", i: "í", o: "ö", u: "ü", c: "ç", n: "ñ", y: "ý", s: "š", z: "ž",
  A: "Å", E: "É", I: "Î", O: "Ö", U: "Ü", C: "Ç", N: "Ñ", Y: "Ý", S: "Š", Z: "Ž",
};

function transformText(s: string, rtl: boolean): string {
  if (!s.trim()) return s;
  if (rtl) return `‮${s}‬`;
  const acc = s.replace(/[a-zA-Z]/g, (ch) => ACC[ch] ?? ch);
  const pad = Math.ceil(s.length * 0.4);
  return acc + " " + "~".repeat(Math.max(1, pad - 1));
}

export function pseudoMessage(msg: string, rtl: boolean): string {
  let out = "";
  let depth = 0;
  let buf = "";
  const flush = () => {
    if (buf) out += depth % 2 === 0 ? transformText(buf, rtl) : buf;
    buf = "";
  };
  for (let i = 0; i < msg.length; i++) {
    const ch = msg[i];
    if (ch === "{" || ch === "}") {
      flush();
      depth += ch === "{" ? 1 : -1;
      out += ch;
    } else if (ch === "<" && depth % 2 === 0) {
      const end = msg.indexOf(">", i);
      if (end < 0) { buf += ch; continue; }
      flush();
      out += msg.slice(i, end + 1);
      i = end;
    } else if (ch === "#" && depth >= 2 && depth % 2 === 0) {
      flush();
      out += ch;
    } else buf += ch;
  }
  flush();
  return rtl ? out : `[${out}]`;
}

export function pseudoCatalog(messages: unknown, rtl: boolean): unknown {
  if (typeof messages === "string") return pseudoMessage(messages, rtl);
  if (messages && typeof messages === "object") {
    return Object.fromEntries(Object.entries(messages as Record<string, unknown>).map(([k, v]) => [k, pseudoCatalog(v, rtl)]));
  }
  return messages;
}
