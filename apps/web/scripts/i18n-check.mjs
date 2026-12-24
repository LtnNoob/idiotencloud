// Prüft die Sprachkataloge (messages/*.json):
//  - fehlende oder überzählige Schlüssel je Sprache gegenüber Englisch (Rückfallsprache) und Deutsch (Standard)
//  - gleiche ICU-Platzhalter ({name}, {count, plural …}) in allen Sprachen
//  - ICU-Syntax (geschweifte Klammern ausgeglichen)
//  - fest eingebaute Texte in Komponenten (JSX-Text, aria-label/title/placeholder mit Wörtern)
// Ausgang 1 bei Fehlern.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const dir = join(root, "messages");
const locales = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const cats = Object.fromEntries(locales.map((l) => [l, JSON.parse(readFileSync(join(dir, `${l}.json`), "utf8"))]));

function flat(o, p = "", out = {}) {
  for (const [k, v] of Object.entries(o)) {
    const key = p ? `${p}.${k}` : k;
    if (v && typeof v === "object") flat(v, key, out);
    else out[key] = String(v);
  }
  return out;
}
function args(msg) {
  const out = new Set();
  let depth = 0;
  for (let i = 0; i < msg.length; i++) {
    if (msg[i] === "{") {
      if (depth % 2 === 0) {
        const m = /^\{\s*([A-Za-z0-9_]+)/.exec(msg.slice(i));
        if (m) out.add(m[1]);
      }
      depth++;
    } else if (msg[i] === "}") depth--;
  }
  return [...out].sort().join(",");
}
function balanced(msg) {
  let d = 0;
  for (const ch of msg) { if (ch === "{") d++; if (ch === "}") d--; if (d < 0) return false; }
  return d === 0;
}

let errors = 0;
const flats = Object.fromEntries(locales.map((l) => [l, flat(cats[l])]));
const ref = flats.en ? "en" : locales[0];
const allKeys = new Set(locales.flatMap((l) => Object.keys(flats[l])));
for (const l of locales) {
  const missing = [...allKeys].filter((k) => !(k in flats[l]));
  const extra = Object.keys(flats[l]).filter((k) => !(k in flats[ref]));
  if (missing.length) { errors++; console.log(`✗ ${l}: ${missing.length} fehlende Schlüssel\n   ${missing.join("\n   ")}`); }
  if (l !== ref && extra.length) { errors++; console.log(`✗ ${l}: ${extra.length} Schlüssel fehlen in ${ref}\n   ${extra.join("\n   ")}`); }
  for (const [k, v] of Object.entries(flats[l])) {
    if (!balanced(v)) { errors++; console.log(`✗ ${l}: ${k}: ICU-Klammern unausgeglichen`); }
    if (l !== ref && k in flats[ref] && args(v) !== args(flats[ref][k])) { errors++; console.log(`✗ ${l}: ${k}: Platzhalter {${args(v)}} ≠ ${ref} {${args(flats[ref][k])}}`); }
  }
  if (!missing.length) console.log(`✓ ${l}: ${Object.keys(flats[l]).length} Schlüssel`);
}

// Fest eingebaute Texte suchen
const SKIP_DIRS = new Set(["node_modules", ".next", "dev", "scripts", "keycloak-theme", "docs", "messages"]);
function walk(d, out = []) {
  for (const f of readdirSync(d)) {
    if (SKIP_DIRS.has(f)) continue;
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx$/.test(f)) out.push(p);
  }
  return out;
}
const allow = /^(IdiotenCloud|OpenCode|Euro-Office|OpenCloud|Graph|PDF|URL|ICS|ID|OK|·|…|→|—|-|\/|\d+|[A-Z]{1,3})$/;
let hard = 0;
for (const file of walk(root)) {
  const src = readFileSync(file, "utf8");
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    if (/i18n-ignore/.test(line) || /^\s*(\/\/|\*|\/\*)/.test(line)) return;
    for (const m of line.matchAll(/(?<![=\-])>\s*([A-Za-zÄÖÜäöüß][^<>{}()=;]*?)\s*<(?=\/|[a-zA-Z{])/g)) {
      const t = m[1].trim();
      if (t && !allow.test(t) && /[a-zäöüß]{2,}/i.test(t)) { hard++; console.log(`⚠ ${relative(root, file)}:${i + 1}: Text "${t}"`); }
    }
    for (const m of line.matchAll(/\b(aria-label|title|placeholder|alt)="([^"]*[A-Za-zÄÖÜäöü]{2,}[^"]*)"/g)) {
      hard++; console.log(`⚠ ${relative(root, file)}:${i + 1}: ${m[1]}="${m[2]}"`);
    }
  });
}
if (hard) { errors++; console.log(`✗ ${hard} fest eingebaute Texte (Katalog benutzen oder // i18n-ignore)`); }
else console.log("✓ keine fest eingebauten Texte gefunden");
process.exit(errors ? 1 : 0);
