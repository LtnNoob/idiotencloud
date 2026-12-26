"use client";
// Verfassen, Antworten, Allen antworten, Weiterleiten, Entwurf bearbeiten. Arbeitet mit einem Entwurf in der Graph
// (Anhänge brauchen ihn); eine neue Mail ohne Anhang geht direkt über …/sendMail. Mit freigegebenen Postfächern oder
// weiteren E-Mail-Konten gibt es die Auswahl "Von": eine neue Mail aus dem gewählten Postfach, Antworten und Entwürfe
// aus dem Postfach, in dem sie liegen. Aus einem freigegebenen Postfach geht alles über /users/{postfach}/… – Absender
// und Gesendet-Kopie sind dann das freigegebene Postfach (Senden als).
import { ChevronDown, Paperclip, Send, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErrorBox, FileTile } from "@/components/ui/basics";
import { useToast } from "@/components/ui/overlay";
import { PeoplePicker } from "@/components/ui/PeoplePicker";
import { useFormatters } from "@/lib/format";

import type { Attachment, EmailAddress, ExternalMailAccount, Message, Recipient, SharedMailbox } from "@/lib/types";
import { HtmlBody } from "./HtmlBody";
import { RichEditor, type RichEditorHandle } from "./RichEditor";
import { hasRemoteImages, splitQuote } from "./sanitize";
import { attachFile, baseOf, isSharedKey, mailApiFor, refreshMail, sharedAddress, sharedKey } from "./useMail";
import s from "./Mail.module.css";

/** account: Postfach-Schlüssel, in dem verfasst wird bzw. die Quelle liegt (null = eigenes Postfach), beim Öffnen festgehalten */
export type ComposeMode = ({ kind: "new"; to?: EmailAddress[]; subject?: string } | { kind: "reply" | "replyAll" | "forward"; source: Message } | { kind: "draft"; source: Message }) & { account?: string | null };

const toAddr = (r?: Recipient[]) => (r ?? []).map((x) => ({ name: x.emailAddress.name ?? x.emailAddress.address, address: x.emailAddress.address }));
const toRecip = (a: EmailAddress[]): Recipient[] => a.map((x) => ({ emailAddress: { name: x.name, address: x.address } }));

