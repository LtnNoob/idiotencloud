"use client";
// Websites (Team-Bereiche auf OpenCloud) nach Entwurf Sites.dc.html – nur Ansicht, Anbindung folgt.
import { Copy, Plus, RefreshCw, Share2, Star, Upload, UserPlus } from "lucide-react";
import { useTranslations } from "next-intl";
import { FileTile, SoonBanner } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import { initials } from "@/lib/visual";
import s from "./Sites.module.css";

const NAV = ["home", "documents", "pages", "lists", "contents", "settings"] as const;
const NEWS = [
  { key: "news1", by: "Tobias Brandt", daysAgo: 0, band: "--tile-mail", tag: "announcement" },
  { key: "news2", by: "Alex Nordmann", daysAgo: 3, band: "--tile-teal", tag: "howto" },
] as const;
const DOCS = [
  { name: "Archive 2025", folder: true, count: 14, daysAgo: 295, by: "Tobias Brandt" },
  { name: "Cutover-Runbook.odt", size: 96 * 1024, daysAgo: 4, by: "Tobias Brandt" },
  { name: "Backup-Restore.odt", size: 72 * 1024, daysAgo: 6, by: "Alex Nordmann" },
  { name: "Inventory Mannheim.ods", size: 48 * 1024, daysAgo: 5, by: "Tobias Brandt" },
  { name: "Network-Overview.odp", size: 2.4 * 1024 * 1024, daysAgo: 14, by: "Jana Keller" },
  { name: "Firewall-Rules.xlsx", size: 31 * 1024, daysAgo: 20, by: "Alex Nordmann" },
  { name: "Vendor-Contract-ISP.pdf", size: 540 * 1024, daysAgo: 34, by: "Jana Keller" },
];
const ACTIVITY = [
  { who: "Tobias Brandt", what: "edited", file: "Cutover-Runbook.odt", daysAgo: 4 },
  { who: "Jana Keller", what: "added", file: "Network-Overview.odp", daysAgo: 14 },
  { who: "", what: "posted", file: "", daysAgo: 3 },
  { who: "Tobias Brandt", what: "joined", file: "", daysAgo: 32 },
] as const;
const QUICK = ["cloudPanel", "onCall", "inventory", "access"] as const;
const LIB_CMDS = [
  { key: "upload", icon: Upload },
  { key: "share", icon: Share2 },
  { key: "copyLink", icon: Copy },
  { key: "sync", icon: RefreshCw },
] as const;

