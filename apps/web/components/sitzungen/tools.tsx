"use client";
// Werkzeug-Schritte im Chat von Meine Sitzungen, je Werkzeug lesbar: Befehle als Terminal, Dateiänderungen als
// Vorher/Nachher, neue Dateien als Code, Aufgabenliste als Checkliste, Bilder als Vorschau. Unbekannte Werkzeuge
// zeigen Eingabe und Ergebnis wie bisher.
import { Check, Circle, CircleDot, Clock, ImageIcon, LoaderCircle, RefreshCw, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Markdown } from "@/components/notes/markdown";
import { ErrorBox } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import { graph } from "@/lib/graph";
import { toolSummary, type Background, type TaskNote } from "./api";
import { CodeBlock, DiffView, diffStat, Terminal } from "./code";
import s from "./Sitzungen.module.css";

const parse = <T,>(v: string | undefined): T | undefined => { if (!v) return undefined; try { return JSON.parse(v) as T; } catch { return undefined; } };
const base = (p?: string) => (p ? p.split(/[\\/]/).pop() || p : "");

/** Bilder als Vorschau; Antippen öffnet das Bild gross in einem neuen Tab */
export function ImageStrip({ urls, alt }: { urls: string[]; alt: string }) {
  if (!urls.length) return null;
  return (
    <div className={s.images}>
      {urls.map((u) => (
        <a key={u} className={s.image} href={u} target="_blank" rel="noopener noreferrer">
          {/* eslint-disable-next-line @next/next/no-img-element -- Bild vom eigenen Rechner über die Durchreiche */}
          <img src={u} alt={alt} loading="lazy" />
        </a>
      ))}
    </div>
  );
}

/** Status einer Hintergrundaufgabe: läuft (nur wenn noch etwas laufen kann), fertig, fehlgeschlagen, ohne Meldung */
export type BgState = "running" | "completed" | "failed" | "unknown";
export const bgState = (b: Background, canRun: boolean): BgState =>
  b.status === "completed" ? "completed" : b.status === "failed" || b.status === "killed" || b.status === "error" ? "failed" : canRun ? "running" : "unknown";

export function BgBadge({ state }: { state: BgState }) {
  const t = useTranslations("sessions");
  return (
    <span className={`${s.bgBadge} ${state === "failed" ? s.bgBad : state === "completed" ? s.bgOk : ""}`}>
      {state === "running" ? <LoaderCircle className={s.spin} aria-hidden="true" /> : state === "completed" ? <Check aria-hidden="true" /> : state === "failed" ? <X aria-hidden="true" /> : <Clock aria-hidden="true" />}
      {t(`background.${state}`)}
    </span>
  );
}

/** Zwischenstand bzw. Ausgabe einer Hintergrundaufgabe vom Rechner holen (Ende der Ausgabedatei) */
export function TaskOutput({ path, auto }: { path: string; auto?: boolean }) {
  const t = useTranslations("sessions");
  const f = useFormatters();
  const [data, setData] = useState<{ text: string; truncated: boolean; lastModifiedDateTime: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try { setData(await graph(path)); } catch (e) { setError(e); } finally { setLoading(false); }
  }, [path]);
  useEffect(() => { if (auto) void load(); }, [auto, load]);
  if (!data && !loading && !error && !auto) {
    return <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => void load()}>{t("background.output")}</button>;
  }
  return (
    <div className={s.codeBlock}>
      <div className={s.codeHead}>
        <span className={s.codeLang}>{data?.lastModifiedDateTime ? t("background.asOf", { time: f.relative(new Date(data.lastModifiedDateTime)) }) : t("background.output")}</span>
        <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("background.refresh")} title={t("background.refresh")} onClick={() => void load()} disabled={loading}>{loading ? <LoaderCircle className={s.spin} /> : <RefreshCw />}</button>
      </div>
      {error ? <ErrorBox error={error} /> : <pre className={`${s.codePre} ${s.term}`} dir="ltr"><code><span className={s.termOut}>{data ? `${data.truncated ? "…\n" : ""}${data.text || t("background.empty")}` : ""}</span></code></pre>}
    </div>
  );
}

/** Zeile "Hintergrundaufgabe fertig: …" (Meldung von Claude Code) */
export function TaskLine({ note }: { note: TaskNote }) {
  const t = useTranslations("sessions");
  const st = bgState({ taskId: note.taskId, status: note.status, summary: note.summary }, false);
  return (
    <div className={s.step}>
      {st === "completed" ? <Check className={s.ok} aria-hidden="true" /> : st === "failed" ? <X className={s.bad} aria-hidden="true" /> : <Clock className={s.warn} aria-hidden="true" />}
      <span>{t("background.note", { status: t(`background.words.${st}`) })}</span>
      {note.summary && <span className="ic-muted">· {note.summary}</span>}
    </div>
  );
}

interface Todo { content?: string; activeForm?: string; status?: string }

