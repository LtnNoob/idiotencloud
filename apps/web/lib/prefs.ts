"use client";
// Darstellung (Farbmodus, Akzent) und Sprache: wirken sofort, gemerkt per Cookie (nicht geheim).
// Die Sprache wird zusätzlich in mailboxSettings.language gespeichert (Mail-Antworten, Kalender …).
import { graph } from "./graph";

export const MODES = ["light", "dark", "system"] as const;
export const ACCENTS = ["steel", "blue", "indigo", "teal", "green", "orange", "pink"] as const;
export type Mode = (typeof MODES)[number];
export type Accent = (typeof ACCENTS)[number];

function setCookie(name: string, value: string) {
  document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${400 * 86400}; SameSite=Lax`;
}

export function readCookie(name: string): string | undefined {
  const m = document.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : undefined;
}

export function applyMode(mode: Mode) {
  document.documentElement.dataset.mode = mode;
  setCookie("ic_mode", mode);
}

export function applyAccent(accent: Accent) {
  if (accent === "steel") delete document.documentElement.dataset.accent;
  else document.documentElement.dataset.accent = accent;
  setCookie("ic_accent", accent);
}

/** Sprache umstellen: Cookie sofort, Graph im Hintergrund; danach neu rendern (router.refresh()). */
export async function applyLanguage(locale: string) {
  setCookie("ic_lang", locale);
  // Pseudo-Sprachen nicht in die Graph schreiben
  if (/-X[AB]$/.test(locale)) return;
  await graph("/me/mailboxSettings", { method: "PATCH", body: { language: { locale } } }).catch(() => undefined);
}

export function applyTimeZone(tz: string) {
  setCookie("ic_tz", tz);
}
