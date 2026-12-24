"use client";
// Profil-Menü: Konto, Darstellung (hell/dunkel/System, Akzent), Sprache, Abmelden.
import { Check, LogOut, Settings } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { ACCENTS, MODES, applyAccent, applyLanguage, applyMode, readCookie, type Accent, type Mode } from "@/lib/prefs";
import { initials } from "@/lib/visual";
import { Menu } from "@/components/ui/overlay";
import { useShell } from "./ShellContext";

export function languageName(code: string) {
  try {
    const n = new Intl.DisplayNames([code], { type: "language" }).of(code);
    return n ? n[0].toLocaleUpperCase(code) + n.slice(1) : code;
  } catch {
    return code;
  }
}

export function useAppearance() {
  const [mode, setMode] = useState<Mode>("light");
  const [accent, setAccent] = useState<Accent>("steel");
  useEffect(() => {
    setMode((document.documentElement.dataset.mode as Mode) ?? "light");
    setAccent((readCookie("ic_accent") as Accent) ?? "steel");
  }, []);
  return {
    mode, accent,
    setMode: (m: Mode) => { applyMode(m); setMode(m); },
    setAccent: (a: Accent) => { applyAccent(a); setAccent(a); },
  };
}

export const ACCENT_SWATCH: Record<Accent, string> = {
  steel: "hsl(210 30% 50%)", blue: "hsl(221 83% 50%)", indigo: "hsl(243 75% 55%)", teal: "hsl(175 85% 30%)",
  green: "hsl(142 72% 32%)", orange: "hsl(24 90% 45%)", pink: "hsl(330 75% 48%)",
};

export function AccountMenu() {
  const t = useTranslations("account");
  const ts = useTranslations("shell");
  const { user, locales } = useShell();
  const locale = useLocale();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const ap = useAppearance();

  return (
    <>
      <button ref={ref} type="button" className="ic-me" aria-label={ts("account", { name: user.name })} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {initials(user.name || user.email)}
      </button>
      <Menu anchor={ref} open={open} onClose={() => setOpen(false)} align="end" width={300} label={t("myAccount")}>
        <div style={{ padding: "8px 14px 12px", display: "flex", flexDirection: "column", lineHeight: 1.35 }}>
          <strong style={{ fontSize: 14, fontWeight: 600 }} className="ic-ellipsis">{user.name}</strong>
          <span className="ic-label ic-ellipsis">{user.email || user.username}</span>
        </div>
        <div className="ic-menusep" />
        <div data-keep-open style={{ padding: "8px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
          <span className="ic-label">{t("mode")}</span>
          <div className="ic-seg" role="radiogroup" aria-label={t("mode")}>
            {MODES.map((m) => (
              <button key={m} type="button" role="menuitemradio" aria-checked={ap.mode === m} aria-pressed={ap.mode === m} tabIndex={-1} onClick={() => ap.setMode(m)}>
                {t(m === "light" ? "modeLight" : m === "dark" ? "modeDark" : "modeSystem")}
              </button>
            ))}
          </div>
          <span className="ic-label">{t("accent")}</span>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }} role="radiogroup" aria-label={t("accent")}>
            {ACCENTS.map((a) => (
              <button
                key={a}
                type="button"
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={ap.accent === a}
                aria-label={t(`accentNames.${a}`)}
                title={t(`accentNames.${a}`)}
                onClick={() => ap.setAccent(a)}
                style={{ width: 26, height: 26, borderRadius: 4, background: ACCENT_SWATCH[a], color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: ap.accent === a ? "0 0 0 2px hsl(var(--card)), 0 0 0 4px hsl(var(--foreground))" : undefined }}
              >
                {ap.accent === a && <Check size={14} aria-hidden="true" />}
              </button>
            ))}
          </div>
          <label className="ic-label" htmlFor="acct-lang">{t("language")}</label>
          <select
            id="acct-lang"
            className="ic-select"
            value={locale}
            onChange={async (e) => { await applyLanguage(e.target.value); router.refresh(); }}
          >
            {locales.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
          </select>
        </div>
        <div className="ic-menusep" />
        <Link role="menuitem" tabIndex={-1} className="ic-menuitem" href="/settings"><Settings />{t("settings")}</Link>
        <form method="post" action="/api/auth/logout">
          <button type="submit" role="menuitem" tabIndex={-1} className="ic-menuitem is-danger"><LogOut />{t("signOut")}</button>
        </form>
      </Menu>
    </>
  );
}
