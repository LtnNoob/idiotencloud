// HTML aus fremder Hand in Text wandeln – in linearer Zeit.
// Die früheren Muster (/<[^>]+>/g, /<style[\s\S]*?<\/style>/gi, /<[a-z][\s\S]*>/i) suchen von jedem "<" bis zum Ende,
// wenn kein Abschluss kommt: 1 MB "<" ohne ">" hielt die Ereignisschleife minutenlang an. Hier wird nur mit indexOf
// vorwärts gesucht; ein einmal nicht gefundener Abschluss wird nie wieder gesucht.

const STYLE_OPEN = "<style";
const STYLE_CLOSE = "</style>";

/** Position des nächsten "</style>" (ohne Rücksicht auf Gross-/Kleinschreibung) ab from, sonst -1; jedes Zeichen wird höchstens einmal besucht. */
function styleEnd(h: string, from: number): number {
  for (let i = h.indexOf("</", from); i >= 0; i = h.indexOf("</", i + 2)) {
    if (h.slice(i, i + STYLE_CLOSE.length).toLowerCase() === STYLE_CLOSE) return i;
  }
  return -1;
}

/**
 * Tags entfernen: jedes "<…>" wird durch `ersatz` ersetzt (wie /<[^>]+>/g), mit `ohneStyle` zuvor ganze
 * <style>…</style>-Blöcke (wie /<style[\s\S]*?<\/style>/gi). Entitäten bleiben, wie sie sind.
 */
export function stripTags(h: string, ersatz = " ", ohneStyle = false): string {
  const out: string[] = [];
  let pos = 0;
  /** ab hier gibt es kein "</style>" mehr (einmal vergeblich gesucht) */
  let keinStyleEnde = !ohneStyle;
  for (;;) {
    const lt = h.indexOf("<", pos);
    if (lt < 0) break;
    if (!keinStyleEnde && h.slice(lt, lt + STYLE_OPEN.length).toLowerCase() === STYLE_OPEN) {
      const end = styleEnd(h, lt + STYLE_OPEN.length);
      if (end >= 0) {
        out.push(h.slice(pos, lt), " ");
        pos = end + STYLE_CLOSE.length;
        continue;
      }
      keinStyleEnde = true;
    }
    const gt = h.indexOf(">", lt + 1);
    if (gt < 0) break; // kein ">" mehr: der Rest enthält kein Tag
    if (gt === lt + 1) {
      // "<>" ist kein Tag
      out.push(h.slice(pos, lt + 1));
      pos = lt + 1;
      continue;
    }
    out.push(h.slice(pos, lt), ersatz);
    pos = gt + 1;
  }
  out.push(h.slice(pos));
  return out.join("");
}

/** Sieht der Text nach HTML aus? Wie /<[a-z][\s\S]*>/i: ein "<" + Buchstabe und irgendwo danach ein ">". */
export function looksLikeHtml(s: string): boolean {
  const m = /<[a-z]/i.exec(s);
  return !!m && s.indexOf(">", m.index + 2) >= 0;
}
