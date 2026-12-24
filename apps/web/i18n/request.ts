// next-intl: Sprache, Zeitzone und Katalog je Anfrage.
// Reihenfolge der Sprache: Benutzer-Einstellung (Cookie ic_lang, beim Anmelden aus mailboxSettings.language
// übernommen) -> Keycloak-Claim "locale" -> Accept-Language -> Deutsch.
import { cookies, headers } from "next/headers";
import { getRequestConfig } from "next-intl/server";
import { getSession } from "@/lib/server/session";
import { DEFAULT_LOCALE, FALLBACK_LOCALE, fromAcceptLanguage, matchLocale } from "./locales";
import { pseudoCatalog } from "./pseudo";
import { DEFAULT_TIMEZONE, toIanaZone } from "./timezone";

type Catalog = Record<string, unknown>;

function deepMerge(base: Catalog, over: Catalog): Catalog {
  const out: Catalog = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = v && typeof v === "object" && b && typeof b === "object" ? deepMerge(b as Catalog, v as Catalog) : v;
  }
  return out;
}

function missingKeys(ref: Catalog, cat: Catalog, prefix = ""): string[] {
  return Object.entries(ref).flatMap(([k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    if (!(k in cat)) return [key];
    return v && typeof v === "object" ? missingKeys(v as Catalog, (cat[k] ?? {}) as Catalog, key) : [];
  });
}

const warned = new Set<string>();

async function load(locale: string): Promise<Catalog> {
  return (await import(`../messages/${locale}.json`)).default as Catalog;
}

export async function resolveLocale(): Promise<string> {
  const store = await cookies();
  const fromCookie = matchLocale(store.get("ic_lang")?.value);
  if (fromCookie) return fromCookie;
  const s = await getSession().catch(() => undefined);
  const fromClaim = matchLocale(s?.user.locale);
  if (fromClaim) return fromClaim;
  return fromAcceptLanguage((await headers()).get("accept-language")) ?? DEFAULT_LOCALE;
}

export default getRequestConfig(async () => {
  const locale = await resolveLocale();
  const store = await cookies();
  const timeZone = toIanaZone(store.get("ic_tz")?.value) ?? DEFAULT_TIMEZONE;
  const fallback = await load(FALLBACK_LOCALE);
  let messages: Catalog;
  if (locale === "en-XA" || locale === "ar-XB") messages = pseudoCatalog(fallback, locale === "ar-XB") as Catalog;
  else {
    const own = locale === FALLBACK_LOCALE ? fallback : await load(locale).catch(() => ({}) as Catalog);
    if (process.env.NODE_ENV !== "production" && locale !== FALLBACK_LOCALE && !warned.has(locale)) {
      warned.add(locale);
      const miss = missingKeys(fallback, own);
      if (miss.length) console.warn(`[i18n] ${locale}: ${miss.length} Schlüssel fehlen, Rückfall auf Englisch:`, miss.slice(0, 20).join(", "));
    }
    // Fehlende Schlüssel fallen auf Englisch zurück
    messages = deepMerge(fallback, own);
  }
  return {
    locale,
    timeZone,
    messages,
    now: new Date(),
    onError(err) {
      if (process.env.NODE_ENV !== "production") console.warn("[i18n]", err.message);
    },
    getMessageFallback({ namespace, key }) {
      return [namespace, key].filter(Boolean).join(".");
    },
  };
});
