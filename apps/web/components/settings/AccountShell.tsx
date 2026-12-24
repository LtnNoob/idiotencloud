"use client";
// Kopfzeile der Kontoseiten wie im Settings-Entwurf: App-Starter, "IdiotenCloud · Mein Konto", Zurück zur Suite, Konto.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AccountMenu } from "@/components/shell/AccountMenu";
import { Launcher } from "@/components/shell/Launcher";
import { ProductTitle } from "@/components/shell/Shell";

const AccountUrl = createContext("");
export const useAccountUrl = () => useContext(AccountUrl);

export function AccountShell({ children, accountUrl }: { children: ReactNode; accountUrl: string }) {
  const t = useTranslations();
  const pathname = usePathname();
  const [launcher, setLauncher] = useState(false);
  const waffle = useRef<HTMLButtonElement>(null);
  useEffect(() => setLauncher(false), [pathname]);
  return (
    <AccountUrl.Provider value={accountUrl}>
      <div className="ic-shell">
        <a href="#main" className="ic-skip">{t("shell.skipToContent")}</a>
        <header className="ic-suitebar">
          <button ref={waffle} type="button" className="ic-waffle" aria-label={t("shell.appLauncher")} aria-expanded={launcher} aria-haspopup="dialog" onClick={() => setLauncher((v) => !v)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              {[5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2" />))}
            </svg>
          </button>
          <Link href="/settings" className="ic-product"><ProductTitle full={t("settings.barTitle", { product: t("meta.productName") })} short={t("settings.title")} /></Link>
          <div className="ic-suitebar-actions">
            <Link href="/" className="ic-barlink">{t("settings.backToWorkspace")}</Link>
            <AccountMenu />
          </div>
        </header>
        {launcher && <Launcher onClose={() => setLauncher(false)} anchor={waffle} />}
        <div className="ic-body">
          <div id="main" className="ic-main" tabIndex={-1}>{children}</div>
        </div>
      </div>
    </AccountUrl.Provider>
  );
}
