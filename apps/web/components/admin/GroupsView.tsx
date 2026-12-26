"use client";
// Gruppen (/groups) mit Mitgliedern (/groups/{id}/members). Rollen GR-FP-<lokalteil> (Funktionspostfächer) sind über die
// Graph pflegbar: Mitglieder hinzufügen/entfernen, neue Rolle anlegen (das Postfach folgt im Abgleich). Alle übrigen
// Gruppen pflegt das AD; hier nur lesend.
import { ChevronDown, ChevronRight, Filter, Inbox, UserMinus, UserPlus, Users } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { Avatar, EmptyState, ErrorBox, ErrorState, SkeletonRows } from "@/components/ui/basics";
import { Dialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph, GRAPH_BASE, revalidate, useGraph, type Page } from "@/lib/graph";
import type { Group, User } from "@/lib/types";
import { isRoleGroup, useDirectory } from "./data";
import s from "./Admin.module.css";

export function GroupsView() {
  const t = useTranslations("admin");
  const f = useFormatters();
  const { groups } = useDirectory();
  const [open, setOpen] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const list = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return [...(groups.data?.value ?? [])]
      .filter((g) => !q || [g.displayName, g.description, g.mail].some((v) => v?.toLowerCase().includes(q)))
      .sort((a, b) => Number(isRoleGroup(b)) - Number(isRoleGroup(a)) || a.displayName.localeCompare(b.displayName, f.locale));
  }, [groups.data, filter, f.locale]);
  return (
    <div className={s.page}>
      <div className={s.head}>
        <h1 className="ic-h1">{t("groupsTitle")}</h1>
        <p className={s.subtitle}>{groups.data ? t("groupsSubtitle", { count: groups.data.value.length }) : " "}</p>
      </div>
      <section className={`ic-card ${s.tableCard}`}>
        <div className={s.toolbar} role="toolbar" aria-label={t("groupsTitle")}>
          <button type="button" className="ic-btn ic-btn-primary" onClick={() => setCreating(true)}><Inbox />{t("groups.newRole")}</button>
          <label className={s.filter}>
            <Filter size={14} aria-hidden="true" />
            <span className="ic-sr">{t("filter")}</span>
            <input type="search" placeholder={t("filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
        {groups.error ? <ErrorState error={groups.error} onRetry={() => groups.mutate()} /> : !groups.data ? <SkeletonRows rows={5} /> : !list.length ? <EmptyState compact icon={<Users />} title={t("noGroups")} /> : (
          <div className="ic-table-wrap">
            <table className={`ic-table ${s.table}`}>
              <thead><tr><th>{t("colName")}</th><th>{t("colDescription")}</th><th>{t("colMail")}</th><th>{t("colMembers")}</th></tr></thead>
              <tbody>
                {list.map((g) => <GroupRow key={g.id} g={g} open={open === g.id} onToggle={() => setOpen(open === g.id ? null : g.id)} />)}
              </tbody>
            </table>
          </div>
        )}
        <p className="ic-hint" style={{ padding: "8px 16px" }}>{t("groups.rolesHint")}</p>
      </section>
      {creating && <NewRoleDialog onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpen(id); }} />}
    </div>
  );
}