export function SitesView() {
  const t = useTranslations("sites");
  const f = useFormatters();
  const ago = (d: number) => new Date(f.now.getTime() - d * 86400000);
  const used = 38, total = 100;

  return (
    <div className={s.page}>
      <div className={s.top}>
        <div className={s.hero}>
          <span className={s.siteTile} aria-hidden="true">IT</span>
          <div className={s.heroText}>
            <h1 className="ic-h1">{t("sample.siteName")}</h1>
            <p className={s.heroMeta}>{t("siteMeta", { count: 8 })}</p>
          </div>
          <div className={s.heroActions}>
            <button type="button" className="ic-btn ic-btn-secondary" disabled><Star size={14} />{t("following")}</button>
            <button type="button" className="ic-btn ic-btn-secondary" disabled><UserPlus size={14} />{t("shareSite")}</button>
          </div>
        </div>
        <nav aria-label={t("siteNav")} className={s.siteNav}>
          {NAV.map((n) => (
            <span key={n} className={`${s.siteNavItem} ${n === "documents" ? s.siteNavActive : ""}`} aria-current={n === "documents" ? "page" : undefined}>{t(`nav.${n}`)}</span>
          ))}
        </nav>
      </div>

      <main className={s.main}>
        <div className={s.left}>
          <SoonBanner text={t("soon")} />
          <section className={s.section}>
            <div className={s.sectionHead}>
              <h2 className="ic-h2">{t("news")}</h2>
              <span className={s.link}>{t("addNews")}</span>
            </div>
            <div className={s.newsGrid}>
              {NEWS.map((n) => (
                <div key={n.key} className={`ic-card ${s.news}`}>
                  <span className={s.newsBand} style={{ background: `hsl(var(${n.band}))` }}>{t(`newsTag.${n.tag}`)}</span>
                  <span className={s.newsText}>
                    <span className={s.newsTitle}>{t(`sample.${n.key}`)}</span>
                    <span className="ic-muted" style={{ fontSize: 13 }}>{n.by} · {n.daysAgo === 0 ? t("today") : f.weekday(ago(n.daysAgo))}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>

          <section className={`ic-card ${s.library}`}>
            <div role="toolbar" aria-label={t("libraryCommands")} className={s.libToolbar}>
              <button type="button" className="ic-btn ic-btn-primary" disabled><Plus size={14} />{t("cmd.new")}</button>
              {LIB_CMDS.map(({ key, icon: Icon }) => (
                <button key={key} type="button" className="ic-cmd" disabled><Icon />{t(`cmd.${key}`)}</button>
              ))}
            </div>
            <div className={s.crumbs}>
              <h2 className={s.crumb}>{t("documents")}</h2>
              <span className="ic-muted ic-flip" aria-hidden="true">›</span>
              <span className={s.crumb}>{t("sample.folder")}</span>
            </div>
            <div className="ic-table-wrap">
              <table className={`ic-table ${s.table}`}>
                <thead>
                  <tr>
                    <th>{t("col.name")}</th>
                    <th>{t("col.modified")}</th>
                    <th>{t("col.modifiedBy")}</th>
                    <th style={{ textAlign: "end" }}>{t("col.size")}</th>
                  </tr>
                </thead>
                <tbody>
                  {DOCS.map((d) => (
                    <tr key={d.name}>
                      <td><span className={s.docName}><FileTile name={d.name} folder={!!d.folder} /><span className="ic-ellipsis" style={{ fontWeight: 500 }}>{d.name}</span></span></td>
                      <td className="ic-muted">{d.daysAgo < 7 ? f.weekday(ago(d.daysAgo)) : f.dateShort(ago(d.daysAgo))}</td>
                      <td className="ic-muted">{d.by}</td>
                      <td className="ic-muted" style={{ textAlign: "end", whiteSpace: "nowrap" }}>{d.folder ? t("items", { count: d.count ?? 0 }) : f.fileSize(d.size)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <aside className={s.aside}>
          <section className={`ic-card ${s.box}`}>
            <h2 className={s.boxTitle}>{t("quickLinks")}</h2>
            {QUICK.map((q) => <span key={q} className={s.quick}>{t(`quick.${q}`)}</span>)}
          </section>
          <section className={`ic-card ${s.box}`} style={{ gap: 10 }}>
            <h2 className={s.boxTitle}>{t("activity")}</h2>
            {ACTIVITY.map((a, i) => (
              <div key={i} className={s.act}>
                <span className={s.actAvatar} aria-hidden="true">{a.who ? initials(a.who) : "FH"}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  {t.rich(`act.${a.what}`, { who: a.who.split(" ")[0], file: a.file, b: (c) => <b style={{ fontWeight: 600 }}>{c}</b> })}
                  <br />
                  <span className="ic-label">{a.daysAgo < 7 ? `${f.weekday(ago(a.daysAgo))}, ${f.time(ago(a.daysAgo))}` : f.dateShort(ago(a.daysAgo))}</span>
                </span>
              </div>
            ))}
          </section>
          <section className={`ic-card ${s.box}`} style={{ gap: 8 }}>
            <h2 className={s.boxTitle}>{t("storage")}</h2>
            <div className={s.storageRow}>
              <span style={{ flex: 1 }}>{t("storageUsed", { used: f.fileSize(used * 1024 ** 3), total: f.fileSize(total * 1024 ** 3) })}</span>
              <span className="ic-muted">{f.percent(used / total)}</span>
            </div>
            <div className={s.bar} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-label={t("storage")}><div style={{ width: `${used}%` }} /></div>
            <span className="ic-label">{t("storageSync", { count: 6 })}</span>
          </section>
        </aside>
      </main>
    </div>
  );
}
