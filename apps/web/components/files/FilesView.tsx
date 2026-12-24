"use client";
// Dateien (OpenCloud über die Graph) nach dem Files-Entwurf: Orte + Bereiche links, Befehlsleiste,
// Brotkrumen, Liste/Kacheln mit Mehrfachauswahl, Detailspalte rechts, Hochladen per Ziehen, Papierkorb.
import {
  ArrowDownUp, ChevronDown, Clock, Download, Eye, Folder, FolderInput, FolderPlus, LayoutGrid, Link2, List, MoreHorizontal,
  Pencil, Plus, RotateCcw, Share2, Trash2, Upload, Users, X,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { ICONS } from "@/lib/apps";
import { openItemHref } from "@/lib/files-open";
import { useFormatters } from "@/lib/format";
import { GraphError, useGraph, type Page } from "@/lib/graph";
import type { Drive, DriveItem } from "@/lib/types";
import { createEmptyFile, uploadFile } from "@/lib/upload";
import { fileTile } from "@/lib/visual";
import { ConfirmDialog, Menu, MenuItem, useToast } from "@/components/ui/overlay";
import { EmptyState, ErrorState, FileTile, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { contentUrl, createFolder, createLink, deleteItem, driveBase, driveOf, enc, itemPath, moveItem, pathRef, purgeTrash, refreshFiles, relPath, renameItem, restoreTrash } from "./api";
import { DetailsPane } from "./DetailsPane";
import { MoveDialog, NameDialog, ShareDialog } from "./dialogs";
import { PreviewOverlay } from "./Preview";
import s from "./Files.module.css";

type View = "files" | "recent" | "shared" | "trash";
const VIEWS: View[] = ["files", "recent", "shared", "trash"];
type SortKey = "name" | "modified" | "size";
interface TrashItem { id: string; name: string; size?: number; deletedDateTime?: string | null; deletedFromLocation?: string | null; folder?: object }
interface UploadJob { id: number; name: string; sent: number; total: number; state: "run" | "done" | "error"; error?: string; ctrl: AbortController }

/** Sortierung und Ansicht (Liste/Kacheln) rechts über der Liste */
function ViewControls({ children }: { children: React.ReactNode }) {
  return <div className={s.viewControls}>{children}</div>;
}

const SPACE_COLORS = ["--tile-teal", "--tile-note", "--tile-sheet", "--tile-slide", "--tile-doc", "--tile-amber"];

export function FilesView() {
  const t = useTranslations("files");
  const tc = useTranslations("common");
  const f = useFormatters();
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();

  const drive = params.get("drive") || null;
  const folder = params.get("folder");
  const path = params.get("path");
  // unbekannte Ansicht (z. B. alte Links auf ?view=favorites) -> Meine Dateien
  const view = VIEWS.find((v) => v === params.get("view")) ?? "files";
  const previewId = params.get("preview");

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [layout, setLayout] = useState<"list" | "grid">("list");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "name", desc: false });
  const [dialog, setDialog] = useState<null | { kind: "newFolder" | "rename" | "move" | "delete" | "share" | "purge"; items: DriveItem[] }>(null);
  const [uploads, setUploads] = useState<UploadJob[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const newBtn = useRef<HTMLButtonElement>(null);
  const sortBtn = useRef<HTMLButtonElement>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  const me = useGraph<Drive>("/me/drive");
  const drives = useGraph<Page<Drive>>("/me/drives");
  const spaces = useMemo(() => (drives.data?.value ?? []).filter((d) => d.driveType === "documentLibrary" || d["@idiotencloud.driveType"] === "project"), [drives.data]);
  const currentDrive = drive ? (drives.data?.value ?? []).find((d) => d.id === drive) : me.data;
  const isMyDrive = !drive || drive === me.data?.id;

  const metaKey = view === "files" ? (folder ? itemPath(drive, folder) : path ? pathRef(drive, path) : `${driveBase(drive)}/root`) : null;
  const meta = useGraph<DriveItem>(metaKey);
  const listKey =
    view === "files" ? (metaKey ? `${metaKey}/children?$top=1000` : null)
      : view === "recent" ? "/me/drive/recent?$top=100"
        : view === "shared" ? "/me/drive/sharedWithMe"
          : null;
  const list = useGraph<Page<DriveItem>>(listKey);
  const trash = useGraph<Page<TrashItem>>(view === "trash" ? `${driveBase(drive)}/recycleBin/items` : null);

  const items = useMemo(() => {
    const v = [...(list.data?.value ?? [])];
    const dir = sort.desc ? -1 : 1;
    v.sort((a, b) => {
      const fa = !!(a.folder ?? a.remoteItem?.folder), fb = !!(b.folder ?? b.remoteItem?.folder);
      if (view === "files" && fa !== fb) return fa ? -1 : 1;
      if (sort.key === "size") return ((a.size ?? 0) - (b.size ?? 0)) * dir;
      if (sort.key === "modified") return String(a.lastModifiedDateTime ?? "").localeCompare(String(b.lastModifiedDateTime ?? "")) * dir;
      return a.name.localeCompare(b.name, f.locale, { numeric: true, sensitivity: "base" }) * dir;
    });
    return view === "recent" && sort.key === "name" && !sort.desc ? (list.data?.value ?? []) : v;
  }, [list.data, sort, view, f.locale]);

  const selectedItems = items.filter((i) => selected.has(i.id));
  const single = selectedItems.length === 1 ? selectedItems[0] : undefined;

  const selectParam = params.get("select");
  useEffect(() => setSelected(new Set(selectParam ? [selectParam] : [])), [drive, folder, path, view, selectParam]);

  const go = useCallback((q: Record<string, string | null | undefined>) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) u.set(k, v);
    router.push(`/files${u.toString() ? `?${u}` : ""}`);
  }, [router]);

  const parentId = meta.data?.id;

  // Neu aus dem App-Starter (?new=document|spreadsheet|presentation)
  const newParam = params.get("new");
  const handledNew = useRef(false);
  useEffect(() => {
    if (!newParam || handledNew.current || !me.data || !["document", "spreadsheet", "presentation"].includes(newParam)) return;
    handledNew.current = true;
    void createOffice(newParam as "document" | "spreadsheet" | "presentation", true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newParam, me.data]);

  async function createOffice(kind: "document" | "spreadsheet" | "presentation" | "note", fromLauncher = false) {
    if (kind === "note") return router.push("/notes?new=1");
    const ext = { document: "docx", spreadsheet: "xlsx", presentation: "pptx" }[kind];
    try {
      const it = await createEmptyFile(`${t(`newName.${kind}`)}.${ext}`, { driveId: drive ?? "me", parentId: fromLauncher ? undefined : parentId });
      await refreshFiles();
      router.push(openItemHref({ ...it, parentReference: { ...it.parentReference, driveId: it.parentReference?.driveId ?? drive ?? me.data?.id } }));
    } catch (e) {
      toast("error", (e as Error).message);
    }
  }

  async function startUploads(files: File[], destId = parentId) {
    if (!files.length) return;
    if (!destId) return toast("error", t("uploadNoTarget"));
    for (const file of files) {
      const job: UploadJob = { id: Date.now() + Math.random(), name: file.name, sent: 0, total: file.size, state: "run", ctrl: new AbortController() };
      setUploads((u) => [...u, job]);
      const upd = (p: Partial<UploadJob>) => setUploads((u) => u.map((j) => (j.id === job.id ? { ...j, ...p } : j)));
      try {
        await uploadFile(file, { driveId: drive ?? "me", parentId: destId, signal: job.ctrl.signal, onProgress: (sent, total) => upd({ sent, total }) });
        upd({ state: "done", sent: file.size });
      } catch (e) {
        upd({ state: "error", error: (e as Error).name === "AbortError" ? t("uploadCancelled") : (e as Error).message });
      }
    }
    await refreshFiles();
  }

  async function onMove(item: DriveItem, destId: string) {
    if (item.id === destId) return;
    try {
      await moveItem(driveOf(item, drive), item.id, destId);
      toast("success", t("moved", { name: item.name }));
      await refreshFiles();
    } catch (e) {
      toast("error", (e as Error).message);
    }
  }

  async function copyLink(item: DriveItem) {
    try {
      const p = await createLink(driveOf(item, drive), item.remoteItem?.id ?? item.id, "view");
      const url = p.link?.webUrl;
      if (!url) throw new Error(t("linkMissing"));
      await navigator.clipboard.writeText(url).catch(() => undefined);
      toast("success", t("linkCopied"));
    } catch (e) {
      toast("error", e instanceof GraphError ? e.message : String(e));
    }
  }

  // Ziehen: Elemente auf Ordner, Dateien von aussen in die Liste
  const onDragStartItem = (e: DragEvent, it: DriveItem) => {
    const ids = selected.has(it.id) ? [...selected] : [it.id];
    e.dataTransfer.setData("application/x-ic-items", JSON.stringify(ids));
    e.dataTransfer.effectAllowed = "move";
  };
  const dropOn = (destId: string) => ({
    onDragOver: (e: DragEvent) => {
      if (e.dataTransfer.types.includes("application/x-ic-items") || e.dataTransfer.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); setDropTarget(destId); }
    },
    onDragLeave: () => setDropTarget((d) => (d === destId ? null : d)),
    onDrop: async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDropTarget(null);
      setDragOver(false);
      const raw = e.dataTransfer.getData("application/x-ic-items");
      if (raw) {
        const ids = JSON.parse(raw) as string[];
        for (const id of ids) { const it = items.find((x) => x.id === id); if (it && id !== destId) await onMove(it, destId); }
      } else if (e.dataTransfer.files.length) await startUploads(Array.from(e.dataTransfer.files), destId);
    },
  });

  const toggle = (id: string, additive: boolean) => setSelected((cur) => {
    const n = new Set(additive ? cur : []);
    if (additive && cur.has(id)) n.delete(id); else n.add(id);
    return n;
  });

  const openItem = (it: DriveItem) => {
    const target = it.remoteItem ?? it;
    if (target.folder) return go({ drive: driveOf(it, drive) ?? undefined, folder: target.id });
    router.push(openItemHref({ ...it, parentReference: { ...it.parentReference, driveId: driveOf(it, drive) ?? me.data?.id } }));
  };

  const onRowKey = (e: KeyboardEvent, it: DriveItem) => {
    if (e.key === "Enter") { e.preventDefault(); openItem(it); }
    else if (e.key === " ") { e.preventDefault(); toggle(it.id, true); }
    else if (e.key === "Delete" && view === "files") setDialog({ kind: "delete", items: selected.has(it.id) ? selectedItems : [it] });
    else if (e.key === "F2" && view === "files") setDialog({ kind: "rename", items: [it] });
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const rows = Array.from((e.currentTarget.parentElement as HTMLElement).querySelectorAll<HTMLElement>("[data-row]"));
      const i = rows.indexOf(e.currentTarget as HTMLElement);
      rows[i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  };

  // Brotkrumen
  const crumbs = useMemo(() => {
    const rootName = isMyDrive ? t("places.myFiles") : (currentDrive?.name ?? t("places.myFiles"));
    const out: { label: string; path: string; id?: string }[] = [{ label: rootName, path: "/" }];
    if (view !== "files" || !meta.data || meta.data.root) return out;
    const parent = relPath(meta.data.parentReference?.path);
    let acc = "";
    for (const seg of parent.split("/").filter(Boolean)) { acc += `/${seg}`; out.push({ label: seg, path: acc }); }
    out.push({ label: meta.data.name, path: `${acc}/${meta.data.name}`, id: meta.data.id });
    return out;
  }, [view, meta.data, isMyDrive, currentDrive, t]);

  const title = view === "files" ? crumbs[crumbs.length - 1].label : t(`places.${view === "shared" ? "shared" : view}`);
  const busyList = view === "trash" ? trash : list;
  const quota = me.data?.quota;

  const places: { key: View; icon: string }[] = [
    { key: "files", icon: ICONS.files },
    { key: "recent", icon: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2" },
    { key: "shared", icon: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" },
    { key: "trash", icon: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" },
  ];

  const canWrite = view === "files";
  const previewItem = previewId ? items.find((i) => i.id === previewId) : undefined;

  return (
    <div className={s.wrap}>
      <nav className={`ic-pane ${s.nav}`} aria-label={t("locations")}>
        {places.map((p) => {
          const active = view === p.key && (p.key !== "files" || isMyDrive);
          return (
            <Link
              key={p.key}
              href={p.key === "files" ? "/files" : `/files?view=${p.key}`}
              className={`ic-navitem ${active ? "is-active" : ""} ${p.key === "files" && dropTarget === "root" ? "is-drop" : ""}`}
              aria-current={active ? "page" : undefined}
              {...(p.key === "files" && me.data?.root?.id ? dropOn(me.data.root.id) : {})}
            >
              <PathIcon d={p.icon} />
              <span>{t(`places.${p.key}`)}</span>
            </Link>
          );
        })}
        {spaces.length > 0 && <span className="ic-section-label" style={{ paddingTop: 16 }}>{t("spaces")}</span>}
        {spaces.map((d, i) => (
          <Link key={d.id} href={`/files?drive=${enc(d.id)}`} className={`ic-navitem ${drive === d.id ? "is-active" : ""}`} aria-current={drive === d.id ? "page" : undefined}>
            <span className={s.spaceTile} style={{ background: `hsl(var(${SPACE_COLORS[i % SPACE_COLORS.length]}))` }} aria-hidden="true">{(d.name ?? "?").slice(0, 2).toUpperCase()}</span>
            <span className="ic-ellipsis">{d.name}</span>
          </Link>
        ))}
        <div className={s.quota}>
          {quota && (quota.used ?? 0) >= 0 && (
            <>
              <div style={{ fontSize: 13 }}>
                {quota.total ? t("quota", { used: f.fileSize(quota.used), total: f.fileSize(quota.total) }) : t("quotaUsed", { used: f.fileSize(quota.used) })}
              </div>
              {quota.total ? (
                <div className={s.quotaBar} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(((quota.used ?? 0) / quota.total) * 100)}>
                  <div style={{ width: `${Math.min(100, ((quota.used ?? 0) / quota.total) * 100)}%`, background: (quota.used ?? 0) / quota.total > 0.85 ? "hsl(var(--danger))" : (quota.used ?? 0) / quota.total > 0.6 ? "hsl(var(--warning))" : "hsl(var(--success))" }} />
                </div>
              ) : <div className={s.quotaBar}><div style={{ width: "2%", background: "hsl(var(--success))" }} /></div>}
              <span className="ic-label">{t("quotaNote")}</span>
            </>
          )}
        </div>
      </nav>

      <main
        className={`${s.main} ${dragOver ? s.dragOver : ""}`}
        onDragOver={(e) => { if (canWrite && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragOver(true); } }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); }}
        onDrop={(e) => { if (!canWrite) return; e.preventDefault(); setDragOver(false); void startUploads(Array.from(e.dataTransfer.files)); }}
      >
        <div role="toolbar" aria-label={t("commands")} className={s.toolbar}>
          {canWrite && (
            <>
              <button ref={newBtn} type="button" className="ic-btn ic-btn-primary" aria-haspopup="menu" aria-expanded={newOpen} onClick={() => setNewOpen((v) => !v)}>
                <Plus size={14} />{t("cmd.new")}<ChevronDown size={14} />
              </button>
              <Menu anchor={newBtn} open={newOpen} onClose={() => setNewOpen(false)} label={t("cmd.new")}>
                <MenuItem icon={<FolderPlus />} onSelect={() => setDialog({ kind: "newFolder", items: [] })}>{t("cmd.newFolder")}</MenuItem>
                <div className="ic-menusep" />
                {(["document", "spreadsheet", "presentation", "note"] as const).map((k) => (
                  <MenuItem key={k} icon={<FileTile name={`x.${{ document: "docx", spreadsheet: "xlsx", presentation: "pptx", note: "md" }[k]}`} size={14} />} onSelect={() => createOffice(k)}>{t(`cmd.new_${k}`)}</MenuItem>
                ))}
              </Menu>
              <button type="button" className="ic-cmd" onClick={() => fileInput.current?.click()}><Upload />{t("cmd.upload")}</button>
              <input ref={fileInput} type="file" multiple hidden onChange={(e) => { void startUploads(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
            </>
          )}
          {view !== "trash" ? (
            <>
              <button type="button" className="ic-cmd" disabled={!single} onClick={() => single && setDialog({ kind: "share", items: [single] })}><Share2 />{t("cmd.share")}</button>
              <button type="button" className="ic-cmd" disabled={!single} onClick={() => single && copyLink(single)}><Link2 />{t("cmd.copyLink")}</button>
              {single && !(single.folder ?? single.remoteItem?.folder) ? (
                <a className="ic-cmd" href={contentUrl(single, drive)} download={single.name}><Download />{t("cmd.download")}</a>
              ) : (
                <button type="button" className="ic-cmd" disabled><Download />{t("cmd.download")}</button>
              )}
              {canWrite && (
                <>
                  <button type="button" className="ic-cmd" disabled={!selectedItems.length} onClick={() => setDialog({ kind: "delete", items: selectedItems })}><Trash2 />{t("cmd.delete")}</button>
                  <button ref={moreBtn} type="button" className="ic-iconbtn" aria-label={tc("moreActions")} aria-haspopup="menu" aria-expanded={moreOpen} disabled={!selectedItems.length} onClick={() => setMoreOpen((v) => !v)}><MoreHorizontal /></button>
                  <Menu anchor={moreBtn} open={moreOpen} onClose={() => setMoreOpen(false)} label={tc("moreActions")}>
                    <MenuItem icon={<Pencil />} disabled={!single} onSelect={() => single && setDialog({ kind: "rename", items: [single] })}>{t("cmd.rename")}</MenuItem>
                    <MenuItem icon={<FolderInput />} onSelect={() => setDialog({ kind: "move", items: selectedItems })}>{t("cmd.move")}</MenuItem>
                    {single && <MenuItem icon={<Eye />} onSelect={() => go({ drive, folder, path, preview: single.id })}>{t("preview")}</MenuItem>}
                  </Menu>
                </>
              )}
            </>
          ) : (
            <>
              <button type="button" className="ic-cmd" disabled={!selected.size} onClick={async () => {
                for (const id of selected) { try { await restoreTrash(drive, id); } catch (e) { toast("error", (e as Error).message); } }
                setSelected(new Set()); await trash.mutate(); await refreshFiles(); toast("success", t("restored"));
              }}><RotateCcw />{t("cmd.restore")}</button>
              <button type="button" className="ic-cmd" disabled={!selected.size} onClick={() => setDialog({ kind: "purge", items: (trash.data?.value ?? []).filter((x) => selected.has(x.id)) as unknown as DriveItem[] })}><Trash2 />{t("cmd.purge")}</button>
            </>
          )}
          <span style={{ flex: 1 }} />
          {selected.size > 0 && (
            <button type="button" className="ic-cmd" onClick={() => setSelected(new Set())} aria-label={t("clearSelection")}>
              <X />{tc("selected", { count: selected.size })}
            </button>
          )}
        </div>

        <label className={s.mobilePlaces}>
          <span className="ic-sr">{t("locations")}</span>
          <select
            className="ic-select"
            value={drive && !isMyDrive ? `drive:${drive}` : view}
            onChange={(e) => {
              const v = e.target.value;
              if (v.startsWith("drive:")) go({ drive: v.slice(6) });
              else go({ view: v === "files" ? null : v });
            }}
          >
            {places.map((p) => <option key={p.key} value={p.key}>{t(`places.${p.key}`)}</option>)}
            {spaces.map((d) => <option key={d.id} value={`drive:${d.id}`}>{d.name}</option>)}
          </select>
        </label>
        <div className={s.crumbs}>
          {view === "files" ? (
            <nav aria-label={t("breadcrumb")} className={s.crumbNav}>
              {crumbs.map((c, i) => {
                const last = i === crumbs.length - 1;
                const destId = i === 0 ? (drive ? currentDrive?.root?.id : me.data?.root?.id) : c.id;
                return (
                  <span key={c.path} className={s.crumb}>
                    {i > 0 && <span className="ic-muted ic-flip" aria-hidden="true">›</span>}
                    {last ? (
                      <h1 className={s.crumbCurrent}>{c.label}</h1>
                    ) : (
                      <Link
                        href={`/files?${new URLSearchParams({ ...(drive ? { drive } : {}), ...(c.path !== "/" ? { path: c.path } : {}) })}`}
                        className={`${s.crumbLink} ${destId && dropTarget === destId ? s.crumbDrop : ""}`}
                        {...(destId ? dropOn(destId) : {})}
                      >{c.label}</Link>
                    )}
                  </span>
                );
              })}
            </nav>
          ) : (
            <h1 className={s.crumbCurrent}>{title}</h1>
          )}
          {view !== "trash" && (
            <ViewControls>
              <button ref={sortBtn} type="button" className="ic-iconbtn" aria-label={tc("sort")} aria-haspopup="menu" aria-expanded={sortOpen} onClick={() => setSortOpen((v) => !v)}><ArrowDownUp /></button>
              <Menu anchor={sortBtn} open={sortOpen} onClose={() => setSortOpen(false)} align="end" label={tc("sort")}>
                {(["name", "modified", "size"] as SortKey[]).map((k) => (
                  <MenuItem key={k} onSelect={() => setSort((cur) => ({ key: k, desc: cur.key === k ? !cur.desc : k !== "name" }))}>
                    {t(`col.${k}`)}{sort.key === k ? (sort.desc ? " ↓" : " ↑") : ""}
                  </MenuItem>
                ))}
              </Menu>
              <div className="ic-seg" role="group" aria-label={t("layout")}>
                <button type="button" aria-pressed={layout === "list"} aria-label={t("layoutList")} onClick={() => setLayout("list")}><List size={14} /></button>
                <button type="button" aria-pressed={layout === "grid"} aria-label={t("layoutGrid")} onClick={() => setLayout("grid")}><LayoutGrid size={14} /></button>
              </div>
            </ViewControls>
          )}
        </div>

        <div className={s.listArea}>
          {busyList.error ? (
            <ErrorState error={busyList.error} onRetry={() => busyList.mutate()} />
          ) : !busyList.data ? (
            <SkeletonRows rows={7} />
          ) : view === "trash" ? (
            <TrashTable items={trash.data?.value ?? []} selected={selected} toggle={toggle} />
          ) : items.length === 0 ? (
            <EmptyState
              icon={view === "shared" ? <Users /> : view === "recent" ? <Clock /> : <Folder />}
              title={t(view === "shared" ? "emptyShared" : view === "recent" ? "emptyRecent" : "emptyFolder")}
              text={canWrite ? t("emptyFolderHint") : undefined}
            >
              {canWrite && <button type="button" className="ic-btn ic-btn-secondary" onClick={() => fileInput.current?.click()}><Upload />{t("cmd.upload")}</button>}
              {canWrite && <button type="button" className="ic-btn ic-btn-secondary" onClick={() => setDialog({ kind: "newFolder", items: [] })}><FolderPlus />{t("cmd.newFolder")}</button>}
            </EmptyState>
          ) : layout === "list" ? (
            <div className="ic-table-wrap">
              <table className={`ic-table ${s.table}`}>
                <thead>
                  <tr>
                    <th className={s.checkCol}>
                      <input
                        type="checkbox"
                        className={s.check}
                        aria-label={tc("selectAll")}
                        checked={selected.size > 0 && selected.size === items.length}
                        ref={(el) => { if (el) el.indeterminate = selected.size > 0 && selected.size < items.length; }}
                        onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())}
                      />
                    </th>
                    <SortTh label={t("col.name")} k="name" sort={sort} setSort={setSort} />
                    <SortTh label={t("col.modified")} k="modified" sort={sort} setSort={setSort} />
                    <th>{view === "shared" ? t("col.owner") : t("col.sharing")}</th>
                    <SortTh label={t("col.size")} k="size" sort={sort} setSort={setSort} end />
                  </tr>
                </thead>
                <tbody>
                  {items.map((it) => {
                    const target = it.remoteItem ?? it;
                    const isFolder = !!target.folder;
                    const sel = selected.has(it.id);
                    const by = it.lastModifiedBy?.user?.displayName;
                    const owner = target.createdBy?.user?.displayName ?? it.createdBy?.user?.displayName;
                    return (
                      <tr
                        key={it.id}
                        data-row
                        tabIndex={0}
                        aria-selected={sel}
                        className={`${s.row} ${isFolder && dropTarget === it.id ? s.rowDrop : ""}`}
                        draggable={canWrite}
                        onDragStart={(e) => onDragStartItem(e, it)}
                        {...(isFolder && canWrite ? dropOn(it.id) : {})}
                        onClick={(e) => { if ((e.target as HTMLElement).closest("a,input,button")) return; toggle(it.id, e.ctrlKey || e.metaKey); }}
                        onDoubleClick={() => openItem(it)}
                        onKeyDown={(e) => onRowKey(e, it)}
                      >
                        <td className={s.checkCol}><input type="checkbox" className={s.check} aria-label={t("selectItem", { name: it.name })} checked={sel} onChange={() => toggle(it.id, true)} /></td>
                        <td>
                          <a href={target.folder ? `/files?${new URLSearchParams({ ...(driveOf(it, drive) ? { drive: driveOf(it, drive)! } : {}), folder: target.id })}` : openItemHref({ ...it, parentReference: { ...it.parentReference, driveId: driveOf(it, drive) ?? me.data?.id } })} className={s.nameCell} onClick={(e) => { e.preventDefault(); openItem(it); }}>
                            <FileTile name={it.name} folder={isFolder} />
                            <span className="ic-ellipsis" style={{ fontWeight: 500 }}>{it.name}</span>
                          </a>
                        </td>
                        <td className="ic-muted" style={{ whiteSpace: "nowrap" }}>
                          {it.lastModifiedDateTime ? f.listDate(new Date(it.lastModifiedDateTime)) : ""}{by && view !== "files" ? <span className="ic-hide-sm">{` · ${by}`}</span> : ""}
                        </td>
                        <td className="ic-muted">{view === "shared" ? (owner ?? "") : it.shared || it.remoteItem ? t("sharingShared") : t("sharingPrivate")}</td>
                        <td className="ic-muted" style={{ textAlign: "end", whiteSpace: "nowrap" }}>
                          {isFolder ? (target.folder?.childCount ? tc("items", { count: target.folder.childCount }) : f.fileSize(it.size)) : f.fileSize(it.size)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className={s.grid}>
              {items.map((it) => {
                const target = it.remoteItem ?? it;
                const isFolder = !!target.folder;
                const sel = selected.has(it.id);
                const tile = fileTile(it.name, isFolder);
                return (
                  <div
                    key={it.id}
                    data-row
                    tabIndex={0}
                    role="button"
                    aria-pressed={sel}
                    className={`ic-card ${s.card} ${sel ? s.cardSel : ""} ${isFolder && dropTarget === it.id ? s.rowDrop : ""}`}
                    draggable={canWrite}
                    onDragStart={(e) => onDragStartItem(e, it)}
                    {...(isFolder && canWrite ? dropOn(it.id) : {})}
                    onClick={(e) => toggle(it.id, e.ctrlKey || e.metaKey || (e.target as HTMLElement).tagName === "INPUT")}
                    onDoubleClick={() => openItem(it)}
                    onKeyDown={(e) => onRowKey(e, it)}
                  >
                    <input type="checkbox" className={`${s.check} ${s.cardCheck}`} aria-label={t("selectItem", { name: it.name })} checked={sel} onChange={() => undefined} tabIndex={-1} />
                    <span className={s.cardThumb} style={{ background: isFolder ? "hsl(var(--tile-folder) / 0.12)" : `color-mix(in srgb, ${tile.color} 12%, transparent)` }}>
                      <FileTile name={it.name} folder={isFolder} size={44} />
                    </span>
                    <span className={`ic-ellipsis ${s.cardName}`}>{it.name}</span>
                    <span className="ic-label">{isFolder ? (target.folder?.childCount ? tc("items", { count: target.folder.childCount }) : f.fileSize(it.size)) : `${f.fileSize(it.size)} · ${it.lastModifiedDateTime ? f.listDate(new Date(it.lastModifiedDateTime)) : ""}`}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {dragOver && <div className={s.dropHint} aria-hidden="true"><Upload />{t("dropHere")}</div>}
      </main>

      {single && view !== "trash" && (
        <DetailsPane
          item={single}
          driveId={driveOf(single, drive)}
          onManage={() => setDialog({ kind: "share", items: [single] })}
          onPreview={() => go({ drive, folder, path, view: view === "files" ? null : view, preview: single.id })}
          onClose={() => setSelected(new Set())}
        />
      )}

      {uploads.length > 0 && (
        <div className={s.uploads} role="region" aria-label={t("uploads")}>
          <div className={s.uploadsHead}>
            <strong>{t("uploadsTitle", { done: uploads.filter((u) => u.state === "done").length, total: uploads.length })}</strong>
            <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("close")} onClick={() => { uploads.forEach((u) => u.state === "run" && u.ctrl.abort()); setUploads([]); }}><X /></button>
          </div>
          {uploads.map((u) => (
            <div key={u.id} className={s.upload}>
              <FileTile name={u.name} size={20} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="ic-ellipsis" style={{ fontSize: 13 }}>{u.name}</div>
                {u.state === "error" ? <div className="ic-label" style={{ color: "hsl(var(--danger))" }}>{u.error}</div> : (
                  <div className={s.progress} role="progressbar" aria-label={u.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={u.total ? Math.round((u.sent / u.total) * 100) : 0}>
                    <div style={{ width: `${u.total ? (u.sent / u.total) * 100 : u.state === "done" ? 100 : 0}%`, background: u.state === "done" ? "hsl(var(--success))" : "hsl(var(--primary))" }} />
                  </div>
                )}
              </div>
              <span className="ic-label" style={{ whiteSpace: "nowrap" }}>{u.state === "done" ? t("uploadDone") : u.state === "run" ? f.percent(u.total ? u.sent / u.total : 0) : ""}</span>
              {u.state === "run" && <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("cancel")} onClick={() => u.ctrl.abort()}><X /></button>}
            </div>
          ))}
        </div>
      )}

      {dialog?.kind === "newFolder" && (
        <NameDialog title={t("newFolderTitle")} label={t("folderName")} initial={t("defaultFolderName")} confirm={tc("create")} onClose={() => setDialog(null)} onSubmit={async (name) => {
          await createFolder(metaKey ?? `${driveBase(drive)}/root`, name);
          await refreshFiles();
        }} />
      )}
      {dialog?.kind === "rename" && (
        <NameDialog title={t("renameTitle")} label={t("nameLabel")} initial={dialog.items[0].name} selectStem confirm={tc("rename")} onClose={() => setDialog(null)} onSubmit={async (name) => {
          await renameItem(driveOf(dialog.items[0], drive), dialog.items[0].id, name);
          await refreshFiles();
        }} />
      )}
      {dialog?.kind === "move" && (
        <MoveDialog driveId={drive} items={dialog.items} onClose={() => setDialog(null)} onMove={async (destId) => { for (const it of dialog.items) await onMove(it, destId); setSelected(new Set()); }} />
      )}
      {dialog?.kind === "share" && <ShareDialog item={dialog.items[0]} driveId={driveOf(dialog.items[0], drive)} onClose={() => setDialog(null)} />}
      {dialog?.kind === "delete" && (
        <ConfirmDialog
          title={t("deleteTitle", { count: dialog.items.length, name: dialog.items[0]?.name ?? "" })}
          text={t("deleteText")}
          confirmLabel={tc("delete")}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            for (const it of dialog.items) { try { await deleteItem(driveOf(it, drive), it.id); } catch (e) { toast("error", (e as Error).message); } }
            setSelected(new Set());
            await refreshFiles();
            toast("success", t("deleted", { count: dialog.items.length }), { label: t("places.trash"), run: () => go({ view: "trash" }) });
          }}
        />
      )}
      {dialog?.kind === "purge" && (
        <ConfirmDialog
          title={t("purgeTitle", { count: dialog.items.length })}
          text={t("purgeText")}
          confirmLabel={t("cmd.purge")}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            for (const it of dialog.items) { try { await purgeTrash(drive, it.id); } catch (e) { toast("error", (e as Error).message); } }
            setSelected(new Set());
            await trash.mutate();
          }}
        />
      )}
      {previewId && (
        <PreviewOverlay
          itemId={previewId}
          driveId={drive}
          item={previewItem}
          onClose={() => go({ drive, folder, path, view: view === "files" ? null : view })}
        />
      )}
    </div>
  );
}

function SortTh({ label, k, sort, setSort, end }: { label: string; k: SortKey; sort: { key: SortKey; desc: boolean }; setSort: (s: { key: SortKey; desc: boolean }) => void; end?: boolean }) {
  const on = sort.key === k;
  return (
    <th aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"} style={end ? { textAlign: "end" } : undefined}>
      <button type="button" className={s.sortBtn} onClick={() => setSort({ key: k, desc: on ? !sort.desc : k !== "name" })}>
        {label}{on ? <span aria-hidden="true">{sort.desc ? " ↓" : " ↑"}</span> : null}
      </button>
    </th>
  );
}

function TrashTable({ items, selected, toggle }: { items: TrashItem[]; selected: Set<string>; toggle: (id: string, add: boolean) => void }) {
  const t = useTranslations("files");
  const f = useFormatters();
  if (!items.length) return <EmptyState icon={<Trash2 />} title={t("emptyTrash")} />;
  return (
    <div className="ic-table-wrap">
      <table className={`ic-table ${s.table} ${s.trashTable}`}>
        <thead>
          <tr>
            <th className={s.checkCol}><span className="ic-sr">{t("col.select")}</span></th>
            <th>{t("col.name")}</th>
            <th>{t("col.deletedFrom")}</th>
            <th>{t("col.deleted")}</th>
            <th style={{ textAlign: "end" }}>{t("col.size")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.id} aria-selected={selected.has(it.id)} className={s.row} onClick={(e) => { if ((e.target as HTMLElement).tagName !== "INPUT") toggle(it.id, e.ctrlKey || e.metaKey); }}>
              <td className={s.checkCol}><input type="checkbox" className={s.check} aria-label={t("selectItem", { name: it.name })} checked={selected.has(it.id)} onChange={() => toggle(it.id, true)} /></td>
              <td><span className={s.nameCell}><FileTile name={it.name} folder={!!it.folder} /><span className="ic-ellipsis" style={{ fontWeight: 500 }}>{it.name}</span></span></td>
              <td className="ic-muted ic-ellipsis">{it.deletedFromLocation ?? ""}</td>
              <td className="ic-muted">{it.deletedDateTime ? f.listDate(new Date(it.deletedDateTime)) : ""}</td>
              <td className="ic-muted" style={{ textAlign: "end" }}>{it.folder ? "" : f.fileSize(it.size)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

