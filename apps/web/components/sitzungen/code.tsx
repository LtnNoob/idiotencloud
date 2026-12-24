"use client";
// Code im Chat von Meine Sitzungen: kleine Syntax-Hervorhebung ohne Bibliothek (Kommentare, Texte, Zahlen,
// Schlüsselwörter je Sprache), Code-Block mit Sprache und Kopierknopf, Vorher/Nachher-Ansicht für Dateiänderungen
// (Zeilen-Diff per LCS) und Terminal-Ausgabe. Alles als React-Knoten, nie als HTML.
import { Check, Copy } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useState, type ReactNode } from "react";
import s from "./Sitzungen.module.css";

type Lang = "js" | "py" | "sh" | "ps" | "c" | "css" | "json" | "yaml" | "ini" | "sql" | "go" | "rust" | "xml" | "md" | "diff" | "text";

const ALIAS: Record<string, Lang> = {
  js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js", javascript: "js", typescript: "js",
  py: "py", python: "py",
  sh: "sh", bash: "sh", shell: "sh", zsh: "sh", console: "sh",
  ps: "ps", ps1: "ps", psm1: "ps", powershell: "ps", pwsh: "ps",
  c: "c", h: "c", cpp: "c", cc: "c", hpp: "c", cxx: "c", "c++": "c", cs: "c", csharp: "c", java: "c", kotlin: "c", kt: "c",
  css: "css", scss: "css",
  json: "json", jsonl: "json",
  yaml: "yaml", yml: "yaml",
  ini: "ini", toml: "ini", cfg: "ini", conf: "ini", env: "ini", properties: "ini",
  sql: "sql", go: "go", rs: "rust", rust: "rust",
  xml: "xml", html: "xml", htm: "xml", svg: "xml", vue: "xml",
  md: "md", markdown: "md", diff: "diff", patch: "diff",
};

/** Sprache aus Angabe im Code-Zaun oder Dateiendung */
export const langOf = (x: string | undefined): Lang => {
  const k = (x ?? "").toLowerCase().replace(/^.*\./, "");
  return ALIAS[k] ?? "text";
};

const KW: Partial<Record<Lang, Set<string>>> = {
  js: new Set("const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof in of this super null undefined true false void yield interface type enum implements readonly as satisfies public private protected static".split(" ")),
  py: new Set("def return if elif else for while in not and or is import from as class try except finally raise with lambda yield pass break continue None True False global nonlocal async await self".split(" ")),
  sh: new Set("if then else elif fi for while do done case esac in function return local export set unset echo exit source sudo cd".split(" ")),
  ps: new Set("if else elseif foreach for while do switch function return param begin process end try catch finally throw break continue in true false null".split(" ")),
  c: new Set("int char float double void long short unsigned signed bool auto const static struct class enum union typedef return if else for while do switch case break continue new delete public private protected virtual override template typename namespace using include define nullptr true false this sizeof".split(" ")),
  go: new Set("func package import return if else for range switch case break continue go defer chan map struct interface type var const nil true false select".split(" ")),
  rust: new Set("fn let mut pub use mod struct enum impl trait return if else for while loop match break continue self Self true false as ref move async await const static where crate".split(" ")),
  sql: new Set("select from where insert into values update set delete create table index drop alter join left right inner outer on group by order having limit as and or not null is in like distinct union all primary key".split(" ")),
  css: new Set([]), json: new Set(["true", "false", "null"]), yaml: new Set(["true", "false", "null", "yes", "no"]), ini: new Set(["true", "false"]),
};

const COMMENT: Partial<Record<Lang, RegExp>> = {
  js: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, c: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, go: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, rust: /\/\/[^\n]*|\/\*[\s\S]*?\*\//y, css: /\/\*[\s\S]*?\*\//y,
  py: /#[^\n]*/y, sh: /#[^\n]*/y, yaml: /#[^\n]*/y, ini: /[#;][^\n]*/y, ps: /<#[\s\S]*?#>|#[^\n]*/y, sql: /--[^\n]*|\/\*[\s\S]*?\*\//y, xml: /<!--[\s\S]*?-->/y,
};

const STR = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/y;
const NUM = /\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b/iy;
const WORD = /[A-Za-z_$][\w$-]*/y;
const VAR = /\$[A-Za-z_{][\w}]*/y;

/** Text in Abschnitte mit Rolle zerlegen (c = Kommentar, s = Text, n = Zahl, k = Schlüsselwort, v = Variable, t = Tag) */
export function tokens(src: string, lang: Lang): { t: string; v: string }[] {
  const out: { t: string; v: string }[] = [];
  if (lang === "text" || lang === "md" || src.length > 200_000) return [{ t: "", v: src }];
  const kw = KW[lang];
  const com = COMMENT[lang];
  let i = 0, plain = "";
  const flush = () => { if (plain) { out.push({ t: "", v: plain }); plain = ""; } };
  const at = (re: RegExp) => { re.lastIndex = i; const m = re.exec(src); return m && m.index === i ? m[0] : null; };
  while (i < src.length) {
    let m: string | null;
    if (com && (m = at(com))) { flush(); out.push({ t: "c", v: m }); i += m.length; continue; }
    if (lang === "xml" && src[i] === "<" && (m = at(/<\/?[\w:-]+|\/?>/y))) { flush(); out.push({ t: "t", v: m }); i += m.length; continue; }
    if ((m = at(STR))) { flush(); out.push({ t: lang === "json" && /^\s*:/.test(src.slice(i + m.length, i + m.length + 3)) ? "k" : "s", v: m }); i += m.length; continue; }
    if ((lang === "sh" || lang === "ps") && (m = at(VAR))) { flush(); out.push({ t: "v", v: m }); i += m.length; continue; }
    if (/[0-9]/.test(src[i]) && !/[\w$]/.test(src[i - 1] ?? "") && (m = at(NUM))) { flush(); out.push({ t: "n", v: m }); i += m.length; continue; }
    if (/[A-Za-z_$]/.test(src[i]) && !/[\w$]/.test(src[i - 1] ?? "") && (m = at(WORD))) {
      const w = m.replace(/-+$/, "");
      const key = kw?.has(lang === "sql" || lang === "ps" ? w.toLowerCase() : w) || (lang === "ps" && /^[A-Z][a-z]+-[A-Z]\w+$/.test(w));
      if (key) { flush(); out.push({ t: "k", v: w }); } else plain += w;
      i += w.length || 1;
      continue;
    }
    if ((lang === "yaml" || lang === "ini") && (src[i - 1] === "\n" || i === 0) && (m = at(/[ \t]*[\w.\-[\]]+(?=\s*[:=])/y))) { flush(); out.push({ t: "k", v: m }); i += m.length; continue; }
    plain += src[i++];
  }
  flush();
  return out;
}

