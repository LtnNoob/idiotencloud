// HTML-Tags aus fremdem Inhalt (Terminbeschreibungen aus Einladungen, Anfragekörper) entfernen – in einem Durchlauf.
// Nie mit /<[^>]+>/g: bei vielen "<" ohne ">" sucht das Muster von jedem "<" bis zum Ende (quadratisch; rund 1 MB
// solcher Zeichen hält den Prozess minutenlang an).

/** Mehr wird nicht ausgewertet (Vorschau, Suche, Textfassung der Beschreibung). */
export const MAX_HTML = 200_000;

/** Ergebnis wie h.replace(/<[^>]+>/g, replacement), aber linear und auf MAX_HTML Zeichen begrenzt. */
export function stripHtmlTags(h: string, replacement = ""): string {
  const s = h.length > MAX_HTML ? h.slice(0, MAX_HTML) : h;
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    const gt = lt < 0 ? -1 : s.indexOf(">", lt + 1);
    // kein (geschlossenes) Tag mehr: der Rest ist Text
    if (gt < 0) break;
    // "<>" ist kein Tag und bleibt stehen
    out.push(s.slice(i, lt), gt === lt + 1 ? "<>" : replacement);
    i = gt + 1;
  }
  out.push(s.slice(i));
  return out.join("");
}
