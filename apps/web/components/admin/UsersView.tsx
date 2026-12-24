"use client";
// Aktive Benutzer (Entwurf Admin): Kennzahlen, Befehlsleiste, Benutzertabelle; Zeile öffnet den Benutzer (UserPanel),
// sonst steht rechts der Dienstzustand.
import { Download, Filter, KeyRound, UserPlus } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, EmptyState, ErrorState, SkeletonRows } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import type { User } from "@/lib/types";
import { useDirectory, useUsage, usageColor, type Usage } from "./data";
import { HealthCard } from "./HealthCard";
import { PasswordDialog, UserPanel } from "./UserPanel";
import s from "./Admin.module.css";

export function UsersView({ overview = false }: { overview?: boolean }) {
  const t = useTranslations("admin");
  const f = useFormatters();
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [filter, setFilter] = useState(params.get("q") ?? "");
  const { users, groups, storage, driveOf } = useDirectory();
  const usage = useUsage();
  // Änderungen aus dem Panel: sofort zeigen, Keycloak übernimmt sie erst beim Abgleich mit dem AD
  const [overrides, setOverrides] = useState<Record<string, Partial<User>>>({});
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [resetFor, setResetFor] = useState<User | null>(null);
  const all = useMemo(() => (users.data?.value ?? []).filter((u) => !gone.has(u.id)).map((u) => (overrides[u.id] ? { ...u, ...overrides[u.id] } : u)), [users.data, overrides, gone]);
  const selectedId = params.get("user");
  const selected = all.find((u) => u.id === selectedId);
  const panelRef = useRef<HTMLDivElement>(null);
  const select = (id: string | null) => {
    const p = new URLSearchParams(params.toString());
    if (id) p.set("user", id); else p.delete("user");
    router.replace(`${pathname}${p.size ? `?${p}` : ""}`, { scroll: false });
  };
  // auf schmalen Bildschirmen steht das Panel unter der Tabelle: hinscrollen
  useEffect(() => {
    if (selected && window.matchMedia("(max-width: 1100px)").matches) panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return all
      .filter((u) => !q || [u.displayName, u.userPrincipalName, u.mail, u.department].some((v) => v?.toLowerCase().includes(q)))
      .sort((a, b) => a.displayName.localeCompare(b.displayName, f.locale));
  }, [all, filter, f.locale]);
  const active = all.filter((u) => u.accountEnabled !== false).length;
  const monthStart = new Date(f.now.getFullYear(), f.now.getMonth(), 1).getTime();
  const newThisMonth = all.filter((u) => u.createdDateTime && Date.parse(u.createdDateTime) >= monthStart).length;
  const mailboxes = all.filter((u) => u.mail).length;

  function exportCsv() {
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [[t("colName"), t("colUpn"), t("colMail"), t("colStatus")], ...list.map((u) => [u.displayName, u.userPrincipalName, u.mail, u.accountEnabled === false ? t("statusDisabled") : t("statusActive")])];
    const blob = new Blob(["﻿" + rows.map((r) => r.map(esc).join(";")).join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = t("exportFile");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  return (
    <div className={s.page}>
      <div className={s.head}>
        <h1 className="ic-h1">{t(overview ? "nav.home" : "usersTitle")}</h1>
        <p className={s.subtitle}>{users.data && groups.data ? t("usersSubtitle", { users: all.length, groups: groups.data.value.length }) : " "}</p>
      </div>
      <div className={s.stats}>
        <Stat label={t("stats.users")} value={users.data ? f.number(active) : "…"} hint={t("stats.usersHint", { count: newThisMonth })} />
        {usage.available
          ? <Stat label={t("stats.storage")} value={f.fileSize(usage.totals.mail + usage.totals.files)} hint={t("stats.storageHintBoth", { mail: f.fileSize(usage.totals.mail), files: f.fileSize(usage.totals.files) })} />
          : <Stat label={t("stats.storage")} value={f.fileSize(storage.used)} hint={storage.total ? t("stats.storageHint", { total: f.fileSize(storage.total) }) : t("stats.storageHintNoTotal")} />}
        <Stat label={t("stats.mailboxes")} value={users.data ? f.number(mailboxes) : "…"} hint={t("stats.mailboxesHint", { count: mailboxes })} />
      </div>
      <div className={s.columns}>
        <section className={`ic-card ${s.tableCard}`} aria-label={t("usersTitle")}>
          <div className={s.toolbar} role="toolbar" aria-label={t("usersTitle")}>
            <Link href="/admin/users/new" className="ic-btn ic-btn-primary"><UserPlus />{t("addUser")}</Link>
            <button type="button" className="ic-cmd" onClick={() => selected && setResetFor(selected)} disabled={!selected} title={selected ? undefined : t("selectUserFirst")}><KeyRound />{t("resetPassword")}</button>
            <button type="button" className="ic-cmd" onClick={exportCsv} disabled={!list.length}><Download />{t("export")}</button>
            <label className={s.filter}>
              <Filter size={14} aria-hidden="true" />
              <span className="ic-sr">{t("filter")}</span>
              <input type="search" placeholder={t("filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
            </label>
          </div>
          {users.error ? <ErrorState error={users.error} onRetry={() => users.mutate()} /> : !users.data ? <SkeletonRows rows={6} avatar /> : !list.length ? <EmptyState compact title={t("noUsers")} /> : (
            <div className="ic-table-wrap">
              <table className={`ic-table ${s.table}`}>
                <thead>
                  <tr><th>{t("colName")}</th><th>{t("colUpn")}</th><th>{t("colApps")}</th><th>{t("colStorage")}</th><th>{t("colStatus")}</th></tr>
                </thead>
                <tbody>
                  {list.map((u) => <UserRow key={u.id} u={u} drive={driveOf(u)} mail={usage.mailOf(u)} files={usage.filesOf(u)} selected={u.id === selected?.id} onSelect={() => select(u.id === selected?.id ? null : u.id)} />)}
                </tbody>
              </table>
            </div>
          )}
          {usage.denied && <p className="ic-hint" style={{ padding: "8px 16px" }}>{t("storageAdminOnly")}</p>}
        </section>
        <aside className={`${s.side} ${selected ? s.sideWide : ""}`} ref={panelRef}>
          {selected && (
            <UserPanel
              user={selected}
              mail={usage.mailOf(selected)}
              files={usage.filesOf(selected)}
              onClose={() => select(null)}
              onPatched={(id, patch) => setOverrides((o) => ({ ...o, [id]: { ...o[id], ...patch } }))}
              onDeleted={(id) => { setGone((g) => new Set(g).add(id)); select(null); }}
            />
          )}
          <HealthCard />
        </aside>
      </div>
      {resetFor && <PasswordDialog user={resetFor} onClose={() => setResetFor(null)} />}
    </div>
  );
}

/** Belegung mit Balken (Postfach bzw. Dateien); ohne Kontingent nur die Belegung. */
function UsageLine({ label, usage }: { label?: string; usage: Usage }) {
  const t = useTranslations("admin");
  const f = useFormatters();
  const { used, total } = usage;
  if (used === null) return null;
  const p = total ? Math.min(1, used / total) : 0;
  return (
    <span className={s.usage}>
      <span className={s.usageText}>{label ? `${label} · ` : ""}{total ? t("storageOf", { used: f.fileSize(used), total: f.fileSize(total) }) : t("storageUsed", { used: f.fileSize(used) })}</span>
      {total ? <span className={s.usageBar}><span style={{ width: `${Math.max(2, p * 100)}%`, background: usageColor(p) }} /></span> : null}
    </span>
  );
}

function UserRow({ u, drive, mail, files, selected, onSelect }: { u: User; drive?: ReturnType<ReturnType<typeof useDirectory>["driveOf"]>; mail?: Usage; files?: Usage; selected: boolean; onSelect: () => void }) {
  const t = useTranslations("admin");
  const f = useFormatters();
  const used = drive?.quota?.used ?? null;
  const total = drive?.quota?.total ?? null;
  const p = used !== null && total ? Math.min(1, used / total) : 0;
  const enabled = u.accountEnabled !== false;
  // Berichte (Admins): Postfach und Dateien getrennt; sonst wie bisher das sichtbare Laufwerk
  const fromReports = mail || files;
  return (
    <tr aria-selected={selected} className={`${s.rowClick} ${selected ? s.rowOn : ""}`} onClick={onSelect}>
      <td>
        <button type="button" className={s.person} onClick={(e) => { e.stopPropagation(); onSelect(); }} aria-pressed={selected} aria-label={t("openUser", { name: u.displayName })}>
          <Avatar name={u.displayName} email={u.mail ?? u.userPrincipalName} size={28} />
          <span className={s.personName}>{u.displayName}</span>
        </button>
      </td>
      <td><span className={s.upn}><BreakAt value={u.userPrincipalName ?? u.onPremisesSamAccountName ?? ""} /></span></td>
      <td>
        <span className={s.apps}>
          {u.mail && <span className={s.app}>{t("appMail")}</span>}
          {drive && <span className={s.app}>{t("appFiles")}</span>}
          {drive && <span className={s.app}>{t("appOffice")}</span>}
        </span>
      </td>
      <td>
        {fromReports ? (
          <span style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {mail && <UsageLine label={t("storageMail")} usage={mail} />}
            {files && <UsageLine label={t("storageFiles")} usage={files} />}
          </span>
        ) : used !== null ? (
          <span className={s.usage}>
            <span className={s.usageText}>{total ? t("storageOf", { used: f.fileSize(used), total: f.fileSize(total) }) : t("storageUsed", { used: f.fileSize(used) })}</span>
            {total ? <span className={s.usageBar}><span style={{ width: `${Math.max(2, p * 100)}%`, background: usageColor(p) }} /></span> : null}
          </span>
        ) : <span className="ic-muted">—</span>}
      </td>
      <td>
        <span className={`ic-badge ${enabled ? "ic-badge-success" : ""}`}>
          <span className="ic-dot" style={{ width: 6, height: 6, background: enabled ? "hsl(var(--success))" : "hsl(var(--muted-foreground))" }} />
          {enabled ? t("statusActive") : t("statusDisabled")}
        </span>
      </td>
    </tr>
  );
}

/** Anmeldename mit Umbruchstelle vor dem "@" (sonst bricht die schmale Spalte mitten im Domänennamen um). */
function BreakAt({ value }: { value: string }) {
  const i = value.indexOf("@");
  return i > 0 ? <>{value.slice(0, i)}<wbr />{value.slice(i)}</> : <>{value}</>;
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className={`ic-card ${s.stat}`}>
      <span className="ic-label">{label}</span>
      <span className={s.statValue}>{value}</span>
      <span className="ic-label">{hint}</span>
    </div>
  );
}
