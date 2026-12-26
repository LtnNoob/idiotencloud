"use client";
// Mail: Reiter, Befehlsleiste, Ordner, Liste, Lesebereich/Verfassen, Assistent (Entwurf Mail/MailDark/Mobile).
import { ArrowRightLeft, Keyboard, MessageSquareText, Pencil, RefreshCw, Repeat, Reply } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShell, useSuiteSearch } from "@/components/shell/ShellContext";
import { PathIcon } from "@/components/ui/basics";
import { Dialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import type { Message } from "@/lib/types";
import { AutoReplyDialog, useMailboxSettings } from "./AutoReplyDialog";
import { Composer, type ComposeMode } from "./Composer";
import { FolderPane } from "./FolderPane";
import { MAIL_ICONS, folderName, iconFor } from "./folders";
import { groupConversations, MessageList, type Inbox } from "./MessageList";
import { ReadingPane, type ReplyKind } from "./ReadingPane";
import { baseOf, isSharedKey, mailApiFor, refreshMail, sharedKey, useExternalAccounts, useFolders, useMessageList, useSharedMailboxes, type ListFilter } from "./useMail";
import s from "./Mail.module.css";

function useMedia(query: string) {
  const [m, setM] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return m;
}
const useIsMobile = () => useMedia("(max-width: 767px)");
/** Handy + Tablet: Ordnerleiste nicht als Spalte, sondern als Schublade hinter dem Ordnertitel (Grenze wie Mail.module.css) */
const useCompact = () => useMedia("(max-width: 1023px)");

const editable = (el: EventTarget | null) => {
  const e = el as HTMLElement | null;
  return !!e && (e.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(e.tagName));
};

export function MailApp() {
  const t = useTranslations("mail");
  const tf = useTranslations("folders");
  const toast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { user, setSearchValue } = useShell();
  const mobile = useIsMobile();
  const compact = useCompact();
  const [drawer, setDrawer] = useState(false);
  useEffect(() => { if (!compact) setDrawer(false); }, [compact]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDrawer(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  const folderParam = params.get("folder") ?? "inbox";
  // Postfach-Schlüssel (null = eigenes Postfach, Konto-ID = weiteres E-Mail-Konto, "shared:<adresse>" = freigegebenes
  // Postfach); alle Pfade laufen über dessen Basis
  const externals = useExternalAccounts();
  const accounts = useMemo(() => externals.data?.value ?? [], [externals.data]);
  const sharedQ = useSharedMailboxes();
  const shared = useMemo(() => sharedQ.data?.value ?? [], [sharedQ.data]);
  const accountParam = params.get("account");
  // bekannt, solange die jeweilige Liste noch nicht geladen ist oder den Schlüssel enthält
  const known = useCallback((key: string) => (isSharedKey(key)
    ? !sharedQ.data || shared.some((m) => sharedKey(m.emailAddress) === key)
    : !externals.data || accounts.some((a) => a.id === key)), [sharedQ.data, shared, externals.data, accounts]);
  const account = accountParam && known(accountParam) ? accountParam : null;
  const base = baseOf(account);
  // Konto mit Fehlerstatus: nicht von selbst abfragen (Fehlanmeldungen beim Anbieter), neu nur über "Erneut verbinden"
  const failed = !!account && !isSharedKey(account) && accounts.find((a) => a.id === account)?.status === "error";
  const api = useMemo(() => mailApiFor(base), [base]);
  const selected = params.get("message");
  const [ribbon, setRibbon] = useState<"home" | "view" | "help">("home");
  const [tab, setTab] = useState<Inbox>(params.get("view") === "other" ? "other" : "focused");
  const [filter, setFilter] = useState<ListFilter>("all");
  const [search, setSearch] = useState("");
  const [conv, setConv] = useState(false);
  const [compose, setCompose] = useState<ComposeMode | null>(params.get("compose") === "new" ? { kind: "new", account } : null);
  const [autoReply, setAutoReply] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const moveBtn = useRef<HTMLButtonElement>(null);
  const [infOpen, setInfOpen] = useState(false);
  const infBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => { try { setConv(localStorage.getItem("ic.mail.conv") === "1"); } catch { /* ohne Speicher */ } }, []);
  useSuiteSearch((q) => setSearch(q));

  const folders = useFolders(base, !failed, failed);
  const current = folders.data?.flat.find((f) => f.id === folderParam || f.wellKnownName === folderParam);
  const folderId = current?.id ?? folderParam;
  const sentLike = current?.wellKnownName === "sentitems" || current?.wellKnownName === "drafts";
  const label = current ? folderName(current, (k) => tf(k), (k) => tf.has(k)) : tf.has(folderParam) ? tf(folderParam) : "";

  // Relevant/Sonstige wie Outlook nur im Posteingang und nicht bei der Suche; die Graph ordnet ein
  const isInbox = current ? current.wellKnownName === "inbox" : folderParam === "inbox";
  const focusedTabs = isInbox && !search.trim();
  const list = useMessageList(base, failed ? null : folderId, search, filter, focusedTabs ? tab : undefined, failed);
  const all = useMemo(() => (list.data ?? []).flatMap((p) => p.value ?? []), [list.data]);
  const items = useMemo(() => groupConversations(all, conv), [all, conv]);
  const curMsg = all.find((m) => m.id === selected);
  // useSWRInfinite reagiert nicht auf globales mutate: Liste direkt ändern bzw. neu laden
  const patchList = useCallback((fn: (m: Message) => Message | null) => list.mutate((pages) => pages?.map((p) => ({ ...p, value: (p.value ?? []).map(fn).filter(Boolean) as Message[] })), { revalidate: false }), [list]);
  const reload = useCallback(() => { void refreshMail(); void list.mutate(); }, [list]);
  const siblings = conv && curMsg?.conversationId ? all.filter((m) => m.conversationId === curMsg.conversationId) : [];
  const hasMore = !!list.data?.[list.data.length - 1]?.["@odata.nextLink"];
  const settings = useMailboxSettings();
  // Abwesenheit gehört zum eigenen Postfach (Sieve); bei weiteren Konten kein Hinweis
  const autoOn = !account && settings.data?.automaticRepliesSetting?.status && settings.data.automaticRepliesSetting.status !== "disabled";

  const setUrl = useCallback((next: Record<string, string | null>) => {
    const p = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(next)) { if (v === null) p.delete(k); else p.set(k, v); }
    p.delete("compose");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  }, [params, pathname, router]);

  const select = useCallback((id: string | null) => {
    setUrl({ message: id });
    if (!id) return;
    const m = all.find((x) => x.id === id);
    if (m && !m.isRead) {
      void patchList((x) => (x.id === id ? { ...x, isRead: true } : x));
      api.mark(id, { isRead: true }).then(() => folders.mutate()).catch(() => undefined);
    }
  }, [all, setUrl, folders, patchList, api]);

  // Verfassen hält das Konto fest, in dem es geöffnet wurde (Ordnerwechsel ändert es nicht)
  const openCompose = useCallback((m: ComposeMode) => setCompose({ ...m, account }), [account]);

  // unbekanntes oder entferntes Postfach in der Adresse (Konto gelöscht, Freigabe entzogen): sichtbar zurück zum
  // eigenen Posteingang statt fremde Schlüssel zu nutzen
  useEffect(() => {
    if (!accountParam || known(accountParam)) return;
    toast("info", t(isSharedKey(accountParam) ? "shared.gone" : "accounts.gone"));
    router.replace(`?folder=inbox`, { scroll: false });
  }, [accountParam, known, pathname, router, toast, t]);

  const openFolder = (acc: string | null, id: string) => {
    setSearch("");
    setSearchValue("");
    setCompose(null);
    setDrawer(false);
    router.replace(`${pathname}?folder=${encodeURIComponent(id)}${acc ? `&account=${encodeURIComponent(acc)}` : ""}`, { scroll: false });
  };

  const nextAfter = (id: string) => {
    const ids = items.map((i) => i.m.id);
    const i = ids.indexOf(id);
    return ids[i + 1] ?? ids[i - 1] ?? null;
  };

  async function act(m: Message | undefined, kind: "delete" | "archive" | "junk", dest?: string) {
    if (!m) return;
    const next = nextAfter(m.id);
    void patchList((x) => (x.id === m.id ? null : x));
    if (selected === m.id) setUrl({ message: mobile ? null : next });
    try {
      if (kind === "delete") await api.remove(m.id);
      else await api.move(m.id, dest ?? (kind === "archive" ? "archive" : "junkemail"));
      toast("success", t(`done.${kind}`));
    } catch (e) {
      toast("error", (e as Error).message);
    }
    reload();
  }

  async function moveTo(id: string, dest: string, destAccount: string | null = account) {
    const m = all.find((x) => x.id === id);
    // Verschieben nur innerhalb eines Postfachs (die Graph kennt kein Verschieben zwischen Servern)
    if (destAccount !== account) { toast("error", t("accounts.crossMove")); return; }
    if (dest === folderId || dest === current?.wellKnownName) return;
    const target = folders.data?.flat.find((f) => f.id === dest);
    void patchList((x) => (x.id === id ? null : x));
    if (selected === id) setUrl({ message: null });
    try {
      await api.move(id, dest);
      toast("success", t("done.moved", { folder: target ? folderName(target, (k) => tf(k), (k) => tf.has(k)) : dest }));
    } catch (e) {
      toast("error", (e as Error).message);
    }
    void m;
    reload();
  }

  async function toggleRead(m: Message | undefined) {
    if (!m) return;
    void patchList((x) => (x.id === m.id ? { ...x, isRead: !m.isRead } : x));
    try { await api.mark(m.id, { isRead: !m.isRead }); } catch (e) { toast("error", (e as Error).message); }
    reload();
  }

  async function toggleFlag(m: Message | undefined) {
    if (!m) return;
    const flagStatus = m.flag?.flagStatus === "flagged" ? "notFlagged" : "flagged";
    void patchList((x) => (x.id === m.id ? { ...x, flag: { flagStatus } } : x));
    try { await api.mark(m.id, { flag: { flagStatus } }); } catch (e) { toast("error", (e as Error).message); }
    reload();
  }

  /** Nach Relevant/Sonstige verschieben; always: Absender-Regel für künftige Nachrichten (wie Outlook „Immer …“). */
  async function classifyMsg(m: Message | undefined, v: Inbox, always: boolean) {
    if (!m) return;
    const next = nextAfter(m.id);
    void patchList((x) => (x.id === m.id ? null : x));
    if (selected === m.id) setUrl({ message: mobile ? null : next });
    const sender = m.from?.emailAddress;
    try {
      if (always && sender?.address) await api.alwaysClassify(sender, v);
      await api.classify(m.id, v);
      const who = sender?.name || sender?.address || "";
      toast("success", always ? t(v === "other" ? "done.alwaysOther" : "done.alwaysFocused", { sender: who }) : t(v === "other" ? "done.movedOther" : "done.movedFocused"));
    } catch (e) {
      toast("error", (e as Error).message);
    }
    reload();
  }

  const reply = (m: Message | undefined, kind: ReplyKind) => { if (m) openCompose({ kind, source: m }); };

  // Tastenkürzel wie Outlook im Web
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (editable(e.target) || e.ctrlKey || e.metaKey || e.altKey || compose || autoReply) return;
      const k = e.key;
      if (k === "n") { e.preventDefault(); openCompose({ kind: "new" }); }
      else if (k === "r") { e.preventDefault(); reply(curMsg, "reply"); }
      else if (k === "R") { e.preventDefault(); reply(curMsg, "replyAll"); }
      else if (k === "F") { e.preventDefault(); reply(curMsg, "forward"); }
      else if (k === "Delete") { e.preventDefault(); void act(curMsg, "delete"); }
      else if (k === "e") { e.preventDefault(); void act(curMsg, "archive"); }
      else if (k === "u") { e.preventDefault(); void toggleRead(curMsg); }
      else if (k === "Insert") { e.preventDefault(); void toggleFlag(curMsg); }
      else if (k === "/") { e.preventDefault(); document.getElementById("suite-search")?.focus(); }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });

  const commands: { k: string; icon: string; run: () => void; needs?: boolean }[] = [
    { k: "delete", icon: MAIL_ICONS.deleteditems, run: () => act(curMsg, "delete"), needs: true },
    { k: "archive", icon: MAIL_ICONS.archive, run: () => act(curMsg, "archive"), needs: true },
    { k: "report", icon: MAIL_ICONS.junkemail, run: () => act(curMsg, "junk"), needs: true },
  ];
  const after: { k: string; icon: string; run: () => void; flip?: boolean }[] = [
    { k: "reply", icon: MAIL_ICONS.reply, run: () => reply(curMsg, "reply"), flip: true },
    { k: "replyAll", icon: MAIL_ICONS.replyAll, run: () => reply(curMsg, "replyAll"), flip: true },
    { k: "forward", icon: MAIL_ICONS.forward, run: () => reply(curMsg, "forward"), flip: true },
    { k: "readUnread", icon: MAIL_ICONS.mail, run: () => toggleRead(curMsg) },
    { k: curMsg?.flag?.flagStatus === "flagged" ? "unflag" : "flag", icon: MAIL_ICONS.flag, run: () => toggleFlag(curMsg) },
  ];

  // Desktop: wie im Entwurf die oberste Nachricht zeigen, wenn keine gewählt ist (ohne sie als gelesen zu markieren)
  useEffect(() => {
    if (mobile || selected || compose || !items.length || list.isLoading) return;
    setUrl({ message: items[0].m.id });
  }, [mobile, selected, compose, items, list.isLoading, setUrl]);

  const showReading = !mobile || !!selected || !!compose;
  const closeCompose = (r?: "sent" | "saved" | "discarded") => { setCompose(null); if (params.get("compose")) setUrl({}); if (r) setTimeout(reload, r === "sent" ? 1500 : 0); };

  return (
    <div className={s.app}>
      <div className={s.main}>
        <div className={s.ribbon}>
          <div role="tablist" aria-label={t("ribbon.label")} className={`ic-tabs ic-tabs-sm ${s.ribbonTabs}`}>
            {(["home", "view", "help"] as const).map((k) => (
              <button key={k} type="button" role="tab" aria-selected={ribbon === k} className="ic-tab" onClick={() => setRibbon(k)}>{t(`ribbon.${k}`)}</button>
            ))}
          </div>
          <div role="toolbar" aria-label={t("ribbon.commands")} className={s.toolbar}>
            <button type="button" className={`ic-btn ic-btn-primary ${s.newMail}`} onClick={() => openCompose({ kind: "new" })}><PathIcon d={MAIL_ICONS.newMail} />{t("cmd.newMail")}</button>
            <span className="ic-vsep" />
            {ribbon === "home" && (
              <>
                {commands.map((c) => <button key={c.k} type="button" className="ic-cmd" disabled={!curMsg} onClick={c.run}><PathIcon d={c.icon} />{t(`cmd.${c.k}`)}</button>)}
                <button ref={moveBtn} type="button" className="ic-cmd" disabled={!curMsg} aria-haspopup="menu" aria-expanded={moveOpen} onClick={() => setMoveOpen((v) => !v)}><PathIcon d={MAIL_ICONS.folder} />{t("cmd.moveTo")}</button>
                {focusedTabs && (
                  <button ref={infBtn} type="button" className="ic-cmd" disabled={!curMsg} aria-haspopup="menu" aria-expanded={infOpen} onClick={() => setInfOpen((v) => !v)}><ArrowRightLeft />{t("cmd.inference")}</button>
                )}
                {after.map((c) => <button key={c.k} type="button" className="ic-cmd" disabled={!curMsg || curMsg.isDraft && ["reply", "replyAll", "forward"].includes(c.k)} onClick={c.run}><PathIcon d={c.icon} className={c.flip ? "ic-flip" : undefined} />{t(`cmd.${c.k}`)}</button>)}
              </>
            )}
            {ribbon === "view" && (
              <>
                <button type="button" className="ic-cmd" aria-pressed={conv} onClick={() => { const v = !conv; setConv(v); try { localStorage.setItem("ic.mail.conv", v ? "1" : "0"); } catch { /* egal */ } }}>
                  <MessageSquareText />{conv ? t("view.conversationsOn") : t("view.conversationsOff")}
                </button>
                <button type="button" className="ic-cmd" onClick={() => setAutoReply(true)}><Reply />{t("view.autoReplies")}</button>
                <button type="button" className="ic-cmd" onClick={reload}><RefreshCw />{t("view.refresh")}</button>
              </>
            )}
            {ribbon === "help" && (
              <button type="button" className="ic-cmd" onClick={() => setShortcuts(true)}><Keyboard />{t("help.shortcuts")}</button>
            )}
          </div>
        </div>
        <Menu anchor={moveBtn} open={moveOpen} onClose={() => setMoveOpen(false)} width={260} label={t("cmd.moveTo")}>
          {(folders.data?.flat ?? []).filter((f) => f.id !== folderId).map((f) => (
            <MenuItem key={f.id} icon={<PathIcon d={iconFor(f)} size={14} />} onSelect={() => curMsg && moveTo(curMsg.id, f.id)}>
              <span style={{ paddingInlineStart: f.depth * 12 }}>{folderName(f, (k) => tf(k), (k) => tf.has(k))}</span>
            </MenuItem>
          ))}
        </Menu>
        <Menu anchor={infBtn} open={infOpen} onClose={() => setInfOpen(false)} width={280} label={t("cmd.inference")}>
          {(tab === "focused" ? (["other"] as const) : (["focused"] as const)).flatMap((v) => [
            <MenuItem key={`${v}-1`} icon={<ArrowRightLeft size={14} />} onSelect={() => classifyMsg(curMsg, v, false)}>{t(v === "other" ? "inference.moveOther" : "inference.moveFocused")}</MenuItem>,
            <MenuItem key={`${v}-n`} icon={<Repeat size={14} />} disabled={!curMsg?.from?.emailAddress?.address} onSelect={() => classifyMsg(curMsg, v, true)}>
              <span>{t(v === "other" ? "inference.alwaysOther" : "inference.alwaysFocused")}</span>
            </MenuItem>,
          ])}
        </Menu>

        <div className={`${s.columns} ${drawer ? s.drawerOpen : ""}`}>
          {compact && drawer && <button type="button" className={s.drawerBackdrop} aria-label={t("folder.close")} onClick={() => setDrawer(false)} />}
          <FolderPane current={{ account, folderId }} onSelect={openFolder} onDropMessage={(id, acc, dest) => moveTo(id, dest, acc)} mailbox={user.email || user.username} accounts={accounts} shared={shared} />
          <div className={s.listCol}>
            {autoOn && (
              <div className={s.autoBanner} role="status">
                <Reply aria-hidden="true" />
                <span>{t("auto.activeBanner")}</span>
                <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" onClick={() => setAutoReply(true)}>{t("auto.manage")}</button>
              </div>
            )}
            <MessageList
              items={items}
              loading={list.isLoading}
              error={list.error}
              onRetry={() => list.mutate()}
              selected={selected}
              onSelect={select}
              onOpen={select}
              tab={tab}
              onTab={(v) => { setTab(v); setUrl({ message: null }); }}
              showTabs={focusedTabs}
              filter={filter}
              onFilter={setFilter}
              searching={search}
              folderLabel={label}
              onFolders={compact ? () => setDrawer(true) : undefined}
              sentLike={sentLike}
              onToggleRead={toggleRead}
              onToggleFlag={toggleFlag}
              onDelete={(m) => act(m, "delete")}
              onLoadMore={() => list.setSize(list.size + 1)}
              hasMore={hasMore}
              loadingMore={list.isValidating && list.size > 1 && !list.data?.[list.size - 1]}
            />
          </div>
          {showReading && (
            <div className={`${s.readingCol} ${mobile ? s.overlay : ""}`}>
              {compose ? (
                <Composer key={JSON.stringify({ k: compose.kind, id: "source" in compose ? compose.source.id : "", a: compose.account ?? "" })} mode={compose} onClose={closeCompose} account={compose.account ?? null} accounts={accounts} shared={shared} ownAddress={user.email || user.username} />
              ) : (
                <ReadingPane
                  id={selected}
                  base={base}
                  siblings={siblings}
                  onReply={reply}
                  onOpen={(id) => setUrl({ message: id })}
                  onBack={mobile ? () => setUrl({ message: null }) : undefined}
                  onEditDraft={(m) => openCompose({ kind: "draft", source: m })}
                />
              )}
            </div>
          )}
        </div>
        {mobile && !compose && !selected && (
          <button type="button" className={s.fab} onClick={() => openCompose({ kind: "new" })}><Pencil aria-hidden="true" />{t("cmd.new")}</button>
        )}
      </div>
      {autoReply && <AutoReplyDialog onClose={() => setAutoReply(false)} />}
      {shortcuts && (
        <Dialog title={t("help.shortcuts")} onClose={() => setShortcuts(false)} width={480}>
          <dl className={s.keys}>
            {(["new", "reply", "replyAll", "forward", "delete", "archive", "read", "flag", "next", "search", "send"] as const).map((k) => (
              <div key={k}><dt><kbd>{t(`help.key.${k}`)}</kbd></dt><dd>{t(`help.desc.${k}`)}</dd></div>
            ))}
          </dl>
        </Dialog>
      )}
    </div>
  );
}
