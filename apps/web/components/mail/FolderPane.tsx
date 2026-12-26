"use client";
// Ordnerspalte: Favoriten, eigenes Postfach mit Ordnerbaum, darunter der Abschnitt „Freigegebene Postfächer“ (je Postfach
// eine auf-/zuklappbare Gruppe, wie in Outlook) und je weiterem E-Mail-Konto eine Gruppe mit dessen Ordnerbaum;
// Ordner anlegen/umbenennen/löschen, Ziel für Drag & Drop.
import { AlertTriangle, ChevronDown, ChevronRight, FolderPlus, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { ErrorState, PathIcon, Skeleton } from "@/components/ui/basics";
import { ConfirmDialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import type { ExternalMailAccount, SharedMailbox } from "@/lib/types";
import { countOf, FAVORITES, folderName, iconFor, type FolderNode } from "./folders";
import { baseOf, mailApiFor, refreshMail, retestAccount, sharedKey, useFolders } from "./useMail";
import s from "./Mail.module.css";

export const DRAG_TYPE = "application/x-idiotencloud-message";
const COLLAPSED_KEY = "ic.mail.collapsedAccounts";

/** Gewählter Ordner: Postfach-Schlüssel (null = eigenes Postfach, Konto-ID, "shared:<adresse>") + Ordner-ID oder Standardname */
export interface FolderRef { account: string | null; folderId: string }

export function FolderPane({ current, onSelect, onDropMessage, mailbox, accounts, shared = [] }: {
  current: FolderRef;
  onSelect: (account: string | null, id: string) => void;
  onDropMessage: (messageId: string, account: string | null, folderId: string) => void;
  mailbox: string;
  accounts: ExternalMailAccount[];
  shared?: SharedMailbox[];
}) {
  const t = useTranslations("mail");
  const tf = useTranslations("folders");
  const own = useFolders();
  const [closed, setClosed] = useState<Set<string>>(new Set());
  useEffect(() => { try { setClosed(new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]"))); } catch { /* ohne Speicher */ } }, []);
  const toggleAccount = (id: string) => setClosed((x) => {
    const n = new Set(x);
    if (n.has(id)) n.delete(id); else n.add(id);
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...n])); } catch { /* egal */ }
    return n;
  });
  const name = (f: FolderNode) => folderName(f, (k) => tf(k), (k) => tf.has(k));
  const favs = FAVORITES.map((w) => own.data?.flat.find((f) => f.wellKnownName === w)).filter(Boolean) as FolderNode[];
  const isActive = (account: string | null, f: FolderNode) => current.account === account && (current.folderId === f.id || current.folderId === f.wellKnownName);

  return (
    <nav className={`ic-pane ${s.folders}`} aria-label={t("folder.paneLabel")}>
      {own.error ? <ErrorState compact error={own.error} onRetry={() => own.mutate()} /> : !own.data ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 10 }}>{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} h={16} w={`${60 + ((i * 13) % 30)}%`} />)}</div>
      ) : (
        <>
          <span className="ic-section-label">{t("folder.favorites")}</span>
          {favs.map((f) => (
            <FolderItem key={`fav-${f.id}`} f={f} fav label={name(f)} active={isActive(null, f)} nested={false} open onToggle={() => undefined}
              onSelect={() => onSelect(null, f.id)} onDrop={(id) => onDropMessage(id, null, f.id)} />
          ))}
          <span className="ic-section-label ic-ellipsis" style={{ paddingTop: 14 }} title={mailbox}>{mailbox}</span>
          <MailboxTree account={null} data={own.data} name={name} isActive={isActive} onSelect={onSelect} onDropMessage={onDropMessage} />
        </>
      )}
      {shared.length > 0 && (
        <section className={s.sharedSection} aria-label={t("shared.section")}>
          <span className="ic-section-label" style={{ paddingTop: 14 }}>{t("shared.section")}</span>
          {shared.map((m) => {
            const key = sharedKey(m.emailAddress);
            const open = !closed.has(key);
            return (
              <div key={key} className={s.accountGroup}>
                <button type="button" className={`ic-section-label ${s.accountHead}`} aria-expanded={open} onClick={() => toggleAccount(key)} title={m.emailAddress}>
                  {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight className="ic-flip" aria-hidden="true" />}
                  <span className="ic-ellipsis">{m.displayName || m.emailAddress}</span>
                </button>
                {open && <SharedTree account={key} name={name} isActive={isActive} onSelect={onSelect} onDropMessage={onDropMessage} />}
              </div>
            );
          })}
        </section>
      )}
      {accounts.map((a) => {
        const open = !closed.has(a.id);
        return (
          <div key={a.id} className={s.accountGroup}>
            <button type="button" className={`ic-section-label ${s.accountHead}`} aria-expanded={open} onClick={() => toggleAccount(a.id)} title={a.emailAddress}>
              {open ? <ChevronDown aria-hidden="true" /> : <ChevronRight className="ic-flip" aria-hidden="true" />}
              <span className="ic-ellipsis">{a.displayName || a.emailAddress}</span>
              {a.status === "error" && <AlertTriangle className={s.accountWarn} aria-label={t("accounts.error")} />}
            </button>
            {open && <ExternalTree account={a} name={name} isActive={isActive} onSelect={onSelect} onDropMessage={onDropMessage} />}
          </div>
        );
      })}
    </nav>
  );
}

