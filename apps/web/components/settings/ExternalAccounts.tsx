"use client";
// Einstellungen › Mail › Weitere E-Mail-Konten (wie Outlook „Konto hinzufügen“): Liste mit Status und letztem Fehler,
// Hinzufügen (Adresse + Passwort → Erkennung → Verbindungstest beim Speichern; „Manuell einrichten“ klappt die
// Serverfelder auf), Bearbeiten, Prüfen, Entfernen. Das Passwort geht nur an die Graph und kommt nie zurück.
import { AlertTriangle, CheckCircle2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { ErrorBox, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, Dialog, useToast } from "@/components/ui/overlay";
import { refreshMail, useExternalAccounts } from "@/components/mail/useMail";
import { useFormatters } from "@/lib/format";
import { graph, revalidate } from "@/lib/graph";
import type { ExternalMailAccount, MailDiscovery, MailServer } from "@/lib/types";
import s from "./Settings.module.css";

const BASE = "/me/externalMailAccounts";
/** einzig gültige Paare aus Port und Verschlüsselung (wie die Graph prüft) */
const PAIR_LIST = { imap: [[993, "tls"], [143, "starttls"]], smtp: [[465, "tls"], [587, "starttls"]] } as const;

interface Form {
  emailAddress: string;
  password: string;
  displayName: string;
  senderName: string;
  userName: string;
  imap: MailServer;
  smtp: MailServer;
  saveToSentItems: boolean;
}

const emptyForm = (): Form => ({
  emailAddress: "", password: "", displayName: "", senderName: "", userName: "",
  imap: { host: "", port: 993, security: "tls" }, smtp: { host: "", port: 587, security: "starttls" }, saveToSentItems: true,
});

export function ExternalAccounts({ id }: { id: string }) {
  const t = useTranslations("settings.accounts");
  const toast = useToast();
  const f = useFormatters();
  const q = useExternalAccounts();
  const [editing, setEditing] = useState<ExternalMailAccount | "new" | null>(null);
  const [removing, setRemoving] = useState<ExternalMailAccount | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const reload = async () => { await q.mutate(); void refreshMail(); };

  async function test(a: ExternalMailAccount) {
    setTesting(a.id);
    try {
      const r = await graph<ExternalMailAccount>(`${BASE}/${encodeURIComponent(a.id)}/test`, { method: "POST" });
      toast(r.status === "ok" ? "success" : "error", r.status === "ok" ? t("testOk", { address: a.emailAddress }) : r.lastError?.message ?? t("statusError"));
      await q.mutate();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setTesting(null);
    }
  }

  const list = q.data?.value ?? [];
  return (
    <section id={`s-${id}`} className={`ic-card ${s.card}`} aria-labelledby={`h-${id}`}>
      <h2 id={`h-${id}`} className="ic-panel-title">{t("title")}</h2>
      <div className={s.sessionsHead}>
        <p className="ic-hint" style={{ flex: "1 1 320px" }}>{t("intro")}</p>
        <button type="button" className="ic-btn ic-btn-primary" onClick={() => setEditing("new")}><Plus />{t("add")}</button>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <SkeletonRows rows={2} /> : !list.length ? (
        <p className="ic-hint" style={{ padding: "10px 0" }}>{t("none")}</p>
      ) : (
        <div className="ic-table-wrap">
          <table className={`ic-table ${s.sessionTable}`}>
            <thead>
              <tr><th>{t("account")}</th><th>{t("server")}</th><th>{t("status")}</th><th><span className="ic-sr">{t("actions")}</span></th></tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id}>
                  <td>
                    <div style={{ fontWeight: 500 }}>{a.displayName || a.emailAddress}</div>
                    {a.displayName && a.displayName !== a.emailAddress && <div className="ic-label">{a.emailAddress}</div>}
                  </td>
                  <td className="ic-muted">{a.imap.host}</td>
                  <td>
                    {a.status === "error" ? (
                      <>
                        <span className="ic-badge ic-badge-danger"><AlertTriangle size={12} aria-hidden="true" />{t("statusError")}</span>
                        {a.lastError && <div className="ic-hint" style={{ maxWidth: 320 }}>{a.lastError.message} · {f.relative(new Date(a.lastError.dateTime))}</div>}
                      </>
                    ) : (
                      <span className="ic-badge ic-badge-success"><CheckCircle2 size={12} aria-hidden="true" />{t("statusOk")}</span>
                    )}
                  </td>
                  <td style={{ textAlign: "end", whiteSpace: "nowrap" }}>
                    <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" disabled={testing === a.id} onClick={() => test(a)}><RefreshCw />{testing === a.id ? t("testing") : t("test")}</button>
                    <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => setEditing(a)}>{t("edit")}</button>
                    <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("remove", { address: a.emailAddress })} title={t("remove", { address: a.emailAddress })} onClick={() => setRemoving(a)}><Trash2 /></button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <AccountDialog account={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} onSaved={async (a, created) => { setEditing(null); toast("success", created ? t("added", { address: a.emailAddress }) : t("saved")); await reload(); }} />}
      {removing && (
        <ConfirmDialog
          title={t("removeTitle")}
          text={t("removeText", { address: removing.emailAddress })}
          confirmLabel={t("removeConfirm")}
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await graph(`${BASE}/${encodeURIComponent(removing.id)}`, { method: "DELETE" });
              toast("success", t("removed", { address: removing.emailAddress }));
              await reload();
              await revalidate(`${BASE}/${encodeURIComponent(removing.id)}`);
            } catch (e) {
              toast("error", (e as Error).message);
            }
          }}
        />
      )}
    </section>
  );
}

