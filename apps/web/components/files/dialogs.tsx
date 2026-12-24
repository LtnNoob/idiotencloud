"use client";
// Dialoge der Dateien-App: Name (neu/umbenennen), Verschieben (Ordnerauswahl), Teilen (Links + Personen).
import { ChevronRight, Copy, Folder, Link2, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { Avatar, ErrorBox, SkeletonRows } from "@/components/ui/basics";
import { Dialog, useToast } from "@/components/ui/overlay";
import { PeoplePicker } from "@/components/ui/PeoplePicker";
import { useFormatters } from "@/lib/format";
import { graphAll, useGraph, type Page } from "@/lib/graph";
import type { DriveItem, EmailAddress, Permission, User } from "@/lib/types";
import { createLink, deletePermission, driveBase, invite, itemPath, ROLE_EDITOR_FILE, ROLE_EDITOR_FOLDER, ROLE_VIEWER } from "./api";
import { roleLabel } from "./DetailsPane";
import s from "./Files.module.css";

export function NameDialog({ title, label, initial, confirm, onSubmit, onClose, selectStem }: { title: string; label: string; initial: string; confirm: string; onSubmit: (name: string) => Promise<void>; onClose: () => void; selectStem?: boolean }) {
  const tc = useTranslations("common");
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, selectStem && dot > 0 ? dot : initial.length);
  }, [initial, selectStem]);
  const invalid = !name.trim() || /[\\/]/.test(name);
  const submit = async () => {
    if (invalid) return;
    setBusy(true);
    setErr(null);
    try { await onSubmit(name.trim()); onClose(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Dialog title={title} onClose={onClose} width={440} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={busy || invalid} onClick={submit}>{confirm}</button>
    </>}>
      <form className="ic-field" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label htmlFor="file-name">{label}</label>
        <input ref={input} id="file-name" className="ic-input" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={invalid} />
      </form>
      {err != null && <ErrorBox error={err} />}
    </Dialog>
  );
}

/** Ordner im Laufwerk durchwandern und als Ziel wählen. */
export function MoveDialog({ driveId, items, onMove, onClose }: { driveId: string | null; items: DriveItem[]; onMove: (destId: string) => Promise<void>; onClose: () => void }) {
  const t = useTranslations("files");
  const tc = useTranslations("common");
  const [stack, setStack] = useState<{ id?: string; name: string }[]>([{ name: t("places.myFiles") }]);
  const [busy, setBusy] = useState(false);
  const cur = stack[stack.length - 1];
  const ref = cur.id ? `${itemPath(driveId, cur.id)}` : `${driveBase(driveId)}/root`;
  const meta = useGraph<DriveItem>(ref);
  const kids = useGraph<Page<DriveItem>>(`${ref}/children?$top=1000`);
  const moving = new Set(items.map((i) => i.id));
  const folders = (kids.data?.value ?? []).filter((x) => x.folder && !moving.has(x.id)).sort((a, b) => a.name.localeCompare(b.name));
  const destId = meta.data?.id;
  const sameParent = items.every((i) => i.parentReference?.id === destId);
  return (
    <Dialog title={t("moveTitle", { count: items.length, name: items[0]?.name ?? "" })} onClose={onClose} width={520} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" disabled={busy || !destId || sameParent} onClick={async () => { setBusy(true); try { await onMove(destId!); onClose(); } finally { setBusy(false); } }}>{t("moveHere")}</button>
    </>}>
      <nav aria-label={t("breadcrumb")} className={s.moveCrumbs}>
        {stack.map((c, i) => (
          <span key={`${c.id ?? "root"}-${i}`} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            {i > 0 && <ChevronRight size={14} className="ic-flip ic-muted" aria-hidden="true" />}
            {i < stack.length - 1 ? <button type="button" className={s.linkBtn} onClick={() => setStack(stack.slice(0, i + 1))}>{c.name}</button> : <strong style={{ fontWeight: 600 }}>{c.name}</strong>}
          </span>
        ))}
      </nav>
      <div className={s.moveList} role="listbox" aria-label={t("folders")}>
        {kids.error ? <ErrorBox error={kids.error} /> : !kids.data ? <SkeletonRows rows={4} /> : folders.length === 0 ? (
          <p className="ic-hint" style={{ padding: 12 }}>{t("noSubfolders")}</p>
        ) : folders.map((fo) => (
          <button key={fo.id} type="button" role="option" aria-selected={false} className="ic-navitem" onClick={() => setStack([...stack, { id: fo.id, name: fo.name }])}>
            <Folder /><span className="ic-ellipsis" style={{ flex: 1 }}>{fo.name}</span><ChevronRight size={14} className="ic-flip" aria-hidden="true" />
          </button>
        ))}
      </div>
    </Dialog>
  );
}

