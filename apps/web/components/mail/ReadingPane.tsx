"use client";
// Lesebereich: Betreff, Kopf (Absender, Empfänger, Aktionen, Datum), Einladung, Anhänge, Inhalt, Antworten/Weiterleiten.
import { ArrowLeft, Download, Eye, Flag, ImageOff, Paperclip, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { Avatar, EmptyState, ErrorState, FileTile, PathIcon, Skeleton } from "@/components/ui/basics";
import { Dialog } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import type { Attachment, Message } from "@/lib/types";
import { MAIL_ICONS } from "./folders";
import { HtmlBody } from "./HtmlBody";
import { Invitation } from "./Invitation";
import { hasRemoteImages } from "./sanitize";
import { attachmentUrl, useAttachments, useMessage } from "./useMail";
import s from "./Mail.module.css";

export type ReplyKind = "reply" | "replyAll" | "forward";

const isCalendar = (a: Attachment) => /text\/calendar|application\/ics/i.test(a.contentType ?? "") || /\.ics$/i.test(a.name);
const previewable = (a: Attachment) => /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(a.contentType ?? "") || /pdf/i.test(a.contentType ?? "") || /^text\/plain/i.test(a.contentType ?? "");

function useDark() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const check = () => setDark(el.dataset.mode === "dark" || (el.dataset.mode === "system" && mq.matches));
    check();
    const mo = new MutationObserver(check);
    mo.observe(el, { attributes: true, attributeFilter: ["data-mode"] });
    mq.addEventListener("change", check);
    return () => { mo.disconnect(); mq.removeEventListener("change", check); };
  }, []);
  return dark;
}

