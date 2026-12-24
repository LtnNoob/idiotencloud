"use client";
// Kleine gemeinsame Bausteine: Symbol, Avatar, Dateikachel, Skelett, Datenzustände, "folgt".
import { AlertTriangle, Construction, Inbox, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import type { CSSProperties, ReactNode } from "react";
import { GraphError } from "@/lib/graph";
import { avatarColor, fileTile, initials } from "@/lib/visual";

/** Symbol aus einem SVG-Pfad des Entwurfs (Strichstärke 1.8 bzw. 2). */
export function PathIcon({ d, size = 16, stroke = 2, className, style }: { d: string; size?: number; stroke?: number; className?: string; style?: CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className} style={style}>
      <path d={d} />
    </svg>
  );
}

export function Avatar({ name, email, size = 32, src, className, style }: { name?: string | null; email?: string | null; size?: number; src?: string; className?: string; style?: CSSProperties }) {
  const key = (email || name || "").toLowerCase();
  return (
    <span className={`ic-avatar ${className ?? ""}`} aria-hidden="true" style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.36)), background: avatarColor(key), ...style }}>
      {src ? <img src={src} alt="" /> : initials(name || email)}
    </span>
  );
}

export function FileTile({ name, folder = false, size = 24, className }: { name: string; folder?: boolean; size?: number; className?: string }) {
  const t = fileTile(name, folder);
  if (t.kind === "folder") {
    return <span className={`ic-tile ${className ?? ""}`} aria-hidden="true" style={{ width: size, height: size, background: t.color, borderRadius: 4 }} />;
  }
  const fs = t.letter.length > 1 ? Math.round(size * 0.36) : Math.round(size * 0.5);
  return (
    <span className={`ic-tile ${className ?? ""}`} aria-hidden="true" style={{ width: size, height: size, background: t.color, fontSize: fs }}>
      {t.letter}
    </span>
  );
}

export function Skeleton({ w = "100%", h = 12, r, style }: { w?: number | string; h?: number | string; r?: number; style?: CSSProperties }) {
  return <span className="ic-skel" aria-hidden="true" style={{ display: "block", width: w, height: h, borderRadius: r, ...style }} />;
}

export function SkeletonRows({ rows = 5, avatar = false }: { rows?: number; avatar?: boolean }) {
  const t = useTranslations("common");
  return (
    <div role="status" aria-label={t("loading")} style={{ display: "flex", flexDirection: "column", gap: 14, padding: 16 }}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} style={{ display: "flex", gap: 10, alignItems: "center" }}>
          {avatar && <Skeleton w={32} h={32} r={16} />}
          <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
            <Skeleton w={`${55 + ((i * 17) % 35)}%`} />
            <Skeleton w={`${35 + ((i * 23) % 40)}%`} h={10} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function EmptyState({ icon, title, text, children, compact }: { icon?: ReactNode; title: string; text?: string; children?: ReactNode; compact?: boolean }) {
  return (
    <div className={`ic-state ${compact ? "is-compact" : ""}`}>
      <div className="ic-state-icon">{icon ?? <Inbox />}</div>
      <p className="ic-state-title">{title}</p>
      {text && <p className="ic-state-text">{text}</p>}
      {children && <div className="ic-state-actions">{children}</div>}
    </div>
  );
}

/** Lesbare Fehleranzeige für Graph-Fehler (Code, Meldung, Anfrage-ID). */
export function ErrorState({ error, onRetry, compact, title }: { error: unknown; onRetry?: () => void; compact?: boolean; title?: string }) {
  const t = useTranslations();
  const g = error instanceof GraphError ? error : undefined;
  const msg = g ? (g.status === 0 ? t("errors.network") : g.status === 403 ? t("errors.forbidden") : g.notImplemented ? t("errors.notImplemented") : g.message) : String((error as Error)?.message ?? error);
  return (
    <div className={`ic-state ${compact ? "is-compact" : ""}`} role="alert">
      <div className="ic-state-icon is-danger"><AlertTriangle /></div>
      <p className="ic-state-title">{title ?? t("errors.loadFailed")}</p>
      <p className="ic-state-text">{msg}</p>
      {g && (
        <p className="ic-mono ic-muted">
          {[g.code && t("errors.code", { code: g.code }), g.requestId && t("errors.requestId", { id: g.requestId })].filter(Boolean).join(" · ")}
        </p>
      )}
      {onRetry && (
        <div className="ic-state-actions">
          <button type="button" className="ic-btn ic-btn-secondary" onClick={onRetry}><RefreshCw />{t("common.retry")}</button>
        </div>
      )}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  const t = useTranslations();
  const g = error instanceof GraphError ? error : undefined;
  return (
    <div className="ic-error-box" role="alert">
      <AlertTriangle />
      <div>
        <div>{g?.notImplemented ? t("errors.notImplemented") : (g?.message ?? String((error as Error)?.message ?? error))}</div>
        {g?.requestId && <div className="ic-mono">{t("errors.requestId", { id: g.requestId })}</div>}
      </div>
    </div>
  );
}

/** Hinweis "folgt" für Ansichten ohne Anbindung. */
export function SoonBanner({ text }: { text?: string }) {
  const t = useTranslations("common");
  return (
    <div className="ic-soon-banner" role="note">
      <Construction />
      <span><strong style={{ fontWeight: 600 }}>{t("comingSoon")}</strong> · {text ?? t("comingSoonText")}</span>
    </div>
  );
}
