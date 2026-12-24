"use client";
// Detailspalte (Files-Entwurf rechts): Vorschau, Name, Art · Grösse · bearbeitet, Zugriff, Versionen.
import { Eye, RotateCcw, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useShell } from "@/components/shell/ShellContext";
import { Avatar, FileTile, Skeleton } from "@/components/ui/basics";
import { useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph, graphDate, useGraph, type Page } from "@/lib/graph";
import type { DriveItem, Permission } from "@/lib/types";
import { extOf, fileKind } from "@/lib/visual";
import { contentUrl, itemPath, refreshFiles, ROLE_EDITOR_FILE, ROLE_EDITOR_FOLDER } from "./api";
import s from "./Files.module.css";

interface Version { id: string; lastModifiedDateTime?: string | null; size?: number; lastModifiedBy?: { user?: { displayName?: string | null } } | null }

export function roleLabel(p: Permission, t: (k: string) => string) {
  const r = p.roles ?? [];
  if (r.includes("owner")) return t("roleOwner");
  if (r.includes("write") || r.includes(ROLE_EDITOR_FILE) || r.includes(ROLE_EDITOR_FOLDER) || p.link?.type === "edit") return t("roleEdit");
  return t("roleView");
}

export function TextSnippet({ url, className }: { url: string; className?: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(url, { headers: { range: "bytes=0-2047" }, signal: ctrl.signal, credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((x) => setText(x.slice(0, 2000)))
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [url]);
  if (text === null) return <Skeleton h={120} />;
  return <pre className={className}>{text}</pre>;
}

export function DetailsPane({ item, driveId, onManage, onPreview, onClose }: { item: DriveItem; driveId: string | null; onManage: () => void; onPreview: () => void; onClose: () => void }) {
  const t = useTranslations("files");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const { user } = useShell();
  const target = item.remoteItem ?? item;
  const isFolder = !!target.folder;
  const kind = fileKind(item.name, isFolder);
  const id = target.id;
  const perms = useGraph<Page<Permission>>(`${itemPath(driveId, id)}/permissions`, { shouldRetryOnError: false });
  const versions = useGraph<Page<Version>>(isFolder ? null : `${itemPath(driveId, id)}/versions`, { shouldRetryOnError: false });
  const by = item.lastModifiedBy?.user?.displayName;
  const url = contentUrl(item, driveId);

  async function restore(v: Version) {
    try {
      await graph(`${itemPath(driveId, id)}/versions/${encodeURIComponent(v.id)}/restoreVersion`, { method: "POST" });
      toast("success", t("versionRestored"));
      await Promise.all([versions.mutate(), refreshFiles()]);
    } catch (e) {
      toast("error", (e as Error).message);
    }
  }

  const people = (perms.data?.value ?? []).filter((p) => !p.link);
  const links = (perms.data?.value ?? []).filter((p) => p.link);

  return (
    <aside className={s.details} aria-label={tc("details")}>
      <div className={s.detailsHead}>
        <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("close")} onClick={onClose}><X /></button>
      </div>
      <button type="button" className={s.detailsPreview} onClick={onPreview} disabled={isFolder} aria-label={t("preview")}>
        {kind === "image" ? (
          <img src={url} alt="" className={s.detailsImg} />
        ) : kind === "code" || kind === "text" || kind === "note" ? (
          <TextSnippet url={url} className={s.detailsCode} />
        ) : (
          <span className={s.detailsTile}><FileTile name={item.name} folder={isFolder} size={56} /></span>
        )}
      </button>
      <div>
        <h2 className={s.detailsName}>{item.name}</h2>
        <span className="ic-label" style={{ fontSize: 13 }}>
          {[isFolder ? t("kindFolder") : (extOf(item.name).toUpperCase() || t("kindFile")), isFolder ? tc("items", { count: target.folder?.childCount ?? 0 }) : f.fileSize(item.size), item.lastModifiedDateTime ? (by ? t("editedBy", { name: by === user.name ? tc("you") : by, when: f.listDate(new Date(item.lastModifiedDateTime)) }) : f.listDate(new Date(item.lastModifiedDateTime))) : null].filter(Boolean).join(" · ")}
        </span>
      </div>
      {!isFolder && (
        <button type="button" className="ic-btn ic-btn-secondary" style={{ alignSelf: "flex-start" }} onClick={onPreview}><Eye />{t("preview")}</button>
      )}
      <section className={s.detailsSection}>
        <h3 className={s.detailsH}>{t("hasAccess")}</h3>
        <div className={s.person}>
          <Avatar name={target.createdBy?.user?.displayName ?? user.name} size={26} />
          <span style={{ flex: 1 }} className="ic-ellipsis">{!target.createdBy?.user?.displayName || target.createdBy.user.displayName === user.name ? tc("you") : target.createdBy.user.displayName}</span>
          <span className="ic-label">{t("roleOwner")}</span>
        </div>
        {people.map((p) => {
          const name = p.grantedToV2?.user?.displayName ?? p.grantedTo?.user?.displayName ?? p.grantedToV2?.group?.displayName ?? "?";
          return (
            <div key={p.id} className={s.person}>
              <Avatar name={name} size={26} />
              <span style={{ flex: 1 }} className="ic-ellipsis">{name}</span>
              <span className="ic-label">{roleLabel(p, t)}</span>
            </div>
          );
        })}
        {links.length > 0 && <span className="ic-label">{t("linksCount", { count: links.length })}</span>}
        <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" style={{ alignSelf: "flex-start", minHeight: 32, padding: "0 12px", fontSize: 13 }} onClick={onManage}>{t("manageAccess")}</button>
      </section>
      {!isFolder && (
        <section className={s.detailsSection}>
          <h3 className={s.detailsH}>{t("versions")}</h3>
          {versions.isLoading && <Skeleton h={14} />}
          {versions.error && <span className="ic-label">{t("versionsUnavailable")}</span>}
          {(versions.data?.value ?? []).slice(0, 6).map((v) => {
            const when = graphDate(v.lastModifiedDateTime ?? undefined);
            const who = v.lastModifiedBy?.user?.displayName;
            return (
              <div key={v.id} className={s.version}>
                <span style={{ flex: 1 }} className="ic-ellipsis">{v.id === "current" ? t("versionCurrent", { name: who ?? "" }) : (who ?? t("versionOlder"))}</span>
                <span className="ic-muted">{when ? f.listDate(when) : ""}</span>
                {v.id !== "current" && (
                  <button type="button" className="ic-iconbtn ic-iconbtn-sm is-link" aria-label={t("restoreVersion")} title={t("restoreVersion")} onClick={() => restore(v)}><RotateCcw /></button>
                )}
              </div>
            );
          })}
          {versions.data && versions.data.value.length <= 1 && <span className="ic-label">{t("noOlderVersions")}</span>}
        </section>
      )}
    </aside>
  );
}