export function ReadingPane({ id, base, siblings, onReply, onOpen, onBack, onEditDraft }: {
  id: string | null;
  /** Postfach der Nachricht ("/me" oder ein weiteres E-Mail-Konto) */
  base?: string;
  siblings: Message[];
  onReply: (m: Message, kind: ReplyKind) => void;
  onOpen: (id: string) => void;
  onBack?: () => void;
  onEditDraft: (m: Message) => void;
}) {
  const t = useTranslations("mail");
  const f = useFormatters();
  const dark = useDark();
  const q = useMessage(id, base);
  const m = q.data;
  const att = useAttachments(id, !!m?.hasAttachments || !!m?.body?.content.includes("cid:"), base);
  const [remote, setRemote] = useState(false);
  const [preview, setPreview] = useState<Attachment | null>(null);
  useEffect(() => setRemote(false), [id]);

  const cid = useMemo(() => {
    const map: Record<string, string> = {};
    for (const a of att.data?.value ?? []) if (a.contentId && id) map[a.contentId.replace(/^<|>$/g, "")] = attachmentUrl(id, a.id, base);
    return map;
  }, [att.data, id, base]);

  if (!id) return <div className={s.reading}><EmptyState icon={<PathIcon d={MAIL_ICONS.mail} size={24} />} title={t("reading.noneTitle")} text={t("reading.noneText")} /></div>;
  if (q.error) return <div className={s.reading}><ErrorState error={q.error} onRetry={() => q.mutate()} /></div>;
  if (!m) return (
    <div className={s.reading} aria-busy="true">
      <div className={s.readingHead}><Skeleton w="60%" h={26} /></div>
      <div className={s.readingCard}><Skeleton w={240} h={40} /><Skeleton h={12} /><Skeleton w="80%" h={12} /><Skeleton w="70%" h={12} /></div>
    </div>
  );

  const files = (att.data?.value ?? []).filter((a) => !a.isInline && !isCalendar(a));
  const ics = (att.data?.value ?? []).find(isCalendar);
  const html = m.body?.content ?? "";
  const isHtml = (m.body?.contentType ?? "html") === "html";
  const showRemoteBanner = isHtml && !remote && hasRemoteImages(html);
  const from = m.from?.emailAddress;
  const recips = (list?: { emailAddress: { name?: string; address: string } }[]) => (list ?? []).map((r) => r.emailAddress.name || r.emailAddress.address).join("; ");
  const others = siblings.filter((x) => x.id !== m.id);

  return (
    <article className={s.reading} aria-label={t("reading.label")}>
      <div className={s.readingHead}>
        {onBack && <button type="button" className="ic-iconbtn" aria-label={t("reading.back")} onClick={onBack}><ArrowLeft className="ic-flip" /></button>}
        <h2 className={s.subject}>{m.subject || t("noSubject")}</h2>
        {m.flag?.flagStatus === "flagged" && <Flag className={s.flagMark} aria-label={t("flagged")} />}
      </div>
      <div className={s.scroll}>
        <div className={s.readingCard}>
          <div className={s.sender}>
            <Avatar name={from?.name} email={from?.address} size={40} />
            <div className={s.senderText}>
              <span className={s.senderName}>{from?.name || from?.address}{from?.address && from.name && from.name !== from.address && <span className={s.senderAddr}> &lt;{from.address}&gt;</span>}</span>
              <span className="ic-label">
                {t("reading.to", { list: recips(m.toRecipients) })}
                {(m.ccRecipients?.length ?? 0) > 0 && `; ${t("reading.cc", { list: recips(m.ccRecipients) })}`}
              </span>
            </div>
            <div className={s.senderActions}>
              {m.isDraft ? (
                <button type="button" className="ic-btn ic-btn-primary" onClick={() => onEditDraft(m)}><PathIcon d={MAIL_ICONS.newMail} />{t("reading.editDraft")}</button>
              ) : (
                <>
                  <button type="button" className="ic-iconbtn is-link" aria-label={t("cmd.reply")} title={t("cmd.reply")} onClick={() => onReply(m, "reply")}><PathIcon d={MAIL_ICONS.reply} className="ic-flip" /></button>
                  <button type="button" className="ic-iconbtn is-link" aria-label={t("cmd.replyAll")} title={t("cmd.replyAll")} onClick={() => onReply(m, "replyAll")}><PathIcon d={MAIL_ICONS.replyAll} className="ic-flip" /></button>
                  <button type="button" className="ic-iconbtn is-link" aria-label={t("cmd.forward")} title={t("cmd.forward")} onClick={() => onReply(m, "forward")}><PathIcon d={MAIL_ICONS.forward} className="ic-flip" /></button>
                </>
              )}
              {m.receivedDateTime && <time className={s.date} dateTime={m.receivedDateTime}>{f.dateTime(new Date(m.receivedDateTime))}</time>}
            </div>
          </div>

          {ics && <Invitation messageId={m.id} attachmentId={ics.id} base={base} />}

          {files.length > 0 && (
            <ul className={s.attachments} aria-label={t("reading.attachments")}>
              {files.map((a) => (
                <li key={a.id} className={s.attachment}>
                  <a href={attachmentUrl(m.id, a.id, base)} download={a.name} className={s.attMain} onClick={(e) => { if (previewable(a)) { e.preventDefault(); setPreview(a); } }}>
                    <FileTile name={a.name} size={28} />
                    <span className={s.attText}>
                      <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{a.name}</span>
                      <span className="ic-label">{f.fileSize(a.size)} · {previewable(a) ? t("reading.preview") : t("reading.download")}</span>
                    </span>
                  </a>
                  <a href={attachmentUrl(m.id, a.id, base)} download={a.name} className="ic-iconbtn" aria-label={t("reading.downloadNamed", { name: a.name })} title={t("reading.download")}><Download /></a>
                </li>
              ))}
            </ul>
          )}
          {att.isLoading && m.hasAttachments && <Skeleton w={220} h={46} />}

          {showRemoteBanner && (
            <div className={s.remoteBanner} role="note">
              <ImageOff aria-hidden="true" />
              <span>{t("reading.remoteBlocked")}</span>
              <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => setRemote(true)}>{t("reading.remoteShow")}</button>
            </div>
          )}

          <div className={s.body}>
            <HtmlBody html={html} isHtml={isHtml} allowRemote={remote} cid={cid} title={m.subject || t("noSubject")} dark={dark} />
          </div>

          {!m.isDraft && (
            <div className={s.replyRow}>
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => onReply(m, "reply")}><PathIcon d={MAIL_ICONS.reply} className="ic-flip" />{t("cmd.reply")}</button>
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => onReply(m, "replyAll")}><PathIcon d={MAIL_ICONS.replyAll} className="ic-flip" />{t("cmd.replyAll")}</button>
              <button type="button" className="ic-btn ic-btn-secondary" onClick={() => onReply(m, "forward")}><PathIcon d={MAIL_ICONS.forward} className="ic-flip" />{t("cmd.forward")}</button>
            </div>
          )}
        </div>

        {others.length > 0 && (
          <section className={s.thread} aria-label={t("reading.thread")}>
            <h3 className="ic-label" style={{ fontWeight: 600 }}>{t("reading.threadCount", { count: others.length })}</h3>
            {others.map((x) => (
              <button key={x.id} type="button" className={s.threadItem} onClick={() => onOpen(x.id)}>
                <Avatar name={x.from?.emailAddress.name} email={x.from?.emailAddress.address} size={28} />
                <span className={s.threadText}>
                  <span className="ic-ellipsis" style={{ fontWeight: x.isRead ? 400 : 600 }}>{x.from?.emailAddress.name || x.from?.emailAddress.address}</span>
                  <span className="ic-label ic-ellipsis">{x.bodyPreview}</span>
                </span>
                {x.receivedDateTime && <span className="ic-label">{f.listDate(new Date(x.receivedDateTime))}</span>}
                {x.hasAttachments && <Paperclip size={14} aria-hidden="true" />}
              </button>
            ))}
          </section>
        )}
      </div>

      {preview && (
        <Dialog title={preview.name} onClose={() => setPreview(null)} width={960} footer={
          <>
            <a className="ic-btn ic-btn-secondary" href={attachmentUrl(m.id, preview.id, base)} download={preview.name}><Download />{t("reading.download")}</a>
            <button type="button" className="ic-btn ic-btn-primary" onClick={() => setPreview(null)}><X />{t("close")}</button>
          </>
        }>
          <AttachmentPreview url={attachmentUrl(m.id, preview.id, base)} att={preview} />
        </Dialog>
      )}
    </article>
  );
}