function ExternalTree({ account, ...rest }: { account: ExternalMailAccount } & Omit<TreeProps, "account" | "data">) {
  const t = useTranslations("mail");
  const toast = useToast();
  const failed = account.status === "error";
  // mit Fehlerstatus nichts von selbst laden (jede Abfrage wäre eine Fehlanmeldung beim Anbieter); neu nur per Knopf
  const q = useFolders(baseOf(account.id), !failed, failed);
  const [busy, setBusy] = useState(false);
  async function retry() {
    setBusy(true);
    try {
      const a = await retestAccount(account.id);
      if (a.status === "ok") await q.mutate();
      else toast("error", a.lastError?.message ?? t("accounts.error"));
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (failed || q.error) return (
    <div className={s.accountError} role="status">
      {account.lastError?.message ?? q.error?.message ?? t("accounts.error")}
      <button type="button" className="ic-pane-link" disabled={busy} onClick={retry}>{busy ? t("accounts.retrying") : t("accounts.retry")}</button>
    </div>
  );
  if (!q.data) return <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "6px 10px" }}>{[0, 1, 2].map((i) => <Skeleton key={i} h={14} w={`${55 + i * 12}%`} />)}</div>;
  return <MailboxTree account={account.id} data={q.data} {...rest} />;
}

/** Freigegebenes Postfach (Mailcow, eigene Anmeldung): lädt wie das eigene; ohne Freigabe meldet die Graph 403. */
function SharedTree({ account, ...rest }: { account: string } & Omit<TreeProps, "account" | "data">) {
  const q = useFolders(baseOf(account));
  if (q.error) return <ErrorState compact error={q.error} onRetry={() => q.mutate()} />;
  if (!q.data) return <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: "6px 10px" }}>{[0, 1, 2].map((i) => <Skeleton key={i} h={14} w={`${55 + i * 12}%`} />)}</div>;
  return <MailboxTree account={account} data={q.data} {...rest} />;
}

interface TreeProps {
  account: string | null;
  data: { tree: FolderNode[]; flat: FolderNode[] };
  name: (f: FolderNode) => string;
  isActive: (account: string | null, f: FolderNode) => boolean;
  onSelect: (account: string | null, id: string) => void;
  onDropMessage: (messageId: string, account: string | null, folderId: string) => void;
}

