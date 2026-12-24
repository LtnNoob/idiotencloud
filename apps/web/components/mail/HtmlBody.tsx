"use client";
// Mail-Inhalt sicher anzeigen: iframe ohne Skripte (sandbox), eigene CSP, externe Bilder erst auf Klick,
// cid:-Bilder über die Anhänge, Links in neuem Tab. Höhe folgt dem Inhalt.
import { useEffect, useMemo, useRef, useState } from "react";
import { hasOwnColors, sanitizeForView } from "./sanitize";

let fontCss: string | undefined;
function suiteFonts(): string {
  if (fontCss !== undefined) return fontCss;
  const out: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | undefined;
    try { rules = sheet.cssRules; } catch { continue; }
    const base = sheet.href ?? location.href;
    for (const r of Array.from(rules ?? [])) {
      if (!(r instanceof CSSFontFaceRule) || !/barlow/i.test(r.style.getPropertyValue("font-family"))) continue;
      // relative Schrift-URLs auf den Ursprung der Seite beziehen (im srcdoc gilt sonst about:srcdoc)
      out.push(r.cssText.replace(/url\((["']?)([^"')]+)\1\)/g, (_m, _q, u) => `url("${new URL(u, base).pathname}")`));
    }
  }
  fontCss = out.join("\n");
  return fontCss;
}

function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function HtmlBody({ html, isHtml, allowRemote, cid, title, dark }: { html: string; isHtml: boolean; allowRemote: boolean; cid: Record<string, string>; title: string; dark: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);
  const doc = useMemo(() => {
    if (typeof window === "undefined") return "";
    const { head, body } = sanitizeForView(isHtml ? html : `<pre style="white-space:pre-wrap;font:inherit;margin:0">${html.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`);
    const withCid = body.replace(/(["'(])cid:([^"')\s]+)/gi, (m, q, id) => (cid[id] ? `${q}${cid[id]}` : m));
    const ownColors = isHtml && hasOwnColors(html);
    const fg = dark && !ownColors ? `hsl(${token("--foreground")})` : "hsl(200 5% 12%)";
    const link = dark && !ownColors ? `hsl(${token("--link")})` : "hsl(210 35% 42%)";
    const bg = dark && ownColors ? "#fff" : "transparent";
    const img = allowRemote ? "img-src data: blob: 'self' https: http:" : "img-src data: blob: 'self'";
    // Schriften nur die der Suite (/_next/…), nicht jede Adresse der eigenen Herkunft
    const csp = `default-src 'none'; ${img}; style-src 'unsafe-inline'; font-src ${location.origin}/_next/ data:; media-src 'none'; form-action 'none'; base-uri 'none'`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><title>${title.replace(/</g, "&lt;")}</title>
<style>${suiteFonts()}
html,body{margin:0;padding:0;background:${bg}}
body{font-family:Barlow,"Barlow Fallback",ui-sans-serif,system-ui,sans-serif;font-size:15px;line-height:1.6;color:${fg};overflow-wrap:anywhere;${bg !== "transparent" ? "padding:16px;border-radius:7px;" : ""}}
a{color:${link}} img{max-width:100%;height:auto} table{max-width:100%} blockquote{margin:0 0 0 .8em;padding-left:.8em;border-left:3px solid #ccc}
pre{white-space:pre-wrap}
</style>${head}</head><body>${withCid}</body></html>`;
  }, [html, isHtml, allowRemote, cid, title, dark]);

  useEffect(() => {
    const f = ref.current;
    if (!f) return;
    let ro: ResizeObserver | undefined;
    const fit = () => {
      const d = f.contentDocument;
      if (!d?.documentElement) return;
      setHeight(Math.max(40, d.documentElement.scrollHeight));
      for (const a of Array.from(d.querySelectorAll("a[href]"))) { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener noreferrer nofollow"); }
    };
    const onLoad = () => {
      fit();
      ro?.disconnect();
      const b = f.contentDocument?.body;
      if (b) { ro = new ResizeObserver(fit); ro.observe(b); }
      for (const im of Array.from(f.contentDocument?.images ?? [])) im.addEventListener("load", fit);
    };
    f.addEventListener("load", onLoad);
    return () => { f.removeEventListener("load", onLoad); ro?.disconnect(); };
  }, [doc]);

  return (
    <iframe
      ref={ref}
      title={title}
      srcDoc={doc}
      // Ohne allow-scripts: Inhalte der Mail führen nie Code aus; allow-same-origin nur für die Höhenmessung
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      style={{ width: "100%", height, border: 0, display: "block", colorScheme: "normal" }}
    />
  );
}