function AttachmentPreview({ url, att }: { url: string; att: Attachment }) {
  const t = useTranslations("mail.reading");
  const [blob, setBlob] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const type = att.contentType ?? "";
  useEffect(() => {
    let u: string | undefined;
    let alive = true;
    void fetch(url, { credentials: "same-origin" }).then(async (r) => {
      if (!r.ok || !alive) return;
      if (/^text\//i.test(type)) setText(await r.text());
      else {
        const b = await r.blob();
        u = URL.createObjectURL(new Blob([b], { type: /pdf/i.test(type) ? "application/pdf" : type }));
        setBlob(u);
      }
    }).catch(() => undefined); // Netzfehler: die Vorschau bleibt leer
    return () => { alive = false; if (u) URL.revokeObjectURL(u); };
  }, [url, type]);
  if (text !== null) return <pre className={s.textPreview}>{text}</pre>;
  if (!blob) return <div style={{ display: "flex", alignItems: "center", gap: 8 }}><Eye size={16} aria-hidden="true" />{t("loadingPreview")}</div>;
  if (/pdf/i.test(type)) return <iframe title={att.name} src={blob} style={{ width: "100%", height: "70vh", border: 0 }} />;
  return <img src={blob} alt={att.name} style={{ maxWidth: "100%", maxHeight: "70vh", margin: "0 auto", display: "block" }} />;
}
