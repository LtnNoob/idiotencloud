"use client";
// Einfacher Textbearbeiter für Mails (contentEditable): fett, kursiv, unterstrichen, Listen, Link, Zitat, Format löschen.
import { Bold, Italic, Link2, List, ListOrdered, Quote, RemoveFormatting, Underline } from "lucide-react";
import { useTranslations } from "next-intl";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { restoreParkedImages, sanitizeForEditor } from "./sanitize";
import s from "./Mail.module.css";

export interface RichEditorHandle { html: () => string; focus: () => void; }

/** allowRemote: Bilder aus dem Netz laden (sonst bis zum Klick geparkt, beim Speichern unverändert zurückgegeben) */
export const RichEditor = forwardRef<RichEditorHandle, { initialHtml: string; onChange?: () => void; label: string; placeholder: string; allowRemote?: boolean }>(
  function RichEditor({ initialHtml, onChange, label, placeholder, allowRemote = false }, ref) {
    const t = useTranslations("mail.editor");
    const el = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (el.current) el.current.innerHTML = sanitizeForEditor(initialHtml, allowRemote);
      // nur beim Öffnen setzen
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useImperativeHandle(ref, () => ({
      html: () => restoreParkedImages(el.current?.innerHTML ?? ""),
      focus: () => el.current?.focus(),
    }));
    const exec = (cmd: string, value?: string) => {
      el.current?.focus();
      document.execCommand(cmd, false, value);
      onChange?.();
    };
    const tools: [string, typeof Bold, () => void][] = [
      ["bold", Bold, () => exec("bold")],
      ["italic", Italic, () => exec("italic")],
      ["underline", Underline, () => exec("underline")],
      ["bullets", List, () => exec("insertUnorderedList")],
      ["numbers", ListOrdered, () => exec("insertOrderedList")],
      ["quote", Quote, () => exec("formatBlock", "blockquote")],
      ["link", Link2, () => {
        const url = window.prompt(t("linkPrompt"), "https://");
        if (url && /^(https?:|mailto:)/i.test(url)) exec("createLink", url);
      }],
      ["clear", RemoveFormatting, () => exec("removeFormat")],
    ];
    return (
      <div className={s.editor}>
        <div role="toolbar" aria-label={t("toolbar")} className={s.editorTools}>
          {tools.map(([k, Icon, run]) => (
            <button key={k} type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t(k)} title={t(k)} onMouseDown={(e) => e.preventDefault()} onClick={run}><Icon /></button>
          ))}
        </div>
        <div
          ref={el}
          className={s.editorArea}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={label}
          data-placeholder={placeholder}
          onInput={() => onChange?.()}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && ["b", "i", "u"].includes(e.key.toLowerCase())) { e.preventDefault(); exec(e.key.toLowerCase() === "b" ? "bold" : e.key.toLowerCase() === "i" ? "italic" : "underline"); }
          }}
          onPaste={(e) => {
            const html = e.clipboardData.getData("text/html");
            if (html) { e.preventDefault(); document.execCommand("insertHTML", false, sanitizeForEditor(html)); onChange?.(); }
          }}
        />
      </div>
    );
  },
);
