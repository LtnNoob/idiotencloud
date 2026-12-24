"use client";
// Notizen nach dem Notes-Entwurf: Markdown-Dateien im Laufwerksordner "Notes".
// Notizbücher = Unterordner von Notes, Abschnitte = deren Unterordner, Seiten = .md-Dateien.
// Speichern automatisch (PUT …/content mit If-Match gegen Überschreiben fremder Änderungen).
import { ArrowLeft, Check, Eye, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSuiteSearch } from "@/components/shell/ShellContext";
import { EmptyState, ErrorState, PathIcon, Skeleton, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import { NameDialog } from "@/components/files/dialogs";
import { contentUrl, createFolder, deleteItem, enc, itemPath, renameItem } from "@/components/files/api";
import { ICONS } from "@/lib/apps";
import { useFormatters } from "@/lib/format";
import { graph, GraphError, useGraph, type Page } from "@/lib/graph";
import type { DriveItem } from "@/lib/types";
import { uploadFile } from "@/lib/upload";
import { Markdown, noteTitle, toggleTaskLine } from "./markdown";
import s from "./Notes.module.css";
import "./notes-global.css";

const ROOT = "/me/drive/root:/Notes:";
const NB_COLORS = ["--tile-note", "--tile-slide", "--tile-teal", "--tile-sheet", "--tile-doc", "--tile-amber"];
type SaveState = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";

export function NotesView() {
  const t = useTranslations("notes");
  const tc = useTranslations("common");
  const f = useFormatters();
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();

  const root = useGraph<DriveItem>(ROOT, { shouldRetryOnError: false, revalidateOnFocus: false });
  const [creatingRoot, setCreatingRoot] = useState(false);
  useEffect(() => {
    if (root.error instanceof GraphError && root.error.status === 404 && !creatingRoot) {
      setCreatingRoot(true);
      createFolder("/me/drive/root", "Notes").then(() => root.mutate()).catch(() => undefined);
    }
  }, [root, creatingRoot]);
  const rootId = root.data?.id;

  const [notebook, setNotebook] = useState<string | null>(null);
  const [section, setSection] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  useSuiteSearch(setQuery);

  const nbList = useGraph<Page<DriveItem>>(rootId ? `${itemPath(null, rootId)}/children?$top=500` : null);
  const notebooks = (nbList.data?.value ?? []).filter((x) => x.folder).sort((a, b) => a.name.localeCompare(b.name, f.locale));
  const nbId = notebook ?? rootId ?? null;
  const secList = useGraph<Page<DriveItem>>(notebook ? `${itemPath(null, notebook)}/children?$top=500` : null);
  const sections = (secList.data?.value ?? []).filter((x) => x.folder).sort((a, b) => a.name.localeCompare(b.name, f.locale));
  const folderId = section ?? nbId;
  const pageList = useGraph<Page<DriveItem>>(folderId ? `${itemPath(null, folderId)}/children?$top=1000` : null);
  const pages = useMemo(() => {
    const v = pageList.data?.value ?? [];
    return v.filter((x) => !x.folder && x.name.toLowerCase().endsWith(".md"))
      .filter((x) => !query || x.name.toLowerCase().includes(query.toLowerCase()))
      .sort((a, b) => String(b.lastModifiedDateTime ?? "").localeCompare(String(a.lastModifiedDateTime ?? "")));
  }, [pageList.data, query]);

  // Ausgewählte Seite (aus der Adresse oder per Klick)
  const itemParam = params.get("item");
  const driveParam = params.get("drive");
  const [pageId, setPageId] = useState<string | null>(itemParam);
  const [pageDrive, setPageDrive] = useState<string | null>(driveParam);
  useEffect(() => { if (itemParam) { setPageId(itemParam); setPageDrive(driveParam); } }, [itemParam, driveParam]);
  const meta = useGraph<DriveItem>(pageId ? itemPath(pageDrive, pageId) : null, { revalidateOnFocus: false });

  const [text, setText] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const etag = useRef<string | null>(null);
  const [state, setState] = useState<SaveState>("idle");
  const [mode, setMode] = useState<"view" | "edit">("view");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string | null>(null);

  const load = useCallback(async (it: DriveItem) => {
    setText(null);
    setLoadErr(null);
    try {
      const r = await fetch(contentUrl(it, pageDrive), { credentials: "same-origin", cache: "no-store" });
      if (!r.ok) throw new GraphError(r.status, `http${r.status}`, r.statusText);
      setText(await r.text());
      etag.current = it.eTag ?? r.headers.get("etag");
      setState("idle");
    } catch (e) {
      setLoadErr(e);
    }
  }, [pageDrive]);

  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (meta.data && loadedFor.current !== meta.data.id) {
      loadedFor.current = meta.data.id;
      void load(meta.data);
    }
  }, [meta.data, load]);

  const save = useCallback(async (body: string, force = false) => {
    if (!pageId) return;
    setState("saving");
    try {
      const it = await graph<DriveItem>(`${itemPath(pageDrive, pageId)}/content`, {
        method: "PUT",
        raw: new Blob([body], { type: "text/markdown" }),
        headers: { "content-type": "text/markdown; charset=utf-8", ...(etag.current && !force ? { "if-match": etag.current } : {}) },
      });
      etag.current = it?.eTag ?? null;
      pending.current = null;
      setState("saved");
      void pageList.mutate();
      void nbList.mutate();
      void secList.mutate();
    } catch (e) {
      setState(e instanceof GraphError && e.status === 412 ? "conflict" : "error");
    }
  }, [pageId, pageDrive, pageList, nbList, secList]);

  const flush = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (pending.current !== null) void save(pending.current);
  }, [save]);

  const change = (v: string) => {
    setText(v);
    pending.current = v;
    setState("dirty");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; if (pending.current !== null) void save(pending.current); }, 1200);
  };

  useEffect(() => () => flush(), [pageId, flush]);
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => { if (pending.current !== null) { flush(); e.preventDefault(); } };
    window.addEventListener("beforeunload", before);
    return () => window.removeEventListener("beforeunload", before);
  }, [flush]);

  // Lila Suite-Leiste wie im Entwurf
  useEffect(() => {
    document.documentElement.dataset.app = "notes";
    return () => { delete document.documentElement.dataset.app; };
  }, []);

  function open(it: DriveItem) {
    flush();
    setPageId(it.id);
    setPageDrive(null);
    setMode("view");
    router.replace(`/notes?item=${enc(it.id)}`, { scroll: false });
  }

  async function newPage() {
    if (!folderId) return;
    const title = t("untitled");
    try {
      const it = await uploadFile(new Blob([`# ${title}\n\n`], { type: "text/markdown" }), { driveId: "me", parentId: folderId, name: `${title}.md`, conflict: "rename" });
      await pageList.mutate(); await nbList.mutate(); await secList.mutate();
      open(it);
      setMode("edit");
    } catch (e) { toast("error", (e as Error).message); }
  }

  const newParam = params.get("new");
  const didNew = useRef(false);
  useEffect(() => {
    if (newParam && rootId && !didNew.current) { didNew.current = true; void newPage(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newParam, rootId]);

  // Notizbuch/Abschnitt der geöffneten Seite aus ihrem Pfad (Notes/<Buch>/<Abschnitt>/…) ableiten
  const placed = useRef<string | null>(null);
  useEffect(() => {
    const p = meta.data?.parentReference?.path;
    if (!p || placed.current === meta.data?.id) return;
    const segs = decodeURIComponent(p.split("root:")[1] ?? "").split("/").filter(Boolean);
    if (segs[0] !== "Notes") { placed.current = meta.data!.id; return; }
    if (!segs[1]) { placed.current = meta.data!.id; setNotebook(null); setSection(null); return; }
    const nb = notebooks.find((n) => n.name === segs[1]);
    if (!nb) return;
    if (notebook !== nb.id) { setNotebook(nb.id); setSection(null); }
    if (!segs[2]) { placed.current = meta.data!.id; return; }
    const sec = sections.find((x) => x.name === segs[2]);
    if (sec) { setSection(sec.id); placed.current = meta.data!.id; }
  }, [meta.data, notebooks, sections, notebook]);

  // Am Desktop gleich die neueste Seite zeigen (wie im Entwurf)
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current || pageId || newParam || !pages.length) return;
    if (!window.matchMedia("(min-width: 768px)").matches) return;
    autoOpened.current = true;
    open(pages[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, pageId, newParam]);

  const [dialog, setDialog] = useState<null | "notebook" | "section" | "rename" | "delete">(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  const page = meta.data;
  const title = text !== null ? noteTitle(text, page?.name.replace(/\.md$/i, "") ?? "") : (page?.name.replace(/\.md$/i, "") ?? "");
  const nbName = notebook ? notebooks.find((n) => n.id === notebook)?.name : null;
  const secName = section ? sections.find((x) => x.id === section)?.name : null;
  const location = ["Notes", nbName, secName].filter(Boolean).join(" › ");

  const statusText = { idle: t("synced"), saved: t("saved"), dirty: t("unsaved"), saving: t("saving"), error: t("saveFailed"), conflict: t("conflict") }[state];

  return (
    <div className={`${s.wrap} ${pageId ? s.hasPage : ""}`}>
      <div className={s.cols}>
        <nav className={s.books} aria-label={t("notebooks")}>
          <span className={s.label}>{t("notebooks")}</span>
          <button type="button" className={`${s.book} ${!notebook ? s.bookActive : ""}`} aria-current={!notebook ? "true" : undefined} onClick={() => { setNotebook(null); setSection(null); }}>
            <span className={s.bookMark} style={{ background: "hsl(var(--tile-note))" }} aria-hidden="true" />{t("allNotes")}
          </button>
          {notebooks.map((n, i) => (
            <button key={n.id} type="button" className={`${s.book} ${notebook === n.id ? s.bookActive : ""}`} aria-current={notebook === n.id ? "true" : undefined} onClick={() => { setNotebook(n.id); setSection(null); }}>
              <span className={s.bookMark} style={{ background: `hsl(var(${NB_COLORS[(i + 1) % NB_COLORS.length]}))` }} aria-hidden="true" /><span className="ic-ellipsis">{n.name}</span>
            </button>
          ))}
          <button type="button" className="ic-pane-link" disabled={!rootId} onClick={() => setDialog("notebook")}>{t("addNotebook")}</button>
          {notebook && (
            <>
              <span className={s.label} style={{ paddingTop: 16 }}>{t("sections")}</span>
              {sections.map((x, i) => (
                <button key={x.id} type="button" className={`${s.book} ${section === x.id ? s.bookActive : ""}`} onClick={() => setSection(section === x.id ? null : x.id)} aria-current={section === x.id ? "true" : undefined}>
                  <span className={s.secMark} style={{ background: `hsl(var(${NB_COLORS[(i + 3) % NB_COLORS.length]}))` }} aria-hidden="true" /><span className="ic-ellipsis">{x.name}</span>
                </button>
              ))}
              <button type="button" className="ic-pane-link" onClick={() => setDialog("section")}>{t("addSection")}</button>
            </>
          )}
        </nav>

        <nav className={s.pages} aria-label={t("pages")}>
          {/* Schmale Bildschirme: die Spalte der Notizbücher ist ausgeblendet, Notizbuch und Abschnitt kommen als Auswahl */}
          <div className={s.bookSelect}>
            <label className="ic-sr" htmlFor="note-book">{t("notebooks")}</label>
            <select id="note-book" className="ic-select" value={notebook ?? ""} disabled={!rootId} onChange={(e) => { setNotebook(e.target.value || null); setSection(null); }}>
              <option value="">{t("allNotes")}</option>
              {notebooks.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
            </select>
            <button type="button" className="ic-iconbtn" aria-label={t("addNotebook")} title={t("addNotebook")} disabled={!rootId} onClick={() => setDialog("notebook")}><Plus /></button>
            {notebook && sections.length > 0 && (
              <>
                <label className="ic-sr" htmlFor="note-section">{t("sections")}</label>
                <select id="note-section" className="ic-select" value={section ?? ""} onChange={(e) => setSection(e.target.value || null)}>
                  <option value="">{nbName}</option>
                  {sections.map((x) => <option key={x.id} value={x.id}>{`${nbName} › ${x.name}`}</option>)}
                </select>
              </>
            )}
          </div>
          <button type="button" className={s.newPage} onClick={newPage} disabled={!folderId}><Plus size={14} />{t("newPage")}</button>
          {root.error && !(root.error instanceof GraphError && root.error.status === 404) ? <ErrorState compact error={root.error} onRetry={() => root.mutate()} />
            : !root.data || (!pageList.data && !nbList.data) ? <SkeletonRows rows={5} />
              : pages.length === 0 ? <p className={s.noPages}>{query ? t("noMatch") : t("noPages")}</p>
                : pages.map((p) => (
                  <button key={p.id} type="button" className={`${s.page} ${pageId === p.id ? s.pageActive : ""}`} aria-current={pageId === p.id ? "true" : undefined} onClick={() => open(p)}>
                    <span className={`ic-ellipsis ${s.pageTitle}`}>{p.name.replace(/\.md$/i, "")}</span>
                    <span className="ic-label">{p.lastModifiedDateTime ? f.dateShort(new Date(p.lastModifiedDateTime)) : ""}</span>
                  </button>
                ))}
        </nav>

        <main className={s.editor}>
          {!pageId ? (
            <EmptyState icon={<PathIcon d={ICONS.notes} size={24} />} title={t("pickPage")} text={t("pickPageHint")}>
              <button type="button" className="ic-btn ic-btn-primary" onClick={newPage} disabled={!folderId}><Plus />{t("newPage")}</button>
            </EmptyState>
          ) : meta.error ? <ErrorState error={meta.error} onRetry={() => meta.mutate()} />
            : loadErr ? <ErrorState error={loadErr} onRetry={() => page && load(page)} />
              : (
                <article className={s.article}>
                  <div className={s.head}>
                    <button type="button" className={`ic-iconbtn ${s.back}`} aria-label={tc("back")} onClick={() => { flush(); setPageId(null); router.replace("/notes"); }}><ArrowLeft className="ic-flip" /></button>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <h1 className={s.title}>{text === null ? <Skeleton w="60%" h={30} /> : title}</h1>
                      <span className={s.meta}>
                        {page?.lastModifiedDateTime ? t("editedAt", { when: f.dateTime(new Date(page.lastModifiedDateTime)) }) : ""}
                      </span>
                    </div>
                    <button type="button" className="ic-btn ic-btn-secondary" onClick={() => { if (mode === "edit") flush(); setMode(mode === "edit" ? "view" : "edit"); }} aria-pressed={mode === "edit"}>
                      {mode === "edit" ? <><Eye />{t("view")}</> : <><Pencil />{t("edit")}</>}
                    </button>
                    <button ref={moreBtn} type="button" className="ic-iconbtn" aria-label={tc("moreActions")} aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((v) => !v)}><MoreHorizontal /></button>
                    <Menu anchor={moreBtn} open={moreOpen} onClose={() => setMoreOpen(false)} align="end" label={tc("moreActions")}>
                      <MenuItem icon={<Pencil />} onSelect={() => setDialog("rename")}>{t("renamePage")}</MenuItem>
                      <MenuItem icon={<Trash2 />} danger onSelect={() => setDialog("delete")}>{t("deletePage")}</MenuItem>
                    </Menu>
                  </div>
                  {state === "conflict" && (
                    <div className="ic-error-box" role="alert">
                      <span style={{ flex: 1 }}>{t("conflictText")}</span>
                      <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => page && (loadedFor.current = null, meta.mutate())}>{t("reload")}</button>
                      <button type="button" className="ic-btn ic-btn-danger ic-btn-sm" onClick={() => text !== null && save(text, true)}>{t("overwrite")}</button>
                    </div>
                  )}
                  {text === null ? <Skeleton h={240} /> : mode === "edit" ? (
                    <>
                      <label htmlFor="note-src" className="ic-sr">{t("source")}</label>
                      <textarea
                        id="note-src"
                        className={s.source}
                        value={text}
                        spellCheck
                        autoFocus
                        onChange={(e) => change(e.target.value)}
                        onBlur={flush}
                        onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); flush(); } if (e.key === "Escape") { flush(); setMode("view"); } }}
                      />
                    </>
                  ) : (
                    <div onDoubleClick={() => setMode("edit")}>
                      {text.trim() ? (
                        <Markdown src={text} className={s.md} skipFirstHeading onToggleTask={(line, done) => { const v = toggleTaskLine(text, line, done); change(v); }} />
                      ) : <p className="ic-muted">{t("emptyPage")}</p>}
                    </div>
                  )}
                </article>
              )}
        </main>
      </div>
      <footer className={s.footer}>
        <span className="ic-ellipsis">{t("storedAs", { path: `${t("myFiles")} › ${location}` })}</span>
        <span style={{ flex: 1 }} />
        <span role="status" aria-live="polite" className={state === "error" || state === "conflict" ? s.statusErr : undefined}>
          {state === "saved" || state === "idle" ? <Check size={12} aria-hidden="true" style={{ display: "inline", verticalAlign: "-1px", marginInlineEnd: 4 }} /> : null}{pageId ? statusText : ""}
        </span>
      </footer>

      {(dialog === "notebook" || dialog === "section") && (
        <NameDialog
          title={dialog === "notebook" ? t("newNotebook") : t("newSection")}
          label={tc("name")}
          initial={dialog === "notebook" ? t("defaultNotebook") : t("defaultSection")}
          confirm={tc("create")}
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            const parent = dialog === "notebook" ? rootId : notebook;
            if (!parent) return;
            const it = await createFolder(itemPath(null, parent), name);
            if (dialog === "notebook") { await nbList.mutate(); setNotebook(it.id); setSection(null); }
            else { await secList.mutate(); setSection(it.id); }
          }}
        />
      )}
      {dialog === "rename" && page && (
        <NameDialog title={t("renamePage")} label={tc("name")} initial={page.name.replace(/\.md$/i, "")} confirm={tc("rename")} onClose={() => setDialog(null)} onSubmit={async (name) => {
          await renameItem(pageDrive, page.id, name.toLowerCase().endsWith(".md") ? name : `${name}.md`);
          await Promise.all([meta.mutate(), pageList.mutate(), nbList.mutate(), secList.mutate()]);
        }} />
      )}
      {dialog === "delete" && page && (
        <ConfirmDialog title={t("deleteTitle", { name: title })} text={t("deleteText")} confirmLabel={tc("delete")} danger onClose={() => setDialog(null)} onConfirm={async () => {
          await deleteItem(pageDrive, page.id);
          setPageId(null);
          router.replace("/notes");
          await Promise.all([pageList.mutate(), nbList.mutate(), secList.mutate()]);
        }} />
      )}
    </div>
  );
}