/** Hinzufügen (zweistufig: Adresse + Passwort → Vorschlag prüfen/ändern → speichern) oder Bearbeiten. */
function AccountDialog({ account, onClose, onSaved }: { account?: ExternalMailAccount; onClose: () => void; onSaved: (a: ExternalMailAccount, created: boolean) => void }) {
  const t = useTranslations("settings.accounts");
  const tc = useTranslations("common");
  const editing = !!account;
  const [form, setForm] = useState<Form>(() => account
    ? { emailAddress: account.emailAddress, password: "", displayName: account.displayName === account.emailAddress ? "" : account.displayName, senderName: account.senderName ?? "", userName: account.userName, imap: account.imap, smtp: account.smtp, saveToSentItems: account.saveToSentItems }
    : emptyForm());
  const [step, setStep] = useState<"address" | "details">(editing ? "details" : "address");
  const [found, setFound] = useState<MailDiscovery | null>(null);
  const [manual, setManual] = useState(editing);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const set = (p: Partial<Form>) => setForm((x) => ({ ...x, ...p }));
  const formRef = useRef<HTMLFormElement>(null);
  // nach "Weiter" den Fokus in den neuen Schritt setzen (Tastatur, Bildschirmleser)
  useEffect(() => { if (step === "details" && !editing) formRef.current?.querySelector<HTMLElement>("input, select, [role=status]")?.focus(); }, [step, editing]);
  // während der Prüfung nicht per Escape/Schliessen abbrechen (die Anfrage liefe weiter)
  const safeClose = () => { if (!busy) onClose(); };
  const setServer = (k: "imap" | "smtp", p: Partial<MailServer>) => setForm((x) => ({ ...x, [k]: { ...x[k], ...p } }));

  async function lookup() {
    setBusy(true);
    setError(null);
    try {
      const d = await graph<MailDiscovery>(`${BASE}/discover?emailAddress=${encodeURIComponent(form.emailAddress.trim())}`);
      setFound(d);
      set({
        userName: d.userName,
        imap: d.imap ?? form.imap,
        smtp: d.smtp ?? form.smtp,
        saveToSentItems: d.saveToSentItems,
      });
      // geraten oder unvollständig: Serverfelder aufklappen, sonst wäre Speichern ohne Hinweis gesperrt
      setManual(d.source === "guess" || !d.imap || !d.smtp);
      setStep("details");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const common = { displayName: form.displayName.trim() || null, senderName: form.senderName.trim() || null, userName: form.userName.trim(), imap: form.imap, smtp: form.smtp, saveToSentItems: form.saveToSentItems };
      const a = editing
        ? await graph<ExternalMailAccount>(`${BASE}/${encodeURIComponent(account!.id)}`, { method: "PATCH", body: { ...common, ...(form.password ? { password: form.password } : {}) } })
        : await graph<ExternalMailAccount>(BASE, { method: "POST", body: { ...common, displayName: common.displayName ?? undefined, senderName: common.senderName ?? undefined, emailAddress: form.emailAddress.trim(), password: form.password } });
      onSaved(a, !editing);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const unsupported = found && !found.supported;
  const serverChanged = editing && (form.imap.host !== account!.imap.host || form.smtp.host !== account!.smtp.host || form.userName.trim() !== account!.userName);
  const canSave = !busy && !unsupported && !!form.imap.host && !!form.smtp.host && !!form.userName.trim() && (editing ? !serverChanged || !!form.password : !!form.password);
  const footer = step === "address" ? (
    <>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose} disabled={busy}>{tc("cancel")}</button>
      <button type="submit" form="acc-form" className="ic-btn ic-btn-primary" disabled={busy || !form.emailAddress.includes("@") || !form.password}>{busy ? t("searching") : t("next")}</button>
    </>
  ) : (
    <>
      {!editing && <button type="button" className="ic-btn ic-btn-secondary" onClick={() => { setStep("address"); setError(null); }} disabled={busy}>{t("back")}</button>}
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose} disabled={busy}>{tc("cancel")}</button>
      <button type="submit" form="acc-form" className="ic-btn ic-btn-primary" disabled={!canSave}>{busy ? t("checking") : t("testSave")}</button>
    </>
  );

  return (
    <Dialog title={editing ? t("editTitle", { address: account!.emailAddress }) : t("addTitle")} onClose={safeClose} footer={footer} width={600}>
      <form id="acc-form" ref={formRef} className={s.fields} onSubmit={(e) => { e.preventDefault(); if (step === "address") void lookup(); else if (canSave) void save(); }}>
        {error ? <ErrorBox error={error} /> : null}
        {step === "address" ? (
          <>
            <p className="ic-hint">{t("addIntro")}</p>
            <div className="ic-field">
              <label htmlFor="acc-email">{t("emailAddress")}</label>
              <input id="acc-email" className="ic-input" type="email" autoComplete="off" autoFocus required value={form.emailAddress} onChange={(e) => set({ emailAddress: e.target.value })} />
            </div>
            <div className="ic-field">
              <label htmlFor="acc-pass">{t("password")}</label>
              <input id="acc-pass" className="ic-input" type="password" autoComplete="new-password" required value={form.password} onChange={(e) => set({ password: e.target.value })} />
              <span className="ic-hint">{t("passwordHint")}</span>
            </div>
          </>
        ) : (
          <>
            {found && (
              <div className={s.tile} role="status" tabIndex={-1}>
                <strong>{found.provider ? t("foundProvider", { provider: found.provider }) : found.source === "guess" ? t("foundNothing") : t("foundSettings")}</strong>
                {found.hints.map((h) => <span key={h.code} className="ic-muted" style={{ fontSize: 14 }}>{h.message}</span>)}
              </div>
            )}
            {!unsupported && (
              <>
                {editing && (
                  <div className="ic-field">
                    <label htmlFor="acc-pass2">{t("passwordNew")}</label>
                    <input id="acc-pass2" className="ic-input" type="password" autoComplete="new-password" value={form.password} placeholder={t("passwordKeep")} onChange={(e) => set({ password: e.target.value })} />
                    {serverChanged && <span className="ic-hint">{t("passwordForServerChange")}</span>}
                  </div>
                )}
                <div className={s.two}>
                  <div className="ic-field">
                    <label htmlFor="acc-name">{t("displayName")}</label>
                    <input id="acc-name" className="ic-input" maxLength={120} value={form.displayName} placeholder={form.emailAddress} onChange={(e) => set({ displayName: e.target.value })} />
                  </div>
                  <div className="ic-field">
                    <label htmlFor="acc-sender">{t("senderName")}</label>
                    <input id="acc-sender" className="ic-input" maxLength={120} value={form.senderName} onChange={(e) => set({ senderName: e.target.value })} />
                  </div>
                </div>
                <label className="ic-check">
                  <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />
                  {t("manual")}
                </label>
                {manual && (
                  <>
                    <div className="ic-field">
                      <label htmlFor="acc-user">{t("userName")}</label>
                      <input id="acc-user" className="ic-input" autoComplete="off" value={form.userName} onChange={(e) => set({ userName: e.target.value })} />
                    </div>
                    {(["imap", "smtp"] as const).map((k) => (
                      <fieldset key={k} className={s.two} style={{ border: 0, padding: 0, margin: 0 }}>
                        <legend className="ic-field-label" style={{ gridColumn: "1 / -1" }}>{t(k === "imap" ? "incoming" : "outgoing")}</legend>
                        <div className="ic-field">
                          <label htmlFor={`acc-${k}-host`}>{t("host")}</label>
                          <input id={`acc-${k}-host`} className="ic-input" autoComplete="off" spellCheck={false} value={form[k].host} onChange={(e) => setServer(k, { host: e.target.value.trim() })} />
                        </div>
                        <div className="ic-field">
                          <label htmlFor={`acc-${k}-port`}>{t("connection")}</label>
                          <select id={`acc-${k}-port`} className="ic-select" value={`${form[k].port}/${form[k].security}`} onChange={(e) => { const [p, sec] = e.target.value.split("/"); setServer(k, { port: Number(p), security: sec as MailServer["security"] }); }}>
                            {PAIR_LIST[k].map(([p, sec]) => <option key={`${p}/${sec}`} value={`${p}/${sec}`}>{t(sec === "tls" ? "portTls" : "portStarttls", { port: p })}</option>)}
                            {!PAIR_LIST[k].some(([p, sec]) => p === form[k].port && sec === form[k].security) && (
                              <option value={`${form[k].port}/${form[k].security}`}>{t("portInvalid", { port: form[k].port, security: form[k].security })}</option>
                            )}
                          </select>
                        </div>
                      </fieldset>
                    ))}
                    <label className="ic-check">
                      <input type="checkbox" checked={form.saveToSentItems} onChange={(e) => set({ saveToSentItems: e.target.checked })} />
                      {t("saveToSent")}
                    </label>
                    <span className="ic-hint">{t("securityHint")}</span>
                  </>
                )}
              </>
            )}
          </>
        )}
      </form>
    </Dialog>
  );
}
