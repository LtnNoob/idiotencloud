"use client";
// Kontakt anlegen/bearbeiten (SOGo-CardDAV über /me/contacts).
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorBox } from "@/components/ui/basics";
import { Dialog, useToast } from "@/components/ui/overlay";
import { graph, useGraph, type Page } from "@/lib/graph";
import type { Contact } from "@/lib/types";
import s from "./People.module.css";

interface Folder { id: string; displayName: string; wellKnownName?: string | null }

export function ContactDialog({ contact, onClose, onSaved }: { contact?: Contact; onClose: () => void; onSaved: (c: Contact) => void }) {
  const t = useTranslations("people");
  const tc = useTranslations("common");
  const toast = useToast();
  const folders = useGraph<Page<Folder>>(contact ? null : "/me/contactFolders");
  const adr = contact?.businessAddress ?? {};
  const [v, setV] = useState({
    givenName: contact?.givenName ?? "",
    surname: contact?.surname ?? "",
    email1: contact?.emailAddresses?.[0]?.address ?? "",
    email2: contact?.emailAddresses?.[1]?.address ?? "",
    mobilePhone: contact?.mobilePhone ?? "",
    businessPhone: contact?.businessPhones?.[0] ?? "",
    homePhone: contact?.homePhones?.[0] ?? "",
    companyName: contact?.companyName ?? "",
    department: contact?.department ?? "",
    jobTitle: contact?.jobTitle ?? "",
    street: adr?.street ?? "",
    postalCode: adr?.postalCode ?? "",
    city: adr?.city ?? "",
    country: adr?.countryOrRegion ?? "",
    birthday: contact?.birthday?.slice(0, 10) ?? "",
    notes: contact?.personalNotes ?? "",
  });
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV((x) => ({ ...x, [k]: e.target.value }));
  const empty = !v.givenName.trim() && !v.surname.trim() && !v.email1.trim() && !v.companyName.trim();

  async function save() {
    if (empty) return;
    setBusy(true);
    setError(null);
    const displayName = [v.givenName.trim(), v.surname.trim()].filter(Boolean).join(" ") || v.companyName.trim() || v.email1.trim();
    const body = {
      givenName: v.givenName.trim(),
      surname: v.surname.trim(),
      displayName,
      emailAddresses: [v.email1, v.email2].map((x) => x.trim()).filter(Boolean).map((address) => ({ address, name: displayName })),
      mobilePhone: v.mobilePhone.trim() || null,
      businessPhones: v.businessPhone.trim() ? [v.businessPhone.trim()] : [],
      homePhones: v.homePhone.trim() ? [v.homePhone.trim()] : [],
      companyName: v.companyName.trim(),
      department: v.department.trim(),
      jobTitle: v.jobTitle.trim(),
      businessAddress: { street: v.street.trim(), postalCode: v.postalCode.trim(), city: v.city.trim(), countryOrRegion: v.country.trim() },
      birthday: v.birthday ? `${v.birthday}T00:00:00Z` : null,
      personalNotes: v.notes,
    };
    try {
      const saved = contact
        ? await graph<Contact>(`/me/contacts/${encodeURIComponent(contact.id)}`, { method: "PATCH", body })
        : await graph<Contact>(folder ? `/me/contactFolders/${encodeURIComponent(folder)}/contacts` : "/me/contacts", { method: "POST", body });
      toast("success", contact ? t("toast.saved") : t("toast.created"));
      onSaved(saved);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const field = (k: keyof typeof v, label: string, type = "text", extra?: React.InputHTMLAttributes<HTMLInputElement>) => (
    <div className="ic-field">
      <label htmlFor={`ct-${k}`}>{label}</label>
      <input id={`ct-${k}`} type={type} className="ic-input" value={v[k]} onChange={set(k)} {...extra} />
    </div>
  );

  return (
    <Dialog title={contact ? t("dialog.editTitle") : t("dialog.newTitle")} onClose={onClose} width={640} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={busy || empty} onClick={save}>{busy ? tc("saving") : tc("save")}</button>
    </>}>
      <form className={s.form} onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className={s.formRow}>
          {field("givenName", t("field.givenName"), "text", { "data-autofocus": "" } as never)}
          {field("surname", t("field.surname"))}
        </div>
        <div className={s.formRow}>
          {field("email1", t("field.email"), "email")}
          {field("email2", t("field.email2"), "email")}
        </div>
        <div className={s.formRow}>
          {field("mobilePhone", t("field.mobile"), "tel")}
          {field("businessPhone", t("field.phone"), "tel")}
          {field("homePhone", t("field.homePhone"), "tel")}
        </div>
        <div className={s.formRow}>
          {field("companyName", t("field.company"))}
          {field("department", t("field.department"))}
          {field("jobTitle", t("field.jobTitle"))}
        </div>
        <div className={s.formRow}>
          {field("street", t("field.street"))}
          {field("postalCode", t("field.postalCode"))}
          {field("city", t("field.city"))}
          {field("country", t("field.country"))}
        </div>
        <div className={s.formRow}>
          {field("birthday", t("field.birthday"), "date")}
          {!contact && (folders.data?.value.length ?? 0) > 1 && (
            <div className="ic-field">
              <label htmlFor="ct-folder">{t("field.folder")}</label>
              <select id="ct-folder" className="ic-select" value={folder} onChange={(e) => setFolder(e.target.value)}>
                <option value="">{t("defaultFolder")}</option>
                {folders.data!.value.filter((x) => x.wellKnownName !== "contacts").map((x) => <option key={x.id} value={x.id}>{x.displayName}</option>)}
              </select>
            </div>
          )}
        </div>
        <div className="ic-field">
          <label htmlFor="ct-notes">{t("field.notes")}</label>
          <textarea id="ct-notes" className="ic-textarea" rows={3} value={v.notes} onChange={set("notes")} />
        </div>
        {error ? <ErrorBox error={error} /> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
