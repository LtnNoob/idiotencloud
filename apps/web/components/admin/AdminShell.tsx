"use client";
// Rahmen des Admin Centers: dunkle Kopfzeile mit Suche, linke Navigation (Benutzer, Apps, System).
// Die Admin-Prüfung steht im Layout (app/(admin)/layout.tsx); die Graph prüft jede Abfrage selbst.
import { Activity, Folder, Search, ShieldCheck, User, Users } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccountMenu } from "@/components/shell/AccountMenu";
import { Launcher } from "@/components/shell/Launcher";
import { ProductTitle } from "@/components/shell/Shell";
import s from "./Admin.module.css";

type NavItem = { key: string; href: string; icon: ReactNode };

// Nur Bereiche mit Funktion; Entwurfs-Bereiche ohne Anbindung (Gäste, Mail, Office, Chat, OpenCode, Sicherheit,
// Überwachung, Einstellungen) kommen erst mit ihrer Anbindung dazu.
const NAV: { section?: string; items: NavItem[] }[] = [
  { section: "users", items: [
    { key: "users", href: "/admin", icon: <User /> },
    { key: "groups", href: "/admin/groups", icon: <Users /> },
  ] },
  { section: "apps", items: [
    { key: "spaces", href: "/admin/spaces", icon: <Folder /> },
  ] },
  { section: "system", items: [
    { key: "health", href: "/admin/health", icon: <Activity /> },
    { key: "security", href: "/admin/security", icon: <ShieldCheck /> },
  ] },
];

function activeKey(pathname: string): string {
  if (pathname === "/admin" || pathname.startsWith("/admin/users")) return "users";
  return pathname.split("/")[2] ?? "users";
}

export function AdminShell({ children }: { children: ReactNode }) {
  const t = useTranslations();
  const pathname = usePathname();
  const router = useRouter();
  const params = useSearchParams();
  const [launcher, setLauncher] = useState(false);
  const [q, setQ] = useState(params.get("q") ?? "");
  const waffle = useRef<HTMLButtonElement>(null);
  const active = activeKey(pathname);
  useEffect(() => setLauncher(false), [pathname]);
  return (
    <div className="ic-shell">
      <a href="#main" className="ic-skip">{t("shell.skipToContent")}</a>
      <header className={`ic-suitebar ${s.bar}`}>
        <button ref={waffle} type="button" className="ic-waffle" aria-label={t("shell.appLauncher")} aria-expanded={launcher} aria-haspopup="dialog" onClick={() => setLauncher((v) => !v)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {[5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2" />))}
          </svg>
        </button>
        <Link href="/admin" className="ic-product"><ProductTitle full={t("admin.barTitle", { product: t("meta.productName") })} short={t("apps.admin")} /></Link>
        <form role="search" className="ic-search" onSubmit={(e) => { e.preventDefault(); router.push(`/admin${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`); }}>
          <Search size={16} aria-hidden="true" />
          <label htmlFor="admin-search" className="ic-sr">{t("shell.searchLabel")}</label>
          <input id="admin-search" type="search" autoComplete="off" placeholder={t("admin.searchPlaceholder")} value={q} onChange={(e) => setQ(e.target.value)} />
        </form>
        <div className="ic-suitebar-actions">
          <Link href="/" className="ic-barlink ic-hide-sm">{t("admin.backToWorkspace")}</Link>
          <AccountMenu />
        </div>
      </header>
      {launcher && <Launcher onClose={() => setLauncher(false)} anchor={waffle} />}
      <div className="ic-body">
        <nav className={s.nav} aria-label={t("admin.navLabel")}>
          {NAV.map((grp, i) => (
            <div key={i} className={s.navGroup}>
              {grp.section && <span className={s.navSection}>{t(`admin.sections.${grp.section}`)}</span>}
              {grp.items.map((it) => (
                <Link key={it.key} href={it.href} className={`${s.navItem} ${active === it.key ? s.navActive : ""}`} aria-current={active === it.key ? "page" : undefined}>
                  {it.icon}
                  <span>{t(`admin.nav.${it.key}`)}</span>
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div id="main" className="ic-main" tabIndex={-1}>{children}</div>
      </div>
    </div>
  );
}