/** Ordnerbaum eines Postfachs mit Anlegen/Umbenennen/Löschen (Aktionen gegen die Basis dieses Postfachs). */
function MailboxTree({ account, data, name, isActive, onSelect, onDropMessage }: TreeProps) {
  const t = useTranslations("mail");
  const toast = useToast();
  const api = mailApiFor(baseOf(account));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState<{ parent: string | null } | null>(null);
  const [renaming, setRenaming] = useState<FolderNode | null>(null);
  const [deleting, setDeleting] = useState<FolderNode | null>(null);
  const [menu, setMenu] = useState<FolderNode | null>(null);
  const menuAnchor = useRef<HTMLElement | null>(null);
  // Spalte für Auf-/Zuklappen nur, wenn es überhaupt Unterordner gibt
  const nested = data.flat.some((f) => f.children.length > 0);
  const inputId = `mail-folder-name-${account ?? "own"}`;

  const render = (nodes: FolderNode[]): React.ReactNode[] => nodes.flatMap((n) => [
    <FolderItem key={`f-${n.id}`} f={n} label={name(n)} active={isActive(account, n)} nested={nested} open={!collapsed.has(n.id)}
      onToggle={() => setCollapsed((x) => { const c = new Set(x); if (c.has(n.id)) c.delete(n.id); else c.add(n.id); return c; })}
      onSelect={() => onSelect(account, n.id)} onDrop={(id) => onDropMessage(id, account, n.id)}
      onMenu={(el) => { menuAnchor.current = el; setMenu(n); }} />,
    ...(collapsed.has(n.id) ? [] : render(n.children)),
  ]);

  async function submitName(value: string) {
    const v = value.trim();
    try {
      if (creating && v) { const nf = await api.createFolder(creating.parent, v); toast("success", t("folder.created", { name: v })); onSelect(account, nf.id); }
      if (renaming && v && v !== renaming.displayName) await api.renameFolder(renaming.id, v);
      void refreshMail();
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setCreating(null);
      setRenaming(null);
    }
  }

  return (
    <>
      {render(data.tree)}
      {creating || renaming ? (
        <NameInput id={inputId} initial={renaming?.displayName ?? ""} label={renaming ? t("folder.rename") : t("folder.newName")} onDone={submitName} onCancel={() => { setCreating(null); setRenaming(null); }} />
      ) : (
        <button type="button" className="ic-pane-link" onClick={() => setCreating({ parent: null })}>{t("folder.create")}</button>
      )}
      <Menu anchor={menuAnchor} open={!!menu} onClose={() => setMenu(null)} label={menu ? name(menu) : undefined}>
        <MenuItem icon={<FolderPlus />} onSelect={() => menu && setCreating({ parent: menu.id })}>{t("folder.newSub")}</MenuItem>
        <MenuItem icon={<Pencil />} onSelect={() => menu && setRenaming(menu)}>{t("folder.rename")}</MenuItem>
        <MenuItem icon={<Trash2 />} danger onSelect={() => menu && setDeleting(menu)}>{t("folder.delete")}</MenuItem>
      </Menu>
      {deleting && (
        <ConfirmDialog
          title={t("folder.deleteTitle")}
          text={t("folder.deleteText", { name: deleting.displayName })}
          confirmLabel={t("folder.delete")}
          danger
          onClose={() => setDeleting(null)}
          onConfirm={async () => { try { await api.deleteFolder(deleting.id); if (isActive(account, deleting)) onSelect(account, "inbox"); void refreshMail(); } catch (e) { toast("error", (e as Error).message); } }}
        />
      )}
    </>
  );
}

function FolderItem({ f, fav = false, label, active, nested, open, onToggle, onSelect, onDrop, onMenu }: {
  f: FolderNode; fav?: boolean; label: string; active: boolean; nested: boolean; open: boolean;
  onToggle: () => void; onSelect: () => void; onDrop: (messageId: string) => void; onMenu?: (anchor: HTMLElement) => void;
}) {
  const t = useTranslations("mail");
  const [over, setOver] = useState(false);
  const c = countOf(f);
  const hasKids = !fav && f.children.length > 0;
  return (
    <div className={s.folderRow} style={fav ? undefined : { paddingInlineStart: f.depth * 14 }}>
      {!fav && (
        hasKids && nested ? (
          <button type="button" className={s.twisty} aria-label={open ? t("folder.collapse") : t("folder.expand")} aria-expanded={open} onClick={onToggle}>
            {open ? <ChevronDown /> : <ChevronRight className="ic-flip" />}
          </button>
        ) : nested ? <span className={s.twistySpace} /> : null
      )}
      <button
        type="button"
        className={`ic-navitem ${active ? "is-active" : ""} ${over ? "is-drop" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={onSelect}
        onContextMenu={(e) => { if (onMenu) { e.preventDefault(); onMenu(e.currentTarget); } }}
        onDragOver={(e) => { if (e.dataTransfer.types.includes(DRAG_TYPE)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setOver(true); } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { const id = e.dataTransfer.getData(DRAG_TYPE); setOver(false); if (id) { e.preventDefault(); onDrop(id); } }}
      >
        <PathIcon d={iconFor(f)} />
        <span className="ic-ellipsis" style={{ flex: 1 }}>{label}</span>
        {c.n > 0 && <span className={`ic-count ${c.unread && fav ? "is-unread" : ""}`}>{c.n}</span>}
      </button>
      {onMenu && !f.wellKnownName && (
        <button type="button" className={`ic-iconbtn ic-iconbtn-sm ${s.folderMore}`} aria-label={t("folder.actions", { name: label })} onClick={(e) => onMenu(e.currentTarget)}><MoreHorizontal /></button>
      )}
    </div>
  );
}

function NameInput({ id, initial, label, onDone, onCancel }: { id: string; initial: string; label: string; onDone: (v: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form onSubmit={(e) => { e.preventDefault(); onDone(v); }} style={{ padding: "6px 4px" }}>
      <label className="ic-sr" htmlFor={id}>{label}</label>
      <input id={id} className="ic-input" autoFocus value={v} placeholder={label} onChange={(e) => setV(e.target.value)} onBlur={() => (v.trim() ? onDone(v) : onCancel())} onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }} />
    </form>
  );
}