export function Composer({ mode, onClose, signature, account = null, accounts = [], shared = [], ownAddress = "" }: {
  mode: ComposeMode;
  onClose: (result?: "sent" | "saved" | "discarded") => void;
  signature?: string;
  /** Postfach, in dem die Quelle liegt bzw. das gerade angezeigt wird (null = eigenes Postfach) */
  account?: string | null;
  accounts?: ExternalMailAccount[];
  shared?: SharedMailbox[];
  ownAddress?: string;
}) {
  const t = useTranslations("mail.compose");
  const f = useFormatters();
  const toast = useToast();
  const editor = useRef<RichEditorHandle>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(mode.kind === "new");
  const [to, setTo] = useState<EmailAddress[]>(mode.kind === "new" ? mode.to ?? [] : []);
  const [cc, setCc] = useState<EmailAddress[]>([]);
  const [bcc, setBcc] = useState<EmailAddress[]>([]);
  const [showCc, setShowCc] = useState(false);
  const [subject, setSubject] = useState(mode.kind === "new" ? mode.subject ?? "" : "");
  const [initial, setInitial] = useState(signature ? `<p><br></p>${signature}` : "");
  const [quote, setQuote] = useState("");
  const [showQuote, setShowQuote] = useState(false);
  const [draftId, setDraftId] = useState<string | null>(null);
  const [atts, setAtts] = useState<Attachment[]>([]);
  const [uploads, setUploads] = useState<{ name: string; sent: number; total: number }[]>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"send" | "save" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [drag, setDrag] = useState(false);
  // Bilder aus dem Netz im Entwurf erst auf Klick laden (wie im Lesebereich; kein Zählpixel beim Öffnen)
  const [remote, setRemote] = useState(false);
  // Absender-Konto: Antworten/Weiterleiten/Entwurf fest aus dem Konto der Quelle, neue Mail wählbar
  const [from, setFrom] = useState<string | null>(account);
  const fromRef = useRef<string | null>(account);
  /** Entwurf mit dem Konto, in dem er liegt – alle Entwurf-Aufrufe gehen an genau dieses Konto */
  const draftRef = useRef<{ base: string; id: string } | null>(null);
  /** laufendes Speichern (Auto-Speichern, Anhänge): ein Wechsel von "Von" wartet darauf */
  const savingRef = useRef<Promise<string> | null>(null);
  const [saving, setSaving] = useState(false);
  const setDraft = (d: { base: string; id: string } | null) => { draftRef.current = d; setDraftId(d?.id ?? null); };
  /** API des Kontos, in dem der Entwurf liegt (ohne Entwurf: das gewählte Absender-Konto) */
  const draftApi = () => mailApiFor(draftRef.current?.base ?? baseOf(fromRef.current));

  // Vorbereitung: Antwort-/Weiterleitungsentwurf anlegen oder vorhandenen Entwurf laden
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const base = baseOf(fromRef.current);
        const api = mailApiFor(base);
        let d: Message | undefined;
        if (mode.kind === "reply" || mode.kind === "replyAll" || mode.kind === "forward") d = await api.createReply(mode.source.id, mode.kind);
        else if (mode.kind === "draft") d = await api.getMessage(mode.source.id);
        if (!d || !alive) return;
        setDraft({ base, id: d.id });
        setTo(toAddr(d.toRecipients));
        setCc(toAddr(d.ccRecipients));
        setBcc(toAddr(d.bccRecipients));
        if ((d.ccRecipients?.length ?? 0) + (d.bccRecipients?.length ?? 0) > 0) setShowCc(true);
        setSubject(d.subject ?? "");
        const { own, quote: q } = splitQuote(d.body?.content ?? "");
        setInitial(mode.kind === "draft" ? own : `<p><br></p>${signature ?? ""}`);
        setQuote(q);
        if (d.hasAttachments) setAtts((await api.attachments(d.id)).value.filter((a) => !a.isInline));
        setReady(true);
        if (mode.kind !== "draft") void refreshMail();
      } catch (e) {
        if (alive) { setError(e); setReady(true); }
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Absender eines freigegebenen Postfachs mit Anzeigename (Senden als); sonst setzt die Graph den Absender selbst */
  const sharedFrom = useCallback((key: string | null): Recipient | undefined => {
    if (!isSharedKey(key)) return undefined;
    const m = shared.find((x) => sharedKey(x.emailAddress) === key);
    const address = m?.emailAddress ?? sharedAddress(key);
    return { emailAddress: { name: m && m.displayName !== m.emailAddress ? m.displayName : undefined, address } };
  }, [shared]);

  const content = useCallback((): Partial<Message> => ({
    subject,
    body: { contentType: "html", content: `<html><body><div>${editor.current?.html() ?? ""}</div>${quote}</body></html>` },
    toRecipients: toRecip(to),
    ccRecipients: toRecip(cc),
    bccRecipients: toRecip(bcc),
    ...(sharedFrom(fromRef.current) ? { from: sharedFrom(fromRef.current) } : {}),
  }), [subject, quote, to, cc, bcc, sharedFrom]);

  /** Entwurf anlegen oder aktualisieren; liefert die aktuelle ID. Nacheinander, nie zwei gleichzeitig. */
  const save = useCallback(async (): Promise<string> => {
    while (savingRef.current) await savingRef.current.catch(() => undefined);
    const run = (async () => {
      const cur = draftRef.current;
      if (!cur) {
        const base = baseOf(fromRef.current);
        const d = await mailApiFor(base).createDraft(content());
        setDraft({ base, id: d.id });
        return d.id;
      }
      const d = await mailApiFor(cur.base).patch(cur.id, content());
      setDraft({ base: cur.base, id: d.id });
      return d.id;
    })();
    savingRef.current = run;
    setSaving(true);
    try {
      return await run;
    } finally {
      if (savingRef.current === run) { savingRef.current = null; setSaving(false); }
    }
  }, [content]);

  // Zwischenspeichern alle 20 s, wenn etwas geändert wurde
  useEffect(() => {
    if (!dirty || !ready) return;
    const h = setTimeout(() => {
      void save().then(() => setDirty(false), () => undefined /* beim Senden/Schließen erneut */);
    }, 20_000);
    return () => clearTimeout(h);
  }, [dirty, ready, save, subject, to, cc, bcc]);

  async function send() {
    if (!to.length && !cc.length && !bcc.length) { setError(new Error(t("noRecipients"))); return; }
    setBusy("send");
    setError(null);
    try {
      while (savingRef.current) await savingRef.current.catch(() => undefined);
      if (!draftRef.current && !atts.length) await mailApiFor(baseOf(fromRef.current)).sendMail(content());
      else {
        const id = await save();
        await draftApi().send(id);
      }
      toast("success", t("sent"));
      void refreshMail();
      onClose("sent");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  async function close() {
    if (dirty || (draftRef.current && mode.kind === "new")) {
      try { setBusy("save"); await save(); toast("info", t("savedDraft")); void refreshMail(); } catch (e) { setError(e); setBusy(null); return; }
    }
    onClose(draftRef.current ? "saved" : undefined);
  }

  async function discard() {
    const cur = draftRef.current;
    if (cur) {
      try { await mailApiFor(cur.base).permanentDelete(cur.id); } catch (e) { setError(e); return; }
    }
    void refreshMail();
    onClose("discarded");
  }

  async function addFiles(list: FileList | File[]) {
    const files = Array.from(list);
    if (!files.length) return;
    setError(null);
    try {
      let id = await save();
      const base = draftRef.current!.base;
      for (const file of files) {
        setUploads((u) => [...u, { name: file.name, sent: 0, total: file.size }]);
        id = await attachFile(id, file, (sent, total) => setUploads((u) => u.map((x) => (x.name === file.name ? { ...x, sent, total } : x))), mailApiFor(base));
        setUploads((u) => u.filter((x) => x.name !== file.name));
        setDraft({ base, id });
      }
      setAtts((await mailApiFor(base).attachments(id)).value.filter((a) => !a.isInline));
      setDirty(false);
    } catch (e) {
      setUploads([]);
      setError(e);
    }
  }

  async function removeAtt(a: Attachment) {
    const cur = draftRef.current;
    if (!cur) return;
    try {
      const api = mailApiFor(cur.base);
      await api.removeAttachment(cur.id, a.id);
      const id = await api.currentId(cur.id);
      setDraft({ base: cur.base, id });
      setAtts((await api.attachments(id)).value.filter((x) => !x.isInline));
    } catch (e) {
      setError(e);
    }
  }

  /**
   * Absender wechseln (nur neue Mail ohne Anhänge): wartet auf ein laufendes Speichern, löscht dann den Entwurf im alten
   * Konto; scheitert das Löschen, bleibt alles beim alten Konto und der Fehler wird gezeigt (kein Duplikat).
   */
  async function changeFrom(next: string | null) {
    if (next === fromRef.current) return;
    while (savingRef.current) await savingRef.current.catch(() => undefined);
    const cur = draftRef.current;
    if (cur) {
      try {
        await mailApiFor(cur.base).permanentDelete(cur.id);
      } catch (e) {
        setError(e);
        return;
      }
      setDraft(null);
      setDirty(true);
    }
    fromRef.current = next;
    setFrom(next);
  }
  const fromLocked = mode.kind !== "new" || atts.length > 0 || uploads.length > 0 || busy !== null || saving;
  const accountLabel = (a: { displayName?: string | null; emailAddress: string }) => (a.displayName && a.displayName !== a.emailAddress ? t("fromOption", { name: a.displayName, address: a.emailAddress }) : a.emailAddress);

  const title = mode.kind === "new" ? t("titleNew") : mode.kind === "draft" ? t("titleDraft") : t(`title.${mode.kind}`);
  return (
    <section
      className={`${s.composer} ${drag ? s.dropping : ""}`}
      aria-label={title}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDrag(false); void addFiles(e.dataTransfer.files); } }}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); void send(); } if (e.key === "Escape") { e.stopPropagation(); void close(); } }}
    >
      <div className={s.composerHead}>
        <h2 className={s.composerTitle}>{title}</h2>
        <button type="button" className="ic-iconbtn" aria-label={t("close")} title={t("close")} onClick={close}><X /></button>
      </div>
      <div className={s.composerBar}>
        <button type="button" className="ic-btn ic-btn-primary" onClick={send} disabled={!ready || busy !== null}><Send className="ic-flip" />{busy === "send" ? t("sending") : t("send")}</button>
        <button type="button" className="ic-cmd" onClick={() => fileInput.current?.click()} disabled={!ready}><Paperclip />{t("attach")}</button>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
        <button type="button" className="ic-cmd" onClick={discard} disabled={!ready || busy !== null}><Trash2 />{t("discard")}</button>
        <span className="ic-label" style={{ marginInlineStart: "auto" }} aria-live="polite">{busy === "save" ? t("saving") : draftId && !dirty ? t("draftSaved") : ""}</span>
      </div>
      {error ? <div style={{ padding: "8px 16px 0" }}><ErrorBox error={error} /></div> : null}
      <div className={s.composerFields}>
        {(accounts.length > 0 || shared.length > 0) && (
          <div className={s.field}>
            <label className={s.fieldLabel} htmlFor="cmp-from">{t("from")}</label>
            <select id="cmp-from" className={`ic-select ${s.fromSelect}`} value={from ?? ""} disabled={fromLocked} title={mode.kind !== "new" ? t("fromFixed") : undefined} onChange={(e) => changeFrom(e.target.value || null)}>
              <option value="">{ownAddress}</option>
              {shared.map((m) => <option key={sharedKey(m.emailAddress)} value={sharedKey(m.emailAddress)}>{accountLabel(m)}</option>)}
              {accounts.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
            </select>
          </div>
        )}
        <div className={s.field}>
          <label className={s.fieldLabel} htmlFor="cmp-to">{t("to")}</label>
          <PeoplePicker id="cmp-to" label={t("to")} value={to} onChange={(v) => { setTo(v); setDirty(true); }} autoFocus={mode.kind === "new" || mode.kind === "forward"} />
          {!showCc && <button type="button" className={s.ccToggle} onClick={() => setShowCc(true)}>{t("ccBcc")}</button>}
        </div>
        {showCc && (
          <>
            <div className={s.field}>
              <label className={s.fieldLabel} htmlFor="cmp-cc">{t("cc")}</label>
              <PeoplePicker id="cmp-cc" label={t("cc")} value={cc} onChange={(v) => { setCc(v); setDirty(true); }} />
            </div>
            <div className={s.field}>
              <label className={s.fieldLabel} htmlFor="cmp-bcc">{t("bcc")}</label>
              <PeoplePicker id="cmp-bcc" label={t("bcc")} value={bcc} onChange={(v) => { setBcc(v); setDirty(true); }} />
            </div>
          </>
        )}
        <div className={s.field}>
          <label className={s.fieldLabel} htmlFor="cmp-subject">{t("subject")}</label>
          <input id="cmp-subject" className={`ic-input ${s.subjectInput}`} value={subject} placeholder={t("subjectPlaceholder")} onChange={(e) => { setSubject(e.target.value); setDirty(true); }} />
        </div>
      </div>
      {(atts.length > 0 || uploads.length > 0) && (
        <ul className={s.attachments} style={{ padding: "0 16px" }} aria-label={t("attachments")}>
          {atts.map((a) => (
            <li key={a.id} className={s.attachment}>
              <span className={s.attMain}>
                <FileTile name={a.name} size={28} />
                <span className={s.attText}><span className="ic-ellipsis" style={{ fontWeight: 500 }}>{a.name}</span><span className="ic-label">{f.fileSize(a.size)}</span></span>
              </span>
              <button type="button" className="ic-iconbtn" aria-label={t("removeAttachment", { name: a.name })} onClick={() => removeAtt(a)}><X /></button>
            </li>
          ))}
          {uploads.map((u) => (
            <li key={u.name} className={s.attachment} aria-busy="true">
              <span className={s.attMain}>
                <FileTile name={u.name} size={28} />
                <span className={s.attText}>
                  <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{u.name}</span>
                  <span className={s.progress} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((u.sent / Math.max(1, u.total)) * 100)} aria-label={t("uploading", { name: u.name })}>
                    <span style={{ width: `${(u.sent / Math.max(1, u.total)) * 100}%` }} />
                  </span>
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className={s.composerBody}>
        {ready ? (
          <>
            {!remote && hasRemoteImages(initial) && (
              <div className={s.remoteBar} role="status">
                <span>{t("remoteBlocked")}</span>
                <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" onClick={() => { setInitial(editor.current?.html() ?? initial); setRemote(true); }}>{t("remoteShow")}</button>
              </div>
            )}
            <RichEditor key={remote ? "remote" : "local"} ref={editor} initialHtml={initial} allowRemote={remote} onChange={() => setDirty(true)} label={t("bodyLabel")} placeholder={t("bodyPlaceholder")} />
          </>
        ) : (
          <div className={s.editor} aria-busy="true"><div className={s.editorArea} /></div>
        )}
        {quote && (
          <div className={s.quote}>
            <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" aria-expanded={showQuote} onClick={() => setShowQuote((v) => !v)}>
              <ChevronDown style={{ transform: showQuote ? "rotate(180deg)" : undefined }} />{showQuote ? t("hideQuote") : t("showQuote")}
            </button>
            {showQuote && <div className={s.quoteBody}><HtmlBody html={`<html><body>${quote}</body></html>`} isHtml allowRemote={false} cid={{}} title={t("showQuote")} dark={false} /></div>}
          </div>
        )}
      </div>
      {drag && <div className={s.dropHint} aria-hidden="true">{t("dropHere")}</div>}
    </section>
  );
}