function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ul className={s.todos}>
      {todos.map((t, i) => (
        <li key={i} className={t.status === "completed" ? s.todoDone : t.status === "in_progress" ? s.todoActive : undefined}>
          {t.status === "completed" ? <Check className={s.ok} aria-hidden="true" /> : t.status === "in_progress" ? <CircleDot aria-hidden="true" /> : <Circle aria-hidden="true" />}
          <span>{t.status === "in_progress" && t.activeForm ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  );
}

export function ToolStep({ name, input, output, ok, done, sub, images = [], imageCount = 0, background, canRun = false, outputPath }: {
  name: string; input: Record<string, string>; output?: string; ok?: boolean; done: boolean; sub?: boolean; images?: string[]; imageCount?: number;
  /** Hintergrundaufgabe; canRun = es kann noch etwas laufen (Lauf aktiv oder Sitzung am Rechner offen); outputPath für den Zwischenstand */
  background?: Background; canRun?: boolean; outputPath?: (taskId: string) => string;
}) {
  const t = useTranslations("sessions");
  const Icon = ok === true ? Check : ok === false ? X : done ? Check : LoaderCircle;
  const cls = ok === true ? s.ok : ok === false ? s.bad : done ? s.ok : s.spin;
  let summary: ReactNode = toolSummary(input);
  let body: ReactNode = null;
  let open = false;
  const failed = ok === false && output ? <pre className={`${s.code} ${s.toolError}`} dir="ltr">{output}</pre> : null;

  switch (name) {
    case "Bash":
    case "PowerShell": {
      summary = input.description || toolSummary(input);
      body = input.command !== undefined ? <Terminal command={input.command} output={output} lang={name === "PowerShell" ? "ps" : "sh"} /> : null;
      break;
    }
    case "Edit": {
      if (input.old_string !== undefined && input.new_string !== undefined) {
        const st = diffStat(input.old_string, input.new_string);
        summary = <>{base(input.file_path)} <span className={s.diffStat}><b>+{st.add}</b> <i>−{st.del}</i></span></>;
        body = <>{<DiffView before={input.old_string} after={input.new_string} path={input.file_path} />}{failed}</>;
      }
      break;
    }
    case "MultiEdit": {
      const edits = parse<{ old_string?: string; new_string?: string }[]>(input.edits);
      if (edits?.length) {
        summary = <>{base(input.file_path)} <span className="ic-label">{t("tools.edits", { count: edits.length })}</span></>;
        body = <>{edits.map((e, i) => <DiffView key={i} before={e.old_string ?? ""} after={e.new_string ?? ""} path={input.file_path} />)}{failed}</>;
      }
      break;
    }
    case "Write": {
      if (input.content !== undefined) {
        summary = <>{base(input.file_path)} <span className="ic-label">{t("tools.lines", { count: input.content.split("\n").length })}</span></>;
        body = <>{<CodeBlock text={input.content} title={input.file_path} maxHeight={360} />}{failed}</>;
      }
      break;
    }
    case "Read": {
      summary = base(input.file_path) || summary;
      body = (
        <>
          {output && ok !== false ? <CodeBlock text={output} title={input.file_path} maxHeight={300} /> : failed}
          <ImageStrip urls={images} alt={base(input.file_path)} />
        </>
      );
      break;
    }
    case "TodoWrite": {
      const todos = parse<Todo[]>(input.todos);
      if (todos?.length) {
        const fertig = todos.filter((x) => x.status === "completed").length;
        summary = t("tools.todos", { done: fertig, total: todos.length });
        body = <TodoList todos={todos} />;
        open = true;
      }
      break;
    }
    case "Agent":
    case "Task": {
      summary = input.description || summary;
      body = (
        <>
          {input.prompt && <details className={s.reasoning}><summary>{t("tools.prompt")}</summary><p>{input.prompt}</p></details>}
          {output && <div className={s.answer}><Markdown src={output} /></div>}
        </>
      );
      break;
    }
  }

  if (!body) {
    body = (
      <>
        {Object.keys(input).length > 0 && <><span className="ic-label">{t("toolInput")}</span><pre className={s.code} dir="ltr">{Object.entries(input).map(([k, v]) => `${k}: ${v}`).join("\n")}</pre></>}
        {output !== undefined && output !== "" && <><span className="ic-label">{t("toolOutput")}</span><pre className={`${s.code} ${ok === false ? s.toolError : ""}`} dir="ltr">{output}</pre></>}
        <ImageStrip urls={images} alt={name} />
      </>
    );
  }

  // Hintergrund: Ergebnis des Starts ist nur "läuft im Hintergrund …" – stattdessen Status und Zwischenstand
  const bg = background ? bgState(background, canRun) : undefined;
  if (background && bg) {
    const cmd = input.command !== undefined && (name === "Bash" || name === "PowerShell") ? <Terminal command={input.command} lang={name === "PowerShell" ? "ps" : "sh"} /> : null;
    body = (
      <>
        {cmd ?? (input.prompt ? <details className={s.reasoning}><summary>{t("tools.prompt")}</summary><p>{input.prompt}</p></details> : null)}
        {background.summary && <span className="ic-muted">{background.summary}</span>}
        {outputPath && <TaskOutput path={outputPath(background.taskId)} />}
      </>
    );
  }

  return (
    <details className={s.tool} open={open || undefined}>
      <summary>
        <Icon className={bg === "running" ? s.spin : cls} aria-hidden="true" />
        <span className={s.toolName}>{name}</span>
        {sub && <span className="ic-label">{t("subagent")}</span>}
        {summary && <span className={s.toolSummary} dir="ltr">{summary}</span>}
        {bg && <BgBadge state={bg} />}
        {(images.length > 0 || imageCount > 0) && <ImageIcon className={s.toolImg} aria-label={t("tools.image")} />}
        {ok === false && <span className="ic-muted">· {t("toolFailed")}</span>}
        {ok === undefined && !done && <span className="ic-muted">· {t("toolRunning")}</span>}
      </summary>
      <div className={s.toolBody}>{body}</div>
    </details>
  );
}
