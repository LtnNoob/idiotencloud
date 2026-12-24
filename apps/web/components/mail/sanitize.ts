"use client";
// HTML aus Mails entschärfen. Die Anzeige läuft zusätzlich in einem iframe ohne Skripte (sandbox) mit eigener
// CSP; der Editor (contentEditable auf unserer Seite) braucht die strenge Liste, weil er im eigenen Dokument liegt.

const DROP = new Set(["SCRIPT", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "APPLET", "META", "LINK", "BASE", "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "OPTION", "NOSCRIPT", "TEMPLATE", "SVG", "MATH", "AUDIO", "VIDEO", "SOURCE", "TRACK", "PORTAL"]);
const EDITOR_TAGS = new Set(["A", "B", "STRONG", "I", "EM", "U", "S", "STRIKE", "SUB", "SUP", "P", "DIV", "SPAN", "BR", "HR", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE", "H1", "H2", "H3", "H4", "H5", "H6", "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TD", "TH", "IMG", "FONT", "CENTER", "SMALL", "BIG"]);
// ohne id: ein Entwurf aus einem fremden Postfach darf keine Elemente der Suite (per id) überlagern oder verdrängen
const EDITOR_ATTRS = new Set(["href", "src", "alt", "title", "colspan", "rowspan", "width", "height", "align", "valign", "style", "color", "face", "size", "dir"]);
const SAFE_URL = /^(https?:|mailto:|tel:|cid:|data:image\/(png|jpe?g|gif|webp);|#|\/api\/graph\/)/i;
/** Externe Bilder im Editor: Adresse geparkt, bis der Benutzer sie lädt (RichEditor stellt sie beim Speichern wieder her) */
export const PARKED_SRC = "data-ic-src";

function cleanStyle(s: string): string {
  return s.replace(/expression\s*\(|javascript:|behaviou?r\s*:|-moz-binding|@import/gi, "");
}

/**
 * Zeigt die Adresse auf die eigene Herkunft (auch relativ, ohne Schema oder mit vollem Namen)? Solche Adressen darf fremdes
 * HTML nie laden: Der Browser schickte die Sitzung mit, und über /api/graph/… liefen Anfragen im Namen der Person.
 */
export function ownOrigin(url: string): boolean {
  const v = url.trim();
  if (/^(cid:|data:|mailto:|tel:|#)/i.test(v)) return false;
  try {
    return new URL(v, location.href).origin === location.origin;
  } catch {
    return true;
  }
}

/**
 * Stile für die Anzeige: wie cleanStyle, dazu keine Schriften und Bildlisten aus Mails und url(…) nur für eingebettete
 * Bilder (cid:, data:image/…) und fremde http(s)-Adressen. Maskierte Zeichen in url(…) werden nicht ausgewertet, sondern verworfen.
 */
function viewStyle(s: string): string {
  return cleanStyle(s)
    .replace(/@font-face/gi, "@x-font-face")
    .replace(/image-set\s*\(/gi, "x-image-set(")
    .replace(/url\s*\(\s*(["']?)([^"')]*)\1\s*\)?/gi, (_m, _q, u: string) => {
      const v = u.trim();
      if (v.includes("\\") || !/^(cid:|data:image\/(png|jpe?g|gif|webp);|https?:\/\/)/i.test(v) || ownOrigin(v)) return "url()";
      return `url("${v.replace(/"/g, "%22")}")`;
    });
}

/** <style>-Inhalt so maskieren, dass er das Element nie schliessen kann (kein "<" im Text). */
const styleText = (s: string) => viewStyle(s).replace(/</g, "\\3c ");

// Editor (im Dokument der Suite): nur Text- und Kastenformate. Kein position/z-index/transform/url()/behavior …,
// damit ein fremder Entwurf weder die Seite überlagern (Phishing) noch Bilder nachladen (Zählpixel) kann.
const EDITOR_CSS = new Set([
  "color", "background-color", "font", "font-family", "font-size", "font-style", "font-weight", "font-variant", "text-decoration",
  "text-decoration-line", "text-decoration-color", "text-align", "text-indent", "text-transform", "line-height", "letter-spacing",
  "word-spacing", "white-space", "vertical-align", "list-style-type", "direction",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-style", "border-width", "border-collapse",
  "border-spacing", "width", "max-width", "height", "display",
]);
const EDITOR_DISPLAY = /^(block|inline|inline-block|table|table-row|table-cell|list-item|none)$/i;

/** Stil für den Editor über eine Positivliste filtern (Werte ohne url(), Ausdrücke, Escapes, Kommentare). */
export function editorStyle(s: string): string {
  const out: string[] = [];
  for (const decl of s.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).trim();
    if (!EDITOR_CSS.has(prop) || !val || val.length > 200) continue;
    if (/url\s*\(|expression|javascript:|\\|\/\*|@|<|image-set|element\s*\(|var\s*\(|attr\s*\(/i.test(val)) continue;
    if (prop === "display" && !EDITOR_DISPLAY.test(val)) continue;
    out.push(`${prop}: ${val}`);
  }
  return out.join("; ");
}

function walk(root: Element, strict: boolean, remote = true) {
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const tag = el.tagName.toUpperCase();
    if (DROP.has(tag) || (strict && tag === "STYLE")) { el.remove(); continue; }
    if (strict && !EDITOR_TAGS.has(tag)) {
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    for (const a of Array.from(el.attributes)) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on") || n === "srcdoc" || n === "formaction" || n === "xlink:href") { el.removeAttribute(a.name); continue; }
      if (strict && !EDITOR_ATTRS.has(n)) { el.removeAttribute(a.name); continue; }
      if ((n === "href" || n === "src" || n === "action" || n === "background" || n === "poster") && !SAFE_URL.test(a.value.trim())) { el.removeAttribute(a.name); continue; }
      // Anzeige: nichts von der eigenen Herkunft nachladen (cid:-Bilder setzt HtmlBody erst nach dem Säubern ein)
      if (!strict && (n === "src" || n === "background" || n === "poster" || n === "srcset" || n === "lowsrc" || n === "dynsrc") && (n === "srcset" || ownOrigin(a.value))) { el.removeAttribute(a.name); continue; }
      if (n === "style") {
        const v = strict ? editorStyle(a.value) : viewStyle(a.value);
        if (v) el.setAttribute("style", v); else el.removeAttribute("style");
      }
    }
    // Editor: Bilder aus dem Netz erst auf Klick (Adresse geparkt)
    if (strict && !remote && tag === "IMG" && /^https?:/i.test(el.getAttribute("src") ?? "")) {
      el.setAttribute(PARKED_SRC, el.getAttribute("src")!);
      el.removeAttribute("src");
    }
    if (tag === "A") { el.setAttribute("target", "_blank"); el.setAttribute("rel", "noopener noreferrer nofollow"); }
  }
}

/** Für die Anzeige im iframe: Gefährliches entfernen, Stile behalten. Ergebnis: innerHTML des body + Stile des head. */
export function sanitizeForView(html: string): { head: string; body: string } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  // Nur <style> aus HTML selbst: In <svg>/<math> wird der Inhalt anders gelesen (Zeichen-Referenzen), und was dort als
  // Text steht, könnte hier das Element schliessen und rohes HTML dahinter setzen. Beides wird ausgeschlossen.
  const styles = Array.from(doc.querySelectorAll("style"))
    .filter((s) => s.namespaceURI === "http://www.w3.org/1999/xhtml" && !s.closest("svg, math"))
    .map((s) => `<style>${styleText(s.textContent ?? "")}</style>`).join("");
  for (const s of Array.from(doc.querySelectorAll("style"))) s.remove();
  walk(doc.body, false);
  return { head: styles, body: doc.body.innerHTML };
}

/** Für den Editor auf unserer Seite: strenge Liste; remote=false parkt Bilder aus dem Netz. */
export function sanitizeForEditor(html: string, remote = false): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  walk(doc.body, true, remote);
  return doc.body.innerHTML;
}

/** Inhalt des Editors zum Speichern: geparkte Bild-Adressen wieder einsetzen (sonst gingen Bilder im Entwurf verloren). */
export function restoreParkedImages(html: string): string {
  if (!html.includes(PARKED_SRC)) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const img of Array.from(doc.querySelectorAll(`img[${PARKED_SRC}]`))) {
    const src = img.getAttribute(PARKED_SRC) ?? "";
    img.removeAttribute(PARKED_SRC);
    if (/^https?:/i.test(src)) img.setAttribute("src", src);
  }
  return doc.body.innerHTML;
}

/** Enthält die Mail Bilder/Hintergründe aus dem Netz? */
export function hasRemoteImages(html: string): boolean {
  return /<img[^>]+src\s*=\s*["']?\s*https?:/i.test(html) || /url\(\s*["']?https?:/i.test(html) || /background\s*=\s*["']?https?:/i.test(html);
}

/** Hat die Mail eigene Farben/Hintergründe (dann im Dunkelmodus auf hellem Grund zeigen)? */
export function hasOwnColors(html: string): boolean {
  return /bgcolor\s*=|background(-color)?\s*:|<body[^>]+(bgcolor|style)|\bcolor\s*:\s*(#|rgb|hsl|[a-z]+)/i.test(html);
}

/** Antwort-Entwurf der Graph zerlegen: eigener Text | Trennlinie + Zitat. */
export function splitQuote(html: string): { own: string; quote: string } {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  const i = body.search(/<hr[^>]*width:\s*98%[^>]*>/i);
  if (i < 0) return { own: body, quote: "" };
  return { own: body.slice(0, i).replace(/^<div>([\s\S]*)<\/div>\s*$/i, "$1"), quote: body.slice(i) };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
