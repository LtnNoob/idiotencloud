"use client";
// Bereiche (Entwurf AdminSpaces): Team-Ablagen aus /drives, Mitglieder aus den Freigaben der Wurzel – nur lesend;
// Anlegen/Kontingent/Mitglieder/Richtlinien des Entwurfs erst mit Anbindung.
import { ArrowRight, Folder } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { Avatar, EmptyState, ErrorState, SkeletonRows } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import { useGraph, type Page } from "@/lib/graph";
import type { Drive, Permission } from "@/lib/types";
import { initials } from "@/lib/visual";
import { useDirectory, usageColor } from "./data";
import s from "./Admin.module.css";

const COLORS = ["--tile-teal", "--tile-note", "--tile-sheet", "--tile-slide", "--tile-mail", "--tile-file"];

function roleOf(p: Permission): "manager" | "editor" | "viewer" {
  const r = (p.roles ?? []).join(" ").toLowerCase();
  if (/manager|owner/.test(r)) return "manager";
  if (/write|edit/.test(r)) return "editor";
  return "viewer";
}

export function SpacesView() {
  const t = useTranslations("admin.spaces");
  const f = useFormatters();
  const { spaces, drives } = useDirectory();
  const [sel, setSel] = useState<string | null>(null);
  const list = useMemo(() => [...spaces].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "", f.locale)), [spaces, f.locale]);
  const used = list.reduce((n, d) => n + (d.quota?.used ?? 0), 0);
  const current = list.find((d) => d.id === sel) ?? list[0];
  return (
    <div className={s.page}>
      <div className={s.head}>
        <h1 className="ic-h1">{t("title")}</h1>
        <p className={s.subtitle}>{drives.data ? t("subtitle", { count: list.length, used: f.fileSize(used) }) : " "}</p>
      </div>
      <div className={s.columns}>
        <section className={`ic-card ${s.tableCard}`}>
          {drives.error ? <ErrorState error={drives.error} onRetry={() => drives.mutate()} /> : !drives.data ? <SkeletonRows rows={5} /> : !list.length ? <EmptyState compact icon={<Folder />} title={t("noSpaces")} /> : (
            <div className="ic-table-wrap">
              <table className={`ic-table ${s.table}`}>
                <thead><tr><th>{t("colSpace")}</th><th>{t("colManagers")}</th><th>{t("colStorage")}</th><th>{t("colSite")}</th></tr></thead>
                <tbody>
                  {list.map((d, i) => {
                    const u = d.quota?.used ?? 0, tot = d.quota?.total ?? 0;
                    const p = tot ? Math.min(1, u / tot) : 0;
                    const on = current?.id === d.id;
                    return (
                      <tr key={d.id} aria-selected={on} className={on ? s.rowOn : undefined} onClick={() => setSel(d.id)}>
                        <td>
                          <button type="button" className={s.person} onClick={() => setSel(d.id)} aria-pressed={on}>
                            <span className={s.spaceTile} style={{ background: `hsl(var(${COLORS[i % COLORS.length]}))` }}>{initials(d.name ?? "?")}</span>
                            <span className={s.personName}>{d.name}</span>
                          </button>
                        </td>
                        <td className="ic-muted">{d.owner?.user?.displayName ?? d.owner?.group?.displayName ?? "—"}</td>
                        <td>
                          <span className={s.usage}>
                            <span className={s.usageText}>{tot ? `${f.fileSize(u)} / ${f.fileSize(tot)}` : f.fileSize(u)}</span>
                            {tot ? <span className={s.usageBar}><span style={{ width: `${Math.max(2, p * 100)}%`, background: usageColor(p) }} /></span> : null}
                          </span>
                        </td>
                        <td><span className="ic-badge">{t("siteFilesOnly")}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <aside className={s.side}>{current ? <SpaceDetail d={current} color={COLORS[list.indexOf(current) % COLORS.length]} /> : <div className={`ic-card ${s.sideCard}`}><p className="ic-hint">{t("selectHint")}</p></div>}</aside>
      </div>
    </div>
  );
}

function SpaceDetail({ d, color }: { d: Drive; color: string }) {
  const t = useTranslations("admin.spaces");
  const f = useFormatters();
  const perms = useGraph<Page<Permission>>(`/drives/${encodeURIComponent(d.id)}/root/permissions`, { revalidateOnFocus: false });
  const used = f.fileSize(d.quota?.used ?? 0);
  const people = (perms.data?.value ?? []).filter((p) => p.grantedToV2?.user || p.grantedToV2?.group || p.grantedTo?.user);
  return (
    <section className={`ic-card ${s.sideCard}`} aria-labelledby="sp-h">
      <div className={s.spaceHead}>
        <span className={s.spaceTileBig} style={{ background: `hsl(var(${color}))` }}>{initials(d.name ?? "?")}</span>
        <div style={{ minWidth: 0 }}>
          <h2 id="sp-h" className="ic-h3 ic-ellipsis">{d.name}</h2>
          <Link href={`/files?drive=${encodeURIComponent(d.id)}`} className={s.tileLink}>{t("openSite")} <ArrowRight size={12} className="ic-flip" style={{ display: "inline" }} /></Link>
        </div>
      </div>
      <span className={s.subLabel}>{t("members")}</span>
      {perms.error ? <p className="ic-hint">{t("noMembers")}</p> : !perms.data ? <SkeletonRows rows={2} avatar /> : !people.length ? <p className="ic-hint">{t("noMembers")}</p> : (
        <ul className={s.memberRoles}>
          {people.map((p) => {
            const who = p.grantedToV2?.user ?? p.grantedToV2?.group ?? p.grantedTo?.user;
            return (
              <li key={p.id}>
                <Avatar name={who?.displayName ?? "?"} size={28} />
                <span className="ic-ellipsis" style={{ flex: 1 }}>{who?.displayName}</span>
                <span className="ic-label">{t(`roles.${roleOf(p)}`)}</span>
              </li>
            );
          })}
        </ul>
      )}
      <span className={s.subLabel} style={{ marginTop: 12 }}>{t("quota")}</span>
      <span>{d.quota?.total ? t("quotaValue", { total: f.fileSize(d.quota.total), used }) : t("quotaUnlimited", { used })}</span>
    </section>
  );
}
