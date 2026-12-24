"use client";
// App-Starter (9 Punkte): Apps im Raster, darunter zuletzt verwendete Dateien.
import { X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, type RefObject } from "react";
import { LAUNCHER, app, visibleFor } from "@/lib/apps";
import { useFormatters } from "@/lib/format";
import { useGraph, type Page } from "@/lib/graph";
import { FileTile, PathIcon, Skeleton } from "@/components/ui/basics";
import type { DriveItem } from "@/lib/types";
import { openItemHref } from "@/lib/files-open";
import { useShell } from "./ShellContext";

export function Launcher({ onClose, anchor }: { onClose: () => void; anchor: RefObject<HTMLElement | null> }) {
  const t = useTranslations();
  const { user } = useShell();
  const f = useFormatters();
  const ref = useRef<HTMLDivElement>(null);
  const recent = useGraph<Page<DriveItem>>("/me/drive/recent?$top=3");

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("a,button")?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { onClose(); anchor.current?.focus(); } };
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) onClose(); };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", down);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("mousedown", down); };
  }, [onClose, anchor]);

  return (
    <div ref={ref} role="dialog" aria-label={t("shell.appsHeading")} className="ic-launcher">
      <div className="ic-launcher-head">
        <h2 className="ic-h3">{t("shell.appsHeading")}</h2>
        <button type="button" className="ic-iconbtn" aria-label={t("shell.closeLauncher")} onClick={onClose}><X /></button>
      </div>
      <div className="ic-launcher-grid">
        {LAUNCHER.filter(visibleFor(user)).map((id) => {
          const a = app(id);
          const inner = (
            <>
              <span className="ic-apptile" style={{ background: a.tile }}><PathIcon d={a.icon} size={22} stroke={1.8} /></span>
              <span>{t(`apps.${id}`)}</span>
            </>
          );
          return a.external
            ? <a key={id} href={a.href} target="_blank" rel="noopener noreferrer" className="ic-launcher-app" onClick={onClose}>{inner}</a>
            : <Link key={id} href={a.href} className="ic-launcher-app" onClick={onClose}>{inner}</Link>;
        })}
      </div>
      <div className="ic-launcher-recent">
        <span className="ic-label" style={{ padding: "0 4px 4px" }}>{t("shell.recent")}</span>
        {recent.isLoading && [0, 1, 2].map((i) => <Skeleton key={i} h={22} style={{ margin: "7px 4px" }} />)}
        {recent.data?.value?.map((it) => (
          <Link key={it.id} href={openItemHref(it)} className="ic-launcher-file" onClick={onClose}>
            <FileTile name={it.name} folder={!!it.folder} size={22} />
            <span className="ic-ellipsis" style={{ flex: 1 }}>{it.name}</span>
            {it.lastModifiedDateTime && <span className="ic-label">{f.relative(new Date(it.lastModifiedDateTime))}</span>}
          </Link>
        ))}
      </div>
    </div>
  );
}
