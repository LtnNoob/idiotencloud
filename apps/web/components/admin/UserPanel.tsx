"use client";
// Benutzer im Admin Center: Profil bearbeiten, sperren/entsperren, Passwort zurücksetzen, Rollen (GR-FP-*), löschen.
// Schreibt über die Graph ins AD (PATCH/DELETE /users/{id}, /groups/{id}/members/$ref); die Graph prüft die Admin-Rolle.
// Keycloak übernimmt AD-Änderungen erst beim nächsten Abgleich, daher zeigt die Liste Änderungen sofort selbst an.
import { Copy, KeyRound, Lock, Pencil, Trash2, Unlock, UserMinus, UserPlus, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { Avatar, ErrorBox, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, Dialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph, GRAPH_BASE, useGraph, type Page } from "@/lib/graph";
import type { Group, User } from "@/lib/types";
import { generatePassword, isRoleGroup, passwordOk, useDirectory, type Usage } from "./data";
import s from "./Admin.module.css";

/** Felder, die das Panel bearbeitet (Graph-Namen; die Graph bildet sie auf AD-Attribute ab). */
const FIELDS = ["givenName", "surname", "displayName", "jobTitle", "department", "officeLocation", "mobilePhone", "businessPhone"] as const;
type Field = (typeof FIELDS)[number];
type Form = Record<Field, string>;

const formOf = (u: User): Form => ({
  givenName: u.givenName ?? "",
  surname: u.surname ?? "",
  displayName: u.displayName ?? "",
  jobTitle: u.jobTitle ?? "",
  department: u.department ?? "",
  officeLocation: u.officeLocation ?? "",
  mobilePhone: u.mobilePhone ?? "",
  businessPhone: u.businessPhones?.[0] ?? "",
});

/** Nur geänderte Felder; leer = löschen (null), wie Graph PATCH. */
function patchOf(before: Form, after: Form): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of FIELDS) {
    const v = after[k].trim();
    if (v === before[k].trim()) continue;
    if (k === "businessPhone") out.businessPhones = v ? [v] : [];
    else out[k] = v || null;
  }
  return out;
}

