"use client";
// Vorschau als Ebene über der Seite: Bilder, PDF (als Blob, eigener Ursprung), Text/Code, Video, Audio.
// HTML und unbekannte Formate werden nie im eigenen Ursprung gerendert, sondern nur zum Herunterladen angeboten.
import { Download, ExternalLink, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EmptyState, ErrorState, FileTile, Skeleton } from "@/components/ui/basics";
import { openItemHref } from "@/lib/files-open";
import { useFormatters } from "@/lib/format";
import { useGraph } from "@/lib/graph";
import type { DriveItem } from "@/lib/types";
import { fileKind, isOfficeFile } from "@/lib/visual";
import { contentUrl, itemPath } from "./api";
import s from "./Files.module.css";

const TEXT_MAX = 512 * 1024;

function TextBody({ url, size }: { url: string; size?: number }) {
  const t = useTranslations("files");
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(url, { signal: ctrl.signal, credentials: "same-origin", headers: (size ?? 0) > TEXT_MAX ? { range: `bytes=0-${TEXT_MAX - 1}` } : {} })
      .then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); setText(await r.text()); })
      .catch((e) => { if ((e as Error).name !== "AbortError") setErr(e); });
    return () => ctrl.abort();
  }, [url, size]);
  const truncated = (size ?? 0) > TEXT_MAX;
  if (err) return <ErrorState error={err} compact />;
  if (text === null) return <div style={{ padding: 24 }}><Skeleton h={300} /></div>;
  return (
    <>
      <pre className={s.previewText}>{text}</pre>
      {truncated && <p className="ic-hint" style={{ padding: "0 24px 16px" }}>{t("previewTruncated")}</p>}
    </>
  );
}

function PdfBody({ url, title }: { url: string; title: string }) {
  const [blob, setBlob] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    let u: string | undefined;
    const ctrl = new AbortController();
    fetch(url, { signal: ctrl.signal, credentials: "same-origin" })
      .then(async (r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); u = URL.createObjectURL(new Blob([await r.arrayBuffer()], { type: "application/pdf" })); setBlob(u); })
      .catch((e) => { if ((e as Error).name !== "AbortError") setErr(e); });
    return () => { ctrl.abort(); if (u) URL.revokeObjectURL(u); };
  }, [url]);
  if (err) return <ErrorState error={err} compact />;
  if (!blob) return <div style={{ padding: 24 }}><Skeleton h={400} /></div>;
  return <iframe src={blob} title={title} className={s.previewFrame} />;
}

export function PreviewOverlay({ itemId, driveId, item: given, onClose }: { itemId: string; driveId: string | null; item?: DriveItem; onClose: () => void }) {
  const t = useTranslations("files");
  const tc = useTranslations("common");
  const f = useFormatters();
  const fetched = useGraph<DriveItem>(given ? null : itemPath(driveId, itemId));
  const item = given ?? fetched.data;
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);

  const body = () => {
    if (fetched.error) return <ErrorState error={fetched.error} />;
    if (!item) return <div style={{ padding: 24 }}><Skeleton h={400} /></div>;
    const url = contentUrl(item, driveId);
    const kind = fileKind(item.name, !!item.folder);
    const mime = item.file?.mimeType ?? "";
    if (kind === "image" && mime !== "image/svg+xml") return <div className={s.previewMedia}><img src={url} alt={item.name} /></div>;
    if (kind === "pdf") return <PdfBody url={url} title={item.name} />;
    if (kind === "video") return <div className={s.previewMedia}><video src={url} controls preload="metadata" /></div>;
    if (kind === "audio") return <div className={s.previewMedia}><audio src={url} controls preload="metadata" /></div>;
    if (kind === "text" || kind === "code" || kind === "note" || mime.startsWith("text/")) return <TextBody url={url} size={item.size} />;
    return (
      <EmptyState icon={<FileTile name={item.name} size={28} />} title={t("noPreview")} text={isOfficeFile(item.name) ? t("noPreviewOffice") : t("noPreviewHint")}>
        {isOfficeFile(item.name) && <Link className="ic-btn ic-btn-primary" href={openItemHref({ ...item, parentReference: { ...item.parentReference, driveId: item.parentReference?.driveId ?? driveId ?? undefined } })}><ExternalLink />{t("openInOffice")}</Link>}
        <a className="ic-btn ic-btn-secondary" href={url} download={item.name}><Download />{t("cmd.download")}</a>
      </EmptyState>
    );
  };

  if (!mounted) return null;
  return createPortal(
    <div className="ic-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={s.preview} role="dialog" aria-modal="true" aria-label={item?.name ?? t("preview")}>
        <div className={s.previewHead}>
          {item && <FileTile name={item.name} folder={!!item.folder} size={24} />}
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", lineHeight: 1.25 }}>
            <strong className="ic-ellipsis" style={{ fontWeight: 600 }}>{item?.name ?? ""}</strong>
            {item && <span className="ic-label">{[f.fileSize(item.size), item.lastModifiedDateTime ? f.listDate(new Date(item.lastModifiedDateTime)) : null].filter(Boolean).join(" · ")}</span>}
          </div>
          {item && isOfficeFile(item.name) && (
            <Link className="ic-btn ic-btn-secondary" href={openItemHref({ ...item, parentReference: { ...item.parentReference, driveId: item.parentReference?.driveId ?? driveId ?? undefined } })}><ExternalLink />{t("openInOffice")}</Link>
          )}
          {item && <a className="ic-btn ic-btn-secondary" href={contentUrl(item, driveId)} download={item.name}><Download />{t("cmd.download")}</a>}
          <button type="button" className="ic-iconbtn" aria-label={tc("close")} onClick={onClose}><X /></button>
        </div>
        <div className={s.previewBody}>{body()}</div>
      </div>
    </div>,
    document.body,
  );
}
