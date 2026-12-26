"use client";
// Benutzer hinzufügen (Entwurf AdminAddUser): Grunddaten → Apps & Speicher → Gruppen → Prüfen.
// POST /users (Lebenszyklus der Graph), danach Gruppen über POST /groups/{id}/members/$ref.
// Antwortet die Graph mit 501, zeigt die Seite sauber "folgt" und behält die Eingaben.
import { ArrowLeft, Check, KeyRound } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { ErrorBox, PathIcon, SoonBanner } from "@/components/ui/basics";
import { useToast } from "@/components/ui/overlay";
import { ICONS } from "@/lib/apps";
import { graph, GraphError, GRAPH_BASE, revalidate } from "@/lib/graph";
import type { User } from "@/lib/types";
import { generatePassword, isRoleGroup, passwordOk, useDirectory } from "./data";
import s from "./Admin.module.css";

const STEPS = ["basics", "apps", "groups", "review"] as const;
const SAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

function suggestUsername(given: string, sur: string) {
  const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "");
  return [norm(given), norm(sur)].filter(Boolean).join(".").slice(0, 20);
}

export function AddUserView() {
  const t = useTranslations("admin.add");
  const ta = useTranslations("admin");
  const router = useRouter();
  const toast = useToast();
  const { user } = useShell();
  const { groups } = useDirectory();
  const domain = (user.email.split("@")[1] || "wolke.example").toLowerCase();
  const [step, setStep] = useState(0);
  const [form, setForm] = useState({ givenName: "", surname: "", displayName: "", username: "", jobTitle: "", department: "", password: generatePassword(), forceChange: true, enabled: true });
  const [touchedUser, setTouchedUser] = useState(false);
  const [touchedName, setTouchedName] = useState(false);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notYet, setNotYet] = useState(false);

  const set = (p: Partial<typeof form>) => setForm((f) => {
    const n = { ...f, ...p };
    if (!touchedName && ("givenName" in p || "surname" in p)) n.displayName = [n.givenName, n.surname].filter(Boolean).join(" ");
    if (!touchedUser && ("givenName" in p || "surname" in p)) n.username = suggestUsername(n.givenName, n.surname);
    return n;
  });
  const name = form.displayName.trim() || t("newUser");
  const upn = `${form.username || "…"}@${domain}`;
  const basicsOk = !!form.givenName.trim() && !!form.surname.trim() && !!form.displayName.trim() && SAM.test(form.username) && !form.username.endsWith(".") && passwordOk(form.password);
  // Über die Graph pflegbar sind nur Rollen (GR-FP-*); die übrigen Gruppen pflegt das AD
  const roleGroups = useMemo(() => (groups.data?.value ?? []).filter(isRoleGroup).sort((a, b) => a.displayName.localeCompare(b.displayName)), [groups.data]);
  const groupNames = useMemo(() => roleGroups.filter((g) => chosen.has(g.id)).map((g) => g.displayName), [roleGroups, chosen]);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const body = {
        accountEnabled: form.enabled,
        displayName: form.displayName.trim(),
        givenName: form.givenName.trim(),
        surname: form.surname.trim(),
        mailNickname: form.username,
        userPrincipalName: upn,
        ...(form.jobTitle.trim() ? { jobTitle: form.jobTitle.trim() } : {}),
        ...(form.department.trim() ? { department: form.department.trim() } : {}),
        passwordProfile: { password: form.password, forceChangePasswordNextSignIn: form.forceChange },
      };
      const created = await graph<User>("/users", { method: "POST", body });
      for (const g of roleGroups) {
        if (!chosen.has(g.id)) continue;
        try {
          await graph(`/groups/${encodeURIComponent(g.id)}/members/$ref`, { method: "POST", body: { "@odata.id": `${location.origin}${GRAPH_BASE}/directoryObjects/${created.id}` } });
        } catch (e) {
          toast("error", t("groupFailed", { group: g.displayName, message: (e as Error).message }));
        }
      }
      void revalidate("/users");
      toast("success", t("created", { name: created.displayName }));
      router.push("/admin");
    } catch (e) {
      if (e instanceof GraphError && e.notImplemented) setNotYet(true);
      else setError(e);
    } finally {
      setBusy(false);
    }
  }

  const apps = [
    { key: "appMail", hint: "appMailHint", icon: ICONS.mail, tile: "--tile-mail", fixed: true },
    { key: "appFiles", hint: "appFilesHint", icon: ICONS.files, tile: "--tile-teal", fixed: true },
    { key: "appOffice", hint: "appOfficeHint", icon: ICONS.document, tile: "--tile-doc", fixed: true },
    { key: "appTasks", hint: "appTasksHint", icon: ICONS.tasks, tile: "--tile-amber", fixed: true },
    { key: "appOpencode", hint: "appOpencodeHint", icon: ICONS.opencode, tile: "--tile-code", fixed: true },
  ] as const;

  return (
    <div className={s.page}>
      <Link href="/admin" className={s.backLink}><ArrowLeft size={14} className="ic-flip" />{t("backToUsers")}</Link>
      <h1 className="ic-h1">{t("title")}</h1>
      <ol className={s.steps} aria-label={t("stepOf", { current: step + 1, total: STEPS.length })}>
        {STEPS.map((k, i) => (
          <li key={k}>
            <button type="button" className={`${s.step} ${i === step ? s.stepOn : ""} ${i < step ? s.stepDone : ""}`} aria-current={i === step ? "step" : undefined} disabled={i > step && !basicsOk} onClick={() => setStep(i)}>
              <span className={s.stepNum}>{i < step ? <Check size={12} /> : i + 1}</span>
              {t(`steps.${k}`)}
            </button>
          </li>
        ))}
      </ol>
      {notYet && <SoonBanner text={`${t("notYet")}: ${t("notYetText")}`} />}
      <div className={s.columns}>
        <section className={`ic-card ${s.formCard}`}>
          {step === 0 && (
            <>
              <h2 className="ic-panel-title">{t("basicsFor")}</h2>
              <div className={s.formGrid}>
                <Field id="au-given" label={t("givenName")} value={form.givenName} onChange={(v) => set({ givenName: v })} required />
                <Field id="au-sur" label={t("surname")} value={form.surname} onChange={(v) => set({ surname: v })} required />
                <Field id="au-name" label={t("displayName")} value={form.displayName} onChange={(v) => { setTouchedName(true); set({ displayName: v }); }} required />
                <Field id="au-user" label={t("username")} value={form.username} onChange={(v) => { setTouchedUser(true); set({ username: v.trim() }); }} required hint={t("usernameHint", { upn })} invalid={!!form.username && !SAM.test(form.username) ? t("invalidUsername") : undefined} mono />
                <Field id="au-job" label={t("jobTitle")} value={form.jobTitle} onChange={(v) => set({ jobTitle: v })} />
                <Field id="au-dep" label={t("department")} value={form.department} onChange={(v) => set({ department: v })} />
                <div className="ic-field" style={{ gridColumn: "1 / -1" }}>
                  <label htmlFor="au-pw">{t("password")}</label>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input id="au-pw" className="ic-input ic-mono" style={{ fontSize: 14 }} value={form.password} onChange={(e) => set({ password: e.target.value })} autoComplete="new-password" spellCheck={false} />
                    <button type="button" className="ic-btn ic-btn-secondary" onClick={() => set({ password: generatePassword() })}><KeyRound />{t("generatePassword")}</button>
                  </div>
                  <span className="ic-hint" style={passwordOk(form.password) ? undefined : { color: "hsl(var(--danger))" }}>{passwordOk(form.password) ? t("passwordHint") : ta("user.passwordPolicy")}</span>
                </div>
                <label className="ic-check"><input type="checkbox" checked={form.forceChange} onChange={(e) => set({ forceChange: e.target.checked })} />{t("forceChange")}</label>
                <label className="ic-check"><input type="checkbox" checked={form.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{t("enabled")}</label>
              </div>
            </>
          )}
          {step === 1 && (
            <>
              <h2 className="ic-panel-title">{t("appsFor", { name })}</h2>
              <ul className={s.appList}>
                {apps.map((a) => (
                  <li key={a.key}>
                    <input type="checkbox" checked disabled aria-label={t(a.key)} />
                    <span className={s.appTile} style={{ background: `hsl(var(${a.tile}))` }}><PathIcon d={a.icon} size={16} /></span>
                    <span className={s.appText}><span className={s.policyTitle}>{t(a.key)}</span><span className="ic-label">{t(a.hint)}</span></span>
                  </li>
                ))}
              </ul>
              <p className="ic-hint">{t("appsAutomatic")}</p>
            </>
          )}
          {step === 2 && (
            <>
              <h2 className="ic-panel-title">{t("groupsFor", { name })}</h2>
              <p className="ic-hint" style={{ marginBottom: 10 }}>{ta("user.rolesOnlyHint")}</p>
              {!roleGroups.length ? <p className="ic-hint">{t("noGroups")}</p> : (
                <ul className={s.groupPick}>
                  {roleGroups.map((g) => (
                    <li key={g.id}>
                      <label className="ic-check">
                        <input type="checkbox" checked={chosen.has(g.id)} onChange={(e) => setChosen((c) => { const n = new Set(c); if (e.target.checked) n.add(g.id); else n.delete(g.id); return n; })} />
                        <span>{g.displayName}{g.description ? <span className="ic-label"> · {g.description}</span> : null}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {step === 3 && (
            <>
              <h2 className="ic-panel-title">{t("reviewFor", { name })}</h2>
              <dl className={s.review}>
                <dt>{t("displayName")}</dt><dd>{form.displayName}</dd>
                <dt>{t("username")}</dt><dd className={s.upn}>{upn}</dd>
                {form.jobTitle && <><dt>{t("jobTitle")}</dt><dd>{form.jobTitle}</dd></>}
                {form.department && <><dt>{t("department")}</dt><dd>{form.department}</dd></>}
                <dt>{ta("nav.groups")}</dt><dd>{groupNames.join(", ") || "—"}</dd>
              </dl>
              <p className="ic-hint">{t("addressNote")}</p>
              {error ? <div style={{ marginTop: 12 }}><ErrorBox error={error} /></div> : null}
            </>
          )}
          <div className={s.formFoot}>
            {step > 0 ? <button type="button" className="ic-btn ic-btn-secondary ic-btn-lg" onClick={() => setStep(step - 1)}>{t("back")}</button> : <span />}
            {step < STEPS.length - 1 ? (
              <button type="button" className="ic-btn ic-btn-primary ic-btn-lg" disabled={!basicsOk} onClick={() => setStep(step + 1)}>{t("next", { step: t(`steps.${STEPS[step + 1]}`) })}</button>
            ) : (
              <button type="button" className="ic-btn ic-btn-primary ic-btn-lg" disabled={!basicsOk || busy} onClick={create}>{busy ? t("creating") : t("create")}</button>
            )}
          </div>
        </section>
        <aside className={`ic-card ${s.sideCard}`} aria-labelledby="wgc-h">
          <h2 id="wgc-h" className="ic-panel-title">{t("whatGetsCreated")}</h2>
          <div className={s.created}>
            <strong>{name}</strong>
            <span className={s.upn}>{upn}</span>
            {(form.jobTitle || form.department) && <span className="ic-label">{[form.jobTitle, form.department].filter(Boolean).join(" · ")}</span>}
          </div>
          <ul className={s.createdList}>
            {[
              [t("createdAccount"), t("createdAccountHint")],
              [t("createdMailbox"), t("createdMailboxHint")],
              [t("createdFiles"), t("createdFilesHint")],
              [t("createdGroups", { count: groupNames.length, names: groupNames.join(", ") }), t("createdGroupsHint")],
              [t("createdGraph", { name: form.username || "…" }), t("createdGraphHint")],
            ].map(([a, b]) => (
              <li key={a}><Check size={14} aria-hidden="true" /><span><span>{a}</span><span className="ic-label">{b}</span></span></li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}

function Field({ id, label, value, onChange, required, hint, invalid, mono }: { id: string; label: string; value: string; onChange: (v: string) => void; required?: boolean; hint?: string; invalid?: string; mono?: boolean }) {
  const t = useTranslations("admin.add");
  return (
    <div className="ic-field">
      <label htmlFor={id}>{label}{required ? <span aria-hidden="true"> *</span> : null}</label>
      <input id={id} className={`ic-input ${mono ? "ic-mono" : ""}`} style={mono ? { fontSize: 14 } : undefined} value={value} onChange={(e) => onChange(e.target.value)} required={required} aria-invalid={invalid ? true : undefined} aria-describedby={hint || invalid ? `${id}-h` : undefined} />
      {(invalid || hint) && <span id={`${id}-h`} className="ic-hint" style={invalid ? { color: "hsl(var(--danger))" } : undefined}>{invalid ?? hint}</span>}
      {required && !value.trim() && <span className="ic-sr">{t("required")}</span>}
    </div>
  );
}
