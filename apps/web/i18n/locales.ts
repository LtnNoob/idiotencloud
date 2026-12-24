// Sprachen: jede Datei messages/<locale>.json ist eine Sprache (ohne Codeänderung).
// Pseudo-Sprachen zum Testen (PSEUDO_LOCALES=1): "en-XA" (+40 % Länge, Akzente), "ar-XB" (rechts nach links).
import "server-only";
import { readdirSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_LOCALE = "de";
export const FALLBACK_LOCALE = "en";
export const PSEUDO = ["en-XA", "ar-XB"] as const;

let cache: string[] | undefined;
export function catalogLocales(): string[] {
  if (!cache) {
    try {
      cache = readdirSync(join(process.cwd(), "messages")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();
    } catch {
      cache = [DEFAULT_LOCALE, FALLBACK_LOCALE];
    }
  }
  return cache;
}

export function availableLocales(): string[] {
  return process.env.PSEUDO_LOCALES === "1" ? [...catalogLocales(), ...PSEUDO] : catalogLocales();
}

/** "de-AT" -> "de", wenn nur "de" vorhanden ist. */
export function matchLocale(tag: string | undefined | null): string | undefined {
  if (!tag) return undefined;
  const all = availableLocales();
  const t = tag.trim().replace("_", "-");
  const exact = all.find((l) => l.toLowerCase() === t.toLowerCase());
  if (exact) return exact;
  const base = t.split("-")[0].toLowerCase();
  return all.find((l) => l.toLowerCase() === base);
}

export function fromAcceptLanguage(h: string | null): string | undefined {
  if (!h) return undefined;
  const tags = h.split(",").map((p) => {
    const [tag, ...params] = p.trim().split(";");
    const q = params.find((x) => x.trim().startsWith("q="));
    return { tag, q: q ? Number(q.split("=")[1]) : 1 };
  }).sort((a, b) => b.q - a.q);
  for (const { tag } of tags) {
    const m = matchLocale(tag);
    if (m) return m;
  }
  return undefined;
}

const RTL = new Set(["ar", "he", "fa", "ur", "ps", "dv", "yi"]);
export function directionOf(locale: string): "ltr" | "rtl" {
  if (locale === "ar-XB") return "rtl";
  return RTL.has(locale.split("-")[0].toLowerCase()) ? "rtl" : "ltr";
}