export function ShareDialog({ item, driveId, onClose }: { item: DriveItem; driveId: string | null; onClose: () => void }) {
  const t = useTranslations("files");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const target = item.remoteItem ?? item;
  const perms = useGraph<Page<Permission>>(`${itemPath(driveId, target.id)}/permissions`);
  const [people, setPeople] = useState<EmailAddress[]>([]);
  const [role, setRole] = useState<"view" | "edit">("view");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const links = (perms.data?.value ?? []).filter((p) => p.link);
  const grants = (perms.data?.value ?? []).filter((p) => !p.link);

  const copy = async (url?: string) => {
    if (!url) return;
    await navigator.clipboard.writeText(url).catch(() => undefined);
    toast("success", t("linkCopied"));
  };

  async function newLink(type: "view" | "edit") {
    setBusy(true); setErr(null);
    try {
      const p = await createLink(driveId, target.id, type);
      await perms.mutate();
      await copy(p.link?.webUrl);
    } catch (e) { setErr(e); } finally { setBusy(false); }
  }

  async function sendInvites() {
    if (!people.length) return;
    setBusy(true); setErr(null);
    try {
      const users = await graphAll<User>("/users?$top=999&$select=id,mail,userPrincipalName");
      const ids = people.map((p) => users.find((u) => [u.mail, u.userPrincipalName].some((m) => m?.toLowerCase() === p.address.toLowerCase()))?.id);
      const missing = people.filter((_, i) => !ids[i]);
      if (missing.length) throw new Error(t("inviteUnknown", { names: f.list(missing.map((m) => m.address)) }));
      const r = role === "edit" ? (target.folder ? ROLE_EDITOR_FOLDER : ROLE_EDITOR_FILE) : ROLE_VIEWER;
      await invite(driveId, target.id, ids as string[], r);
      setPeople([]);
      await perms.mutate();
      toast("success", t("invited"));
    } catch (e) { setErr(e); } finally { setBusy(false); }
  }

  async function remove(p: Permission) {
    setErr(null);
    try { await deletePermission(driveId, target.id, p.id); await perms.mutate(); } catch (e) { setErr(e); }
  }

  return (
    <Dialog title={t("shareTitle", { name: item.name })} onClose={onClose} width={560} footer={<button type="button" className="ic-btn ic-btn-primary" onClick={onClose}>{tc("close")}</button>}>
      <section className={s.shareSection}>
        <h3 className={s.detailsH}>{t("invitePeople")}</h3>
        <PeoplePicker value={people} onChange={setPeople} label={t("invitePeople")} placeholder={t("invitePlaceholder")} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <label className="ic-sr" htmlFor="share-role">{t("role")}</label>
          <select id="share-role" className="ic-select" style={{ width: "auto" }} value={role} onChange={(e) => setRole(e.target.value as "view" | "edit")}>
            <option value="view">{t("roleView")}</option>
            <option value="edit">{t("roleEdit")}</option>
          </select>
          <button type="button" className="ic-btn ic-btn-primary" disabled={busy || !people.length} onClick={sendInvites}>{t("inviteSend")}</button>
        </div>
      </section>
      <section className={s.shareSection}>
        <h3 className={s.detailsH}>{t("links")}</h3>
        {!perms.data && !perms.error && <SkeletonRows rows={2} />}
        {links.length === 0 && perms.data && <p className="ic-hint">{t("noLinks")}</p>}
        {links.map((p) => (
          <div key={p.id} className={s.person}>
            <span className={s.linkIcon}><Link2 size={14} /></span>
            <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", lineHeight: 1.3 }}>
              <span>{p.link?.type === "edit" ? t("linkEdit") : t("linkView")}</span>
              <span className="ic-label ic-ellipsis">{p.link?.webUrl}</span>
            </span>
            <button type="button" className="ic-iconbtn ic-iconbtn-sm is-link" aria-label={t("cmd.copyLink")} onClick={() => copy(p.link?.webUrl)}><Copy /></button>
            <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("removeLink")} onClick={() => remove(p)}><Trash2 /></button>
          </div>
        ))}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="ic-btn ic-btn-secondary" disabled={busy} onClick={() => newLink("view")}><Link2 />{t("createViewLink")}</button>
          <button type="button" className="ic-btn ic-btn-secondary" disabled={busy} onClick={() => newLink("edit")}><Link2 />{t("createEditLink")}</button>
        </div>
      </section>
      <section className={s.shareSection}>
        <h3 className={s.detailsH}>{t("hasAccess")}</h3>
        {grants.length === 0 && perms.data && <p className="ic-hint">{t("onlyYou")}</p>}
        {grants.map((p) => {
          const name = p.grantedToV2?.user?.displayName ?? p.grantedTo?.user?.displayName ?? p.grantedToV2?.group?.displayName ?? "?";
          return (
            <div key={p.id} className={s.person}>
              <Avatar name={name} size={26} />
              <span style={{ flex: 1 }} className="ic-ellipsis">{name}</span>
              <span className="ic-label">{roleLabel(p, t)}</span>
              <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("removeAccess", { name })} onClick={() => remove(p)}><Trash2 /></button>
            </div>
          );
        })}
      </section>
      {(err != null || perms.error) && <ErrorBox error={err ?? perms.error} />}
    </Dialog>
  );
}