export function UserPanel({ user, mail, files, onClose, onPatched, onDeleted }: {
  user: User;
  mail?: Usage;
  files?: Usage;
  onClose: () => void;
  /** Änderung sofort in der Liste zeigen (Keycloak gleicht später ab) */
  onPatched: (id: string, patch: Partial<User>) => void;
  onDeleted: (id: string) => void;
}) {
  const t = useTranslations("admin.user");
  const ta = useTranslations("admin");
  const f = useFormatters();
  const toast = useToast();
  const { groups } = useDirectory();
  const memberOf = useGraph<Page<Group>>(`/users/${encodeURIComponent(user.id)}/memberOf?$top=999`, { revalidateOnFocus: false });
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<Form>(() => formOf(user));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [dialog, setDialog] = useState<null | "password" | "disable" | "delete">(null);
  const [addRole, setAddRole] = useState("");
  const enabled = user.accountEnabled !== false;
  const sam = user.onPremisesSamAccountName ?? user.userPrincipalName ?? user.id;

  // anderer Benutzer gewählt: Bearbeitung und Fehler zurücksetzen
  useEffect(() => { setEditing(false); setForm(formOf(user)); setError(null); setAddRole(""); }, [user.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const mine = useMemo(() => [...(memberOf.data?.value ?? [])].sort((a, b) => a.displayName.localeCompare(b.displayName, f.locale)), [memberOf.data, f.locale]);
  const addable = useMemo(() => (groups.data?.value ?? []).filter((g) => isRoleGroup(g) && !mine.some((m) => m.id === g.id)).sort((a, b) => a.displayName.localeCompare(b.displayName, f.locale)), [groups.data, mine, f.locale]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(e); } finally { setBusy(false); }
  }

  const save = () => run(async () => {
    const body = patchOf(formOf(user), form);
    if (!Object.keys(body).length) { setEditing(false); return; }
    await graph(`/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body });
    const patch: Partial<User> = {};
    for (const k of FIELDS) {
      const v = form[k].trim() || null;
      if (k === "businessPhone") patch.businessPhones = v ? [v] : [];
      else (patch as Record<string, unknown>)[k] = k === "displayName" ? v ?? user.displayName : v;
    }
    onPatched(user.id, patch);
    setEditing(false);
    toast("success", t("saved", { name: form.displayName.trim() || user.displayName }));
  });

  const setEnabled = (on: boolean) => run(async () => {
    await graph(`/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body: { accountEnabled: on } });
    onPatched(user.id, { accountEnabled: on });
    toast("success", t(on ? "enabledDone" : "disabledDone", { name: user.displayName }));
  });

  const ref = (id: string) => ({ "@odata.id": `${location.origin}${GRAPH_BASE}/directoryObjects/${id}` });
  const addToRole = () => run(async () => {
    const g = addable.find((x) => x.id === addRole);
    if (!g) return;
    await graph(`/groups/${encodeURIComponent(g.id)}/members/$ref`, { method: "POST", body: ref(user.id) });
    await memberOf.mutate({ value: [...mine, g] }, { revalidate: false });
    setAddRole("");
    toast("success", t("roleAdded", { name: user.displayName, group: g.displayName }));
  });
  const removeFromRole = (g: Group) => run(async () => {
    await graph(`/groups/${encodeURIComponent(g.id)}/members/${encodeURIComponent(user.id)}/$ref`, { method: "DELETE" });
    await memberOf.mutate({ value: mine.filter((x) => x.id !== g.id) }, { revalidate: false });
    toast("success", t("roleRemoved", { name: user.displayName, group: g.displayName }));
  });

  return (
    <section className={`ic-card ${s.sideCard} ${s.userPanel}`} aria-labelledby="up-h">
      <div className={s.userHead}>
        <Avatar name={user.displayName} email={user.mail ?? user.userPrincipalName} size={44} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <h2 id="up-h" className="ic-h3 ic-ellipsis">{user.displayName}</h2>
          <span className={s.upn}>{user.userPrincipalName ?? sam}</span>
          <span className={`ic-badge ${enabled ? "ic-badge-success" : ""}`} style={{ marginTop: 6, alignSelf: "flex-start" }}>
            <span className="ic-dot" style={{ width: 6, height: 6, background: enabled ? "hsl(var(--success))" : "hsl(var(--muted-foreground))" }} />
            {enabled ? ta("statusActive") : ta("statusDisabled")}
          </span>
        </div>
        <button type="button" className="ic-iconbtn" aria-label={t("close")} onClick={onClose}><X /></button>
      </div>

      <div className={s.userActions}>
        <button type="button" className="ic-cmd" disabled={busy} onClick={() => setDialog("password")}><KeyRound />{ta("resetPassword")}</button>
        {enabled
          ? <button type="button" className="ic-cmd" disabled={busy} onClick={() => setDialog("disable")}><Lock />{t("disable")}</button>
          : <button type="button" className="ic-cmd" disabled={busy} onClick={() => setEnabled(true)}><Unlock />{t("enable")}</button>}
        <button type="button" className="ic-cmd is-danger" disabled={busy} onClick={() => setDialog("delete")}><Trash2 />{t("delete")}</button>
      </div>
      {error ? <div style={{ marginBottom: 12 }}><ErrorBox error={error} /></div> : null}

      <div className={s.userSection}>
        <div className={s.userSectionHead}>
          <span className={s.subLabel}>{t("profile")}</span>
          {!editing && <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" onClick={() => { setForm(formOf(user)); setEditing(true); }}><Pencil />{t("edit")}</button>}
        </div>
        {editing ? (
          <form className={s.userForm} onSubmit={(e) => { e.preventDefault(); void save(); }}>
            {FIELDS.map((k) => (
              <div key={k} className="ic-field">
                <label htmlFor={`up-${k}`}>{t(`fields.${k}`)}</label>
                <input id={`up-${k}`} className="ic-input" value={form[k]} onChange={(e) => setForm((x) => ({ ...x, [k]: e.target.value }))} required={k === "displayName"} autoComplete="off" />
              </div>
            ))}
            <p className="ic-hint" style={{ gridColumn: "1 / -1" }}>{t("nameRuleHint")}</p>
            <div className={s.userFormFoot}>
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => setEditing(false)}>{t("cancel")}</button>
              <button type="submit" className="ic-btn ic-btn-primary" disabled={busy || !form.displayName.trim()}>{busy ? t("saving") : t("save")}</button>
            </div>
          </form>
        ) : (
          <dl className={s.userFacts}>
            {FIELDS.filter((k) => k !== "displayName").map((k) => {
              const v = formOf(user)[k];
              return v ? <div key={k}><dt>{t(`fields.${k}`)}</dt><dd>{v}</dd></div> : null;
            })}
            {mail && mail.used !== null && <div><dt>{ta("storageMail")}</dt><dd>{mail.total ? ta("storageOf", { used: f.fileSize(mail.used), total: f.fileSize(mail.total) }) : ta("storageUsed", { used: f.fileSize(mail.used) })}</dd></div>}
            {files && files.used !== null && <div><dt>{ta("storageFiles")}</dt><dd>{files.total ? ta("storageOf", { used: f.fileSize(files.used), total: f.fileSize(files.total) }) : ta("storageUsed", { used: f.fileSize(files.used) })}</dd></div>}
            {user.createdDateTime && <div><dt>{t("created")}</dt><dd>{f.date(new Date(user.createdDateTime))}</dd></div>}
            <div><dt>{t("account")}</dt><dd className={s.upn}>{sam}</dd></div>
          </dl>
        )}
      </div>

      <div className={s.userSection}>
        <span className={s.subLabel}>{t("groups")}</span>
        {memberOf.error ? <ErrorBox error={memberOf.error} /> : !memberOf.data ? <SkeletonRows rows={2} /> : (
          <ul className={s.userGroups}>
            {!mine.length && <li className="ic-hint">{t("noGroups")}</li>}
            {mine.map((g) => (
              <li key={g.id}>
                <span className="ic-ellipsis" style={{ flex: 1 }}>{g.displayName}</span>
                {isRoleGroup(g)
                  ? <button type="button" className="ic-iconbtn ic-iconbtn-sm" disabled={busy} aria-label={t("removeFromRole", { group: g.displayName })} title={t("removeFromRole", { group: g.displayName })} onClick={() => removeFromRole(g)}><UserMinus /></button>
                  : <span className="ic-label" title={t("adManagedHint")}>{t("adManaged")}</span>}
              </li>
            ))}
          </ul>
        )}
        {addable.length > 0 && (
          <div className={s.userAddRole}>
            <label htmlFor="up-role" className="ic-sr">{t("addToRole")}</label>
            <select id="up-role" className="ic-input" value={addRole} onChange={(e) => setAddRole(e.target.value)}>
              <option value="">{t("addToRole")}</option>
              {addable.map((g) => <option key={g.id} value={g.id}>{g.displayName}</option>)}
            </select>
            <button type="button" className="ic-btn ic-btn-secondary" disabled={!addRole || busy} onClick={addToRole}><UserPlus />{t("add")}</button>
          </div>
        )}
        <span className="ic-hint">{t("rolesOnlyHint")}</span>
      </div>

      {dialog === "password" && <PasswordDialog user={user} onClose={() => setDialog(null)} />}
      {dialog === "disable" && (
        <ConfirmDialog title={t("disableTitle", { name: user.displayName })} text={t("disableText")} confirmLabel={t("disable")} danger onConfirm={() => setEnabled(false)} onClose={() => setDialog(null)} />
      )}
      {dialog === "delete" && <DeleteDialog user={user} sam={sam} onClose={() => setDialog(null)} onDeleted={() => { onDeleted(user.id); toast("success", t("deleted", { name: user.displayName })); }} />}
    </section>
  );
}

