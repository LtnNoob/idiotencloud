"use client";
// Hülle wie im Workspace-Entwurf: Suite-Leiste oben (48 px), schmale App-Leiste links (68 px),
// auf dem Handy eine Leiste unten. Inhalte der Apps füllen den Rest.
import { MoreHorizontal, Search, Settings } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { APPS, ICONS, RAIL, app, appForPath, railFor, visibleFor, type AppId } from "@/lib/apps";
import { ApprovalsButton } from "@/components/freigaben/FreigabenView";
import { PathIcon } from "@/components/ui/basics";
import { AccountMenu } from "./AccountMenu";
import { Launcher } from "./Launcher";
import { useShell } from "./ShellContext";

// Platzhalter der Suche je App wie im Entwurf (Chat, Websites, OpenCode eingeschlossen)
const SEARCH_KEYS = new Set(["mail", "calendar", "files", "tasks", "people", "notes", "chat", "sites", "opencode"]);
const MOBILE_NAV: AppId[] = ["home", "mail", "calendar", "files"];

export function Shell({ children }: { children: ReactNode }) {
  const t = useTranslations();
  const pathname = usePathname();
  const current = appForPath(pathname);
  const active = railFor(current);
  const { user } = useShell();
  const [launcher, setLauncher] = useState(false);
  // Handy: Suche ausserhalb von Start als eigene Zeile zum Aufklappen (Mobile-Entwurf)
  const [mobileSearch, setMobileSearch] = useState(false);
  const waffle = useRef<HTMLButtonElement>(null);

  useEffect(() => { setLauncher(false); setMobileSearch(false); }, [pathname]);
  useEffect(() => { if (mobileSearch) document.getElementById("suite-search")?.focus(); }, [mobileSearch]);

  return (
    <div className="ic-shell">
      <a href="#main" className="ic-skip">{t("shell.skipToContent")}</a>
      <header className={`ic-suitebar is-app-${current} ${current === "home" ? "is-home" : ""} ${mobileSearch ? "is-searching" : ""}`}>
        <button
          ref={waffle}
          type="button"
          className="ic-waffle"
          aria-label={t("shell.appLauncher")}
          aria-expanded={launcher}
          aria-haspopup="dialog"
          onClick={() => setLauncher((v) => !v)}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {[5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2" />))}
          </svg>
        </button>
        <Link href="/" className="ic-product">
          {current === "home" ? t("meta.productName") : <ProductTitle full={t("shell.productWithApp", { product: t("meta.productName"), app: t(`apps.${current}`) })} short={t(`apps.${current}`)} />}
        </Link>
        <SuiteSearch app={current} />
        <div className="ic-suitebar-actions">
          {current !== "home" && (
            <button type="button" className="ic-barbtn ic-mobile-only" aria-label={t("shell.searchLabel")} aria-expanded={mobileSearch} onClick={() => setMobileSearch((v) => !v)}><Search /></button>
          )}
          <OpenCodeButton current={current} />
          <ApprovalsButton />
          {current === "home" && (
            <Link href="/settings" className="ic-barbtn ic-hide-sm" aria-label={t("shell.settings")}><Settings /></Link>
          )}
          <AccountMenu />
        </div>
      </header>
      {launcher && <Launcher onClose={() => setLauncher(false)} anchor={waffle} />}
      <div className="ic-body">
        <nav className="ic-rail" aria-label={t("shell.railLabel")}>
          {RAIL.filter(visibleFor(user)).map((id) => {
            const a = app(id);
            const on = active === id;
            return (
              <Link key={id} href={a.href} className={`ic-railitem ${on ? "is-active" : ""}`} aria-current={on ? "page" : undefined}>
                <PathIcon d={a.icon} size={22} stroke={1.8} />
                <span>{t(`apps.${id}`)}</span>
              </Link>
            );
          })}
        </nav>
        <div id="main" className="ic-main" tabIndex={-1}>
          {children}
        </div>
      </div>
      <nav className="ic-mobilenav" aria-label={t("shell.railLabel")}>
        {MOBILE_NAV.filter(visibleFor(user)).map((id) => {
          const a = app(id);
          const on = active === id;
          return (
            <Link key={id} href={a.href} className={on ? "is-active" : ""} aria-current={on ? "page" : undefined}>
              <PathIcon d={a.icon} size={22} stroke={1.8} />
              <span>{t(`apps.${id}`)}</span>
            </Link>
          );
        })}
        <button type="button" onClick={() => setLauncher(true)} aria-haspopup="dialog">
          <MoreHorizontal size={22} strokeWidth={1.8} aria-hidden="true" />
          <span>{t("common.more")}</span>
        </button>
      </nav>
    </div>
  );
}

/** Titel in der Suite-Leiste: am Desktop "IdiotenCloud · App", auf dem Handy nur die App; Screenreader hören immer den vollen Namen. */
export function ProductTitle({ full, short }: { full: string; short: string }) {
  return (
    <>
      <span className="ic-sr">{full}</span>
      <span className="ic-product-full" aria-hidden="true">{full}</span>
      <span className="ic-product-short" aria-hidden="true">{short}</span>
    </>
  );
}

function SuiteSearch({ app: current }: { app: AppId }) {
  const t = useTranslations("shell");
  const router = useRouter();
  const params = useSearchParams();
  const { searchHandler, searchValue, setSearchValue } = useShell();
  useEffect(() => {
    if (current === "search") setSearchValue(params.get("q") ?? "");
  }, [current, params, setSearchValue]);
  const key = SEARCH_KEYS.has(current) ? current : "default";
  return (
    <form
      role="search"
      className="ic-search"
      onSubmit={(e) => {
        e.preventDefault();
        const q = searchValue.trim();
        if (searchHandler.current) searchHandler.current(q);
        else if (q) router.push(`/search?q=${encodeURIComponent(q)}`);
      }}
    >
      <Search size={16} aria-hidden="true" />
      <label className="ic-sr" htmlFor="suite-search">{t("searchLabel")}</label>
      <input
        id="suite-search"
        type="search"
        autoComplete="off"
        placeholder={t(`searchPlaceholder.${key}`)}
        value={searchValue}
        onChange={(e) => {
          setSearchValue(e.target.value);
          if (!e.target.value && searchHandler.current) searchHandler.current("");
        }}
      />
    </form>
  );
}

function OpenCodeButton({ current }: { current: AppId }) {
  const t = useTranslations("shell");
  if (current === "opencode") return null;
  return (
    <Link href="/opencode" className="ic-ocbtn">
      <PathIcon d={ICONS.opencode} size={16} />
      <span className="ic-hide-sm">{t("opencode")}</span>
    </Link>
  );
}

export const ALL_APPS = APPS;
