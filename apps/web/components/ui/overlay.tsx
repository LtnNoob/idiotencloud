"use client";
// Dialog (Fokusfalle, Esc), Menü (Tastatur), Hinweise (Toasts).
import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

function focusables(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"]')).filter((e) => e.offsetParent !== null || e === document.activeElement);
}

export function Dialog({ title, onClose, children, footer, width = 560, labelledBy }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; width?: number; labelledBy?: string }) {
  const t = useTranslations("common");
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const prev = useRef<Element | null>(null);
  useEffect(() => {
    prev.current = document.activeElement;
    const el = ref.current!;
    const first = focusables(el).find((e) => e.dataset.autofocus !== undefined) ?? focusables(el)[1] ?? focusables(el)[0];
    first?.focus();
    return () => (prev.current as HTMLElement | null)?.focus?.();
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); onClose(); }
    if (e.key === "Tab") {
      const f = focusables(ref.current!);
      if (!f.length) return;
      const [a, b] = [f[0], f[f.length - 1]];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); b.focus(); }
      else if (!e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus(); }
    }
  };
  return createPortal(
    <div className="ic-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className="ic-dialog" role="dialog" aria-modal="true" aria-labelledby={labelledBy ?? id} style={{ maxWidth: width }} onKeyDown={onKey}>
        <div className="ic-dialog-head">
          <h2 id={id} className="ic-dialog-title">{title}</h2>
          <button type="button" className="ic-iconbtn" aria-label={t("close")} onClick={onClose}><X /></button>
        </div>
        <div className="ic-dialog-body">{children}</div>
        {footer && <div className="ic-dialog-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({ title, text, confirmLabel, danger, onConfirm, onClose }: { title: string; text?: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => void | Promise<void>; onClose: () => void }) {
  const t = useTranslations("common");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog title={title} onClose={onClose} width={440} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{t("cancel")}</button>
      <button type="button" data-autofocus className={`ic-btn ${danger ? "ic-btn-danger-solid" : "ic-btn-primary"}`} disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(); onClose(); } finally { setBusy(false); } }}>{confirmLabel}</button>
    </>}>
      {text && <div style={{ fontSize: 14 }}>{text}</div>}
    </Dialog>
  );
}

/** Ausklappmenü an einem Auslöser; Pfeiltasten, Esc, Klick ausserhalb.
 *  Absende-Knöpfe (z. B. Abmelden) schliessen das Menü nicht: sonst verschwindet das Formular vor dem Absenden. */
export function Menu({ anchor, open, onClose, children, align = "start", width, label }: { anchor: RefObject<HTMLElement | null>; open: boolean; onClose: () => void; children: ReactNode; align?: "start" | "end"; width?: number; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || !anchor.current) return;
    const r = anchor.current.getBoundingClientRect();
    const rtl = document.documentElement.dir === "rtl";
    const w = width ?? 220;
    const startEdge = (align === "end") !== rtl ? r.right - w : r.left;
    setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(startEdge, window.innerWidth - w - 8)) });
  }, [open, anchor, align, width]);
  useEffect(() => {
    if (!open) return;
    const items = () => Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"],[role="menuitemradio"],[role="menuitemcheckbox"]') ?? []);
    requestAnimationFrame(() => items()[0]?.focus());
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { onClose(); anchor.current?.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const list = items();
        const i = list.indexOf(document.activeElement as HTMLElement);
        list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
      }
      if (e.key === "Tab") onClose();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open, onClose, anchor]);
  if (!open || !pos) return null;
  return createPortal(
    <div ref={ref} className="ic-menu" role="menu" aria-label={label} style={{ position: "fixed", top: pos.top, left: pos.left, width: width ?? 220 }} onClick={(e) => { const el = e.target as HTMLElement; if (el.closest('[role^="menuitem"]') && !el.closest('[data-keep-open],button[type="submit"]')) onClose(); }}>
      {children}
    </div>,
    document.body,
  );
}

export function MenuItem({ icon, children, onSelect, danger, href, disabled }: { icon?: ReactNode; children: ReactNode; onSelect?: () => void; danger?: boolean; href?: string; disabled?: boolean }) {
  if (href) return <a role="menuitem" tabIndex={-1} className={`ic-menuitem ${danger ? "is-danger" : ""}`} href={href}>{icon}{children}</a>;
  return <button type="button" role="menuitem" tabIndex={-1} disabled={disabled} className={`ic-menuitem ${danger ? "is-danger" : ""}`} onClick={onSelect} style={disabled ? { opacity: 0.5 } : undefined}>{icon}{children}</button>;
}

// ── Hinweise
type ToastKind = "success" | "error" | "info";
interface ToastItem { id: number; kind: ToastKind; text: string; action?: { label: string; run: () => void } }
const ToastCtx = createContext<(kind: ToastKind, text: string, action?: ToastItem["action"]) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const t = useTranslations("common");
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((kind: ToastKind, text: string, action?: ToastItem["action"]) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-3), { id, kind, text, action }]);
    setTimeout(() => setItems((x) => x.filter((i) => i.id !== id)), kind === "error" ? 9000 : 5000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="ic-toasts" aria-live="polite" aria-atomic="false">
        {items.map((i) => (
          <div key={i.id} className={`ic-toast is-${i.kind}`} role={i.kind === "error" ? "alert" : "status"}>
            {i.kind === "success" ? <CheckCircle2 /> : i.kind === "error" ? <XCircle /> : <Info />}
            <p>{i.text}</p>
            {i.action && <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" onClick={() => { i.action!.run(); setItems((x) => x.filter((y) => y.id !== i.id)); }}>{i.action.label}</button>}
            <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("close")} onClick={() => setItems((x) => x.filter((y) => y.id !== i.id))}><X /></button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