/** Neues Kennwort setzen; danach einmal sichtbar zum Kopieren (nirgends gespeichert). */
export function PasswordDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const t = useTranslations("admin.user");
  const toast = useToast();
  const [pw, setPw] = useState(generatePassword);
  const [mustChange, setMustChange] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const ok = passwordOk(pw);
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await graph(`/users/${encodeURIComponent(user.id)}`, { method: "PATCH", body: { passwordProfile: { password: pw, forceChangePasswordNextSignIn: mustChange } } });
      setDone(true);
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  const copy = () => navigator.clipboard.writeText(pw).then(() => toast("success", t("copied")), () => toast("error", t("copyFailed")));
  return (
    <Dialog title={t("passwordTitle", { name: user.displayName })} onClose={onClose} width={480} footer={done
      ? <button type="button" className="ic-btn ic-btn-primary" data-autofocus onClick={onClose}>{t("done")}</button>
      : <>
          <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{t("cancel")}</button>
          <button type="button" className="ic-btn ic-btn-primary" disabled={!ok || busy} onClick={submit}>{busy ? t("saving") : t("setPassword")}</button>
        </>}>
      {done ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <p style={{ margin: 0 }}>{t(mustChange ? "passwordSetMustChange" : "passwordSet", { name: user.displayName })}</p>
          <div style={{ display: "flex", gap: 8 }}>
            <input className="ic-input ic-mono" readOnly value={pw} aria-label={t("newPassword")} onFocus={(e) => e.currentTarget.select()} style={{ fontSize: 14 }} />
            <button type="button" className="ic-btn ic-btn-secondary" onClick={copy}><Copy />{t("copy")}</button>
          </div>
          <span className="ic-hint">{t("passwordOnce")}</span>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="ic-field">
            <label htmlFor="pw-new">{t("newPassword")}</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input id="pw-new" className="ic-input ic-mono" style={{ fontSize: 14 }} value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" spellCheck={false} aria-invalid={!ok || undefined} data-autofocus />
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => setPw(generatePassword())}><KeyRound />{t("generate")}</button>
            </div>
            <span className="ic-hint" style={ok ? undefined : { color: "hsl(var(--danger))" }}>{t("passwordPolicy")}</span>
          </div>
          <label className="ic-check"><input type="checkbox" checked={mustChange} onChange={(e) => setMustChange(e.target.checked)} />{t("mustChange")}</label>
          {error ? <ErrorBox error={error} /> : null}
        </div>
      )}
    </Dialog>
  );
}

/** Löschen nur nach Eingabe des Anmeldenamens: der AD-Papierkorb ist aus, das Konto ist danach endgültig weg. */
function DeleteDialog({ user, sam, onClose, onDeleted }: { user: User; sam: string; onClose: () => void; onDeleted: () => void }) {
  const t = useTranslations("admin.user");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const match = typed.trim().toLowerCase() === sam.toLowerCase();
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await graph(`/users/${encodeURIComponent(user.id)}`, { method: "DELETE" });
      onDeleted();
      onClose();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <Dialog title={t("deleteTitle", { name: user.displayName })} onClose={onClose} width={480} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{t("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-danger-solid" disabled={!match || busy} onClick={submit}>{busy ? t("deleting") : t("deleteFinal")}</button>
    </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 14 }}>
        <p style={{ margin: 0 }}>{t("deleteText")}</p>
        <div className="ic-field">
          <label htmlFor="del-sam">{t("deleteConfirm", { sam })}</label>
          <input id="del-sam" className="ic-input ic-mono" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-autofocus />
        </div>
        {error ? <ErrorBox error={error} /> : null}
      </div>
    </Dialog>
  );
}