function GroupRow({ g, open, onToggle }: { g: Group; open: boolean; onToggle: () => void }) {
  const t = useTranslations("admin");
  const f = useFormatters();
  const toast = useToast();
  const { users } = useDirectory();
  const members = useGraph<Page<User>>(`/groups/${encodeURIComponent(g.id)}/members?$top=999`, { revalidateOnFocus: false });
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const role = isRoleGroup(g);
  const list = useMemo(() => members.data?.value ?? [], [members.data]);
  const n = members.data?.value.length;
  const candidates = useMemo(() => (users.data?.value ?? []).filter((u) => u.accountEnabled !== false && !list.some((m) => m.id === u.id)).sort((a, b) => a.displayName.localeCompare(b.displayName, f.locale)), [users.data, list, f.locale]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(e); } finally { setBusy(false); }
  }
  const add = () => run(async () => {
    const u = candidates.find((x) => x.id === pick);
    if (!u) return;
    await graph(`/groups/${encodeURIComponent(g.id)}/members/$ref`, { method: "POST", body: { "@odata.id": `${location.origin}${GRAPH_BASE}/directoryObjects/${u.id}` } });
    await members.mutate({ value: [...list, u] }, { revalidate: false });
    setPick("");
    toast("success", t("user.roleAdded", { name: u.displayName, group: g.displayName }));
  });
  const remove = (u: User) => run(async () => {
    await graph(`/groups/${encodeURIComponent(g.id)}/members/${encodeURIComponent(u.id)}/$ref`, { method: "DELETE" });
    await members.mutate({ value: list.filter((x) => x.id !== u.id) }, { revalidate: false });
    toast("success", t("user.roleRemoved", { name: u.displayName, group: g.displayName }));
  });

  return (
    <>
      <tr>
        <td>
          <button type="button" className={s.groupToggle} aria-expanded={open} onClick={onToggle} aria-label={`${t("showMembers")}: ${g.displayName}`}>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} className="ic-flip" />}
            <span className={s.personName}>{g.displayName}</span>
            {role && <span className="ic-badge" style={{ marginInlineStart: 6 }}>{t("groups.roleBadge")}</span>}
          </button>
        </td>
        <td className="ic-muted">{g.description ?? ""}</td>
        <td><span className={s.upn}>{g.mail ?? ""}</span></td>
        <td className="ic-muted">{n === undefined ? "…" : t("groupMembers", { count: n })}</td>
      </tr>
      {open && (
        <tr className={s.subRow}>
          <td colSpan={4}>
            {members.error ? <ErrorState compact error={members.error} /> : !members.data ? <SkeletonRows rows={2} avatar /> : (
              <ul className={s.memberList}>
                {!list.length && <li className="ic-hint">{t("groupMembers", { count: 0 })}</li>}
                {list.map((m) => (
                  <li key={m.id}>
                    <Avatar name={m.displayName} email={m.mail} size={24} />
                    <span>{m.displayName}</span>
                    <span className={s.upn} style={{ flex: 1 }}>{m.mail ?? m.userPrincipalName ?? ""}</span>
                    {role && <button type="button" className="ic-iconbtn ic-iconbtn-sm" disabled={busy} aria-label={t("user.removeFromRole", { group: g.displayName }) + `: ${m.displayName}`} title={t("groups.removeMember", { name: m.displayName })} onClick={() => remove(m)}><UserMinus /></button>}
                  </li>
                ))}
              </ul>
            )}
            {role && members.data && (
              <div className={s.userAddRole} style={{ maxWidth: 480, marginTop: 8 }}>
                <label htmlFor={`gm-${g.id}`} className="ic-sr">{t("groups.addMember")}</label>
                <select id={`gm-${g.id}`} className="ic-input" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">{t("groups.addMember")}</option>
                  {candidates.map((u) => <option key={u.id} value={u.id}>{u.displayName}{u.mail ? ` (${u.mail})` : ""}</option>)}
                </select>
                <button type="button" className="ic-btn ic-btn-secondary" disabled={!pick || busy} onClick={add}><UserPlus />{t("user.add")}</button>
              </div>
            )}
            {role && <p className="ic-hint" style={{ marginTop: 6 }}>{t("groups.roleMembersHint")}</p>}
            {error ? <div style={{ marginTop: 8 }}><ErrorBox error={error} /></div> : null}
          </td>
        </tr>
      )}
    </>
  );
}

/** Neue Rolle GR-FP-<lokalteil>: Sicherheitsgruppe im AD, das Funktionspostfach <lokalteil>@domain folgt im Abgleich. */
function NewRoleDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const t = useTranslations("admin.groups");
  const tu = useTranslations("admin.user");
  const toast = useToast();
  const { user } = useShell();
  const domain = (user.email.split("@")[1] || "wolke.example").toLowerCase();
  const [lp, setLp] = useState("");
  const [desc, setDesc] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const local = lp.trim().toLowerCase();
  const valid = /^[a-z0-9][a-z0-9._+-]{0,57}$/.test(local);
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const g = await graph<Group>("/groups", { method: "POST", body: { displayName: `GR-FP-${local}`, mailNickname: `GR-FP-${local}`, mailEnabled: false, securityEnabled: true, ...(desc.trim() ? { description: desc.trim() } : {}) } });
      await revalidate("/groups");
      toast("success", t("roleCreated", { address: `${local}@${domain}` }));
      onCreated(g.id);
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <Dialog title={t("newRole")} onClose={onClose} width={500} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tu("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={!valid || busy} onClick={submit}>{busy ? tu("saving") : t("createRole")}</button>
    </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 14 }}>
        <p style={{ margin: 0 }}>{t("newRoleText")}</p>
        <div className="ic-field">
          <label htmlFor="nr-lp">{t("localPart")}</label>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input id="nr-lp" className="ic-input ic-mono" style={{ fontSize: 14 }} value={lp} onChange={(e) => setLp(e.target.value)} placeholder={t("localPartExample")} autoComplete="off" spellCheck={false} data-autofocus aria-invalid={(!!lp && !valid) || undefined} />
            <span className="ic-mono ic-muted">@{domain}</span>
          </div>
          <span className="ic-hint" style={lp && !valid ? { color: "hsl(var(--danger))" } : undefined}>{local ? t("roleWillBe", { group: `GR-FP-${local}`, address: `${local}@${domain}` }) : t("localPartHint")}</span>
        </div>
        <div className="ic-field">
          <label htmlFor="nr-desc">{t("description")}</label>
          <input id="nr-desc" className="ic-input" value={desc} onChange={(e) => setDesc(e.target.value)} autoComplete="off" />
        </div>
        {error ? <ErrorBox error={error} /> : null}
      </div>
    </Dialog>
  );
}