const TOK: Record<string, string> = { c: s.tokC, s: s.tokS, n: s.tokN, k: s.tokK, v: s.tokV, t: s.tokK };

export function Highlight({ src, lang }: { src: string; lang: Lang }): ReactNode {
  const parts = useMemo(() => {
    if (lang === "diff") {
      return src.split("\n").map((l, i, a) => (
        <span key={i} className={l.startsWith("+") && !l.startsWith("+++") ? s.diffAdd : l.startsWith("-") && !l.startsWith("---") ? s.diffDel : l.startsWith("@@") ? s.tokK : undefined}>{l}{i < a.length - 1 ? "\n" : ""}</span>
      ));
    }
    return tokens(src, lang).map((x, i) => (x.t ? <span key={i} className={TOK[x.t]}>{x.v}</span> : x.v));
  }, [src, lang]);
  return <>{parts}</>;
}

function CopyButton({ text }: { text: string }) {
  const tc = useTranslations("common");
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("copy")} title={tc("copy")}
      onClick={async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* ohne Zwischenablage */ } }}>
      {done ? <Check /> : <Copy />}
    </button>
  );
}

/** Code-Block mit Kopfzeile (Sprache oder Datei, Kopieren) */
export function CodeBlock({ text, lang, title, maxHeight }: { text: string; lang?: string; title?: string; maxHeight?: number }) {
  const l = langOf(lang ?? title);
  return (
    <div className={s.codeBlock}>
      <div className={s.codeHead}>
        <span className={`ic-ellipsis ${s.codeLang}`} dir="ltr">{title || lang || ""}</span>
        <CopyButton text={text} />
      </div>
      <pre className={s.codePre} dir="ltr" style={maxHeight ? { maxHeight } : undefined}><code><Highlight src={text} lang={l} /></code></pre>
    </div>
  );
}

/** Terminal: Befehl und Ausgabe */
export function Terminal({ command, output, lang }: { command: string; output?: string; lang: "sh" | "ps" }) {
  return (
    <div className={s.codeBlock}>
      <div className={s.codeHead}>
        <span className={s.codeLang}>{lang === "ps" ? "PowerShell" : "Terminal"}</span>
        <CopyButton text={command} />
      </div>
      <pre className={`${s.codePre} ${s.term}`} dir="ltr"><code><span className={s.termPrompt}>{lang === "ps" ? "PS> " : "$ "}</span><Highlight src={command} lang={lang} />{output ? <span className={s.termOut}>{`\n${output}`}</span> : null}</code></pre>
    </div>
  );
}

/** Zeilen-Diff (LCS); bei sehr langen Texten einfach alles weg/alles neu */
export function diffLines(a: string, b: string): { t: " " | "-" | "+"; v: string }[] {
  const x = a.split("\n"), y = b.split("\n");
  if (x.length * y.length > 250_000) return [...x.map((v) => ({ t: "-" as const, v })), ...y.map((v) => ({ t: "+" as const, v }))];
  const n = x.length, m = y.length;
  const L: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: { t: " " | "-" | "+"; v: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { out.push({ t: " ", v: x[i] }); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push({ t: "-", v: x[i++] }); else out.push({ t: "+", v: y[j++] });
  }
  while (i < n) out.push({ t: "-", v: x[i++] });
  while (j < m) out.push({ t: "+", v: y[j++] });
  return out;
}

/** Vorher/Nachher einer Dateiänderung */
export function DiffView({ before, after, path }: { before: string; after: string; path?: string }) {
  const rows = useMemo(() => diffLines(before, after), [before, after]);
  const lang = langOf(path);
  return (
    <div className={s.codeBlock}>
      <div className={s.codeHead}><span className={`ic-ellipsis ${s.codeLang}`} dir="ltr">{path ?? ""}</span><CopyButton text={after} /></div>
      <pre className={s.codePre} dir="ltr"><code>
        {rows.map((r, i) => (
          <span key={i} className={`${s.diffRow} ${r.t === "+" ? s.diffAdd : r.t === "-" ? s.diffDel : ""}`}>
            <span className={s.diffSign} aria-hidden="true">{r.t}</span><Highlight src={r.v} lang={lang} />{"\n"}
          </span>
        ))}
      </code></pre>
    </div>
  );
}

/** Zahl der hinzugefügten/entfernten Zeilen (für die Zusammenfassung) */
export const diffStat = (before: string, after: string) => {
  const d = diffLines(before, after);
  return { add: d.filter((x) => x.t === "+").length, del: d.filter((x) => x.t === "-").length };
};
