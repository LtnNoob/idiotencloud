"use client";
// Euro-Office eingebettet: Kopfleiste nach Entwurf (Kachel, Dateiname, Ort, OpenCode, Teilen, Konto),
// darunter der Editor im iframe. Öffnen über den preview-Weg der Graph (postUrl + postParameters).
import { Share2, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { AccountMenu } from "@/components/shell/AccountMenu";
import { Launcher } from "@/components/shell/Launcher";
import { ShareDialog } from "@/components/files/dialogs";
import { driveBase, enc, relPath } from "@/components/files/api";
import { ErrorState, PathIcon, Skeleton } from "@/components/ui/basics";
import { ICONS } from "@/lib/apps";
import { graph, GraphError, useGraph } from "@/lib/graph";
import type { DriveItem } from "@/lib/types";
import { fileKind, fileTile } from "@/lib/visual";
import s from "./Office.module.css";

interface PreviewInfo { getUrl?: string; postUrl?: string; postParameters?: string }

export function OfficeView({ driveId, itemId }: { driveId: string; itemId: string }) {
  const t = useTranslations("office");
  const tf = useTranslations("files");
  const router = useRouter();
  const base = `${driveBase(driveId || null)}/items/${enc(itemId)}`;
  const item = useGraph<DriveItem>(base, { revalidateOnFocus: false });
  const [info, setInfo] = useState<PreviewInfo | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [share, setShare] = useState(false);
  const [launcher, setLauncher] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const waffle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    setInfo(null);
    setErr(null);
    graph<PreviewInfo>(`${base}/preview`, { method: "POST", body: { allowEdit: true } })
      .then((p) => { if (alive) setInfo(p); })
      .catch((e) => { if (alive) setErr(e); });
    return () => { alive = false; };
  }, [base]);

  useEffect(() => {
    if (info?.postUrl) formRef.current?.submit();
  }, [info]);

  const name = item.data?.name ?? "";
  const kind = name ? fileKind(name) : "document";
  const tile = fileTile(name || "x.docx");
  const tone = kind === "spreadsheet" ? s.sheet : kind === "presentation" || kind === "drawing" ? s.slide : s.doc;
  const parentPath = relPath(item.data?.parentReference?.path);
  const folderHref = item.data?.parentReference?.id ? `/files?${new URLSearchParams({ ...(driveId ? { drive: driveId } : {}), folder: item.data.parentReference.id })}` : "/files";
  const location = [tf("places.myFiles"), ...parentPath.split("/").filter(Boolean)].join(" › ");
  const params = info?.postParameters ? Array.from(new URLSearchParams(info.postParameters).entries()) : [];

  useEffect(() => {
    if (name) document.title = t("docTitle", { name });
  }, [name, t]);

  return (
    <div className={s.wrap}>
      <header className={`${s.bar} ${tone}`}>
        <button ref={waffle} type="button" className={s.waffle} aria-label={t("appLauncher")} aria-expanded={launcher} onClick={() => setLauncher((v) => !v)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            {[5, 12, 19].flatMap((y) => [5, 12, 19].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2" />))}
          </svg>
        </button>
        <span className={s.tile} aria-hidden="true">{tile.letter || "W"}</span>
        <div className={s.title}>
          <span className={s.name}>{name || <Skeleton w={160} h={14} />}<span className={s.state}>{info ? ` · ${t("app")}` : ""}</span></span>
          <Link href={folderHref} className={s.where}>{location}</Link>
        </div>
        <Link href="/opencode" className={s.ghostBtn}><PathIcon d={ICONS.opencode} size={16} /><span className={s.hideSm}>{t("opencode")}</span></Link>
        <button type="button" className={s.shareBtn} disabled={!item.data} onClick={() => setShare(true)}><Share2 size={14} />{t("share")}</button>
        <button type="button" className={s.iconBtn} aria-label={t("close")} title={t("close")} onClick={() => router.push(folderHref)}><X size={18} /></button>
        <AccountMenu />
      </header>
      {launcher && <Launcher onClose={() => setLauncher(false)} anchor={waffle} />}
      <main className={s.stage}>
        {err ? (
          <div className={s.error}>
            <ErrorState
              error={err}
              title={err instanceof GraphError && (err.status === 501 || err.status === 404) ? t("cannotOpen") : t("openFailed")}
              onRetry={() => { setErr(null); graph<PreviewInfo>(`${base}/preview`, { method: "POST", body: { allowEdit: true } }).then(setInfo).catch(setErr); }}
            />
          </div>
        ) : item.error ? (
          <div className={s.error}><ErrorState error={item.error} onRetry={() => item.mutate()} /></div>
        ) : !info ? (
          <div className={s.loading} role="status"><Skeleton w="min(800px, 90%)" h="70%" r={4} /><span className="ic-label">{t("opening")}</span></div>
        ) : (
          <>
            {info.postUrl && (
              <form ref={formRef} method="post" action={info.postUrl} target="office-frame" hidden>
                {params.map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
              </form>
            )}
            <iframe
              name="office-frame"
              title={t("frameTitle", { name })}
              className={s.frame}
              src={info.getUrl ?? "about:blank"}
              allow="clipboard-read; clipboard-write; fullscreen"
              allowFullScreen
            />
          </>
        )}
      </main>
      {share && item.data && <ShareDialog item={item.data} driveId={driveId || null} onClose={() => setShare(false)} />}
    </div>
  );
}
