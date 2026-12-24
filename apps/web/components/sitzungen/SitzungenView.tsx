"use client";
// Meine Sitzungen: eigene Claude-Code-Sitzungen auf eigenen Rechnern fortsetzen (Begleiter, Graph /v1.0/me/companions).
// Rechner (online/offline) wählen, Sitzungen je Projekt, Verlauf, Antwort live mit einklappbaren Werkzeug-Schritten,
// Freigaben (einmal erlauben / ablehnen), Abbrechen, neue Sitzung in einem Projekt, Rechner koppeln und entfernen.
// Optik wie OpenCodeView; Claude Code läuft unverändert auf dem Rechner der Person mit ihrem eigenen Login.
import { AlertTriangle, ArrowLeft, Bell, Check, Copy, LoaderCircle, Minimize2, Paperclip, Pencil, Plus, Send, Square, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mutate } from "swr";
import { EmptyState, ErrorBox, ErrorState, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, Dialog } from "@/components/ui/overlay";
import { Markdown } from "@/components/notes/markdown";
import { ICONS } from "@/lib/apps";
import { useFormatters } from "@/lib/format";
import { graph, GraphError, revalidate, useGraph, type Page } from "@/lib/graph";
import {
  applyRunEvent, companionPath, imageUrl, kTokens, prepareImage, runEvents, taskOutputPath,
  type Attachment, type Background, type Decision, type Device, type History, type HistoryMessage, type KeysInfo, type Live, type LiveItem, type PairingCode, type PendingKey, type Permission, type PermissionMode, type Projects, type RunInfo, type TrustedKey,
} from "./api";
import { CodeBlock } from "./code";
import { closeNotifications, usePush } from "./push";
import { browserName, fingerprintOf, fingerprintOfKid, useBrowserKey, type BrowserKey } from "./sign";
import { frageHash, type Signatur } from "./signatur.mjs";
import { bgState, ImageStrip, TaskLine, TaskOutput, ToolStep } from "./tools";
import s from "./Sitzungen.module.css";

const MODES: PermissionMode[] = ["auto", "default", "acceptEdits", "plan"];
const MODE_KEY = "ic.sitzungen.modus";
/** gemerkter Freigabe-Modus (nur Bequemlichkeit je Browser; ohne Speicher "auto" wie am Rechner) */
const savedMode = (): PermissionMode => {
  try { const m = window.localStorage.getItem(MODE_KEY) as PermissionMode | null; return m && MODES.includes(m) ? m : "auto"; } catch { return "auto"; }
};
/** Modell und Denktiefe ("" = wie am Rechner eingestellt) */
const MODELS = ["", "opus", "sonnet", "haiku"] as const;
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"] as const;
const MODEL_KEY = "ic.sitzungen.modell";
const EFFORT_KEY = "ic.sitzungen.tiefe";
const load = (k: string, allowed: readonly string[]) => { try { const v = window.localStorage.getItem(k) ?? ""; return allowed.includes(v) ? v : ""; } catch { return ""; } };
const store = (k: string, v: string) => { try { window.localStorage.setItem(k, v); } catch { /* ohne Speicher */ } };
const MAX_ATTACH = 4;
/** Kennung aus der Adresse (?s=…): nur Zeichen, die keinen Pfad bilden können */
const ID_OK = /^[A-Za-z0-9._~-]{1,128}$/;
/** Verlauf: so viele neueste Nachrichten (ohne Angabe die Voreinstellung des Begleiters, 400) */
const historyPath = (devId: string, projectId: string, sessionId: string, top?: number) =>
  `${companionPath(devId)}/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/messages${top ? `?top=${top}` : ""}`;
const PER_PROJECT = 8;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ended = (st?: string) => st === "done" || st === "error" || st === "cancelled";

interface Selection { projectId: string; sessionId: string | null }

/**
 * Stand dieses Browsers auf dem gewählten Rechner (Ende-zu-Ende-Bestätigung): der Rechner führt nur aus, was ein dort
 * bestätigter Browser unterschrieben hat. ok = bestätigt · pending = wartet auf Freigabe · unknown = unbekannt ·
 * off = Pflicht am Rechner abgeschaltet · legacy = Begleiter vor 1.1 · unsupported = dieser Browser kann keinen Schlüssel halten
 */
type Trust = "loading" | "unsupported" | "legacy" | "off" | "ok" | "pending" | "unknown";
/** Unterschrift für einen Befehl an den gewählten Rechner ({} ohne Schlüssel: der Rechner lehnt dann verständlich ab) */
type Sign = (op: string, c: Record<string, unknown>, zusatz?: { frage?: string }) => Promise<{ sig?: Signatur }>;

export function SitzungenView() {
  const t = useTranslations("sessions");
  const tc = useTranslations("common");
  const f = useFormatters();
  const [pairOpen, setPairOpen] = useState(false);
  const devices = useGraph<Page<Device>>("/me/companions", { refreshInterval: pairOpen ? 3000 : 15000 });
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const device = devices.data?.value.find((d) => d.id === deviceId);
  const base = device ? companionPath(device.id) : null;
  const projects = useGraph<Projects>(device?.online ? `${base}/projects` : null, { revalidateOnFocus: false });
  const runs = useGraph<Page<RunInfo>>(device?.online ? `${base}/runs` : null, { revalidateOnFocus: false });
  // Schlüssel dieses Browsers und die auf dem Rechner bestätigten Browser (regelmässig: eine Freigabe soll von selbst ankommen)
  const bk = useBrowserKey();
  const keys = useGraph<KeysInfo>(device?.online ? `${base}/keys` : null, { refreshInterval: 15000 });
  const trust: Trust = bk.unsupported ? "unsupported" : !bk.key || !keys.data ? "loading"
    : !keys.data.supported ? "legacy"
      : keys.data.value.some((k) => k.kid === bk.key!.kid) ? "ok"
        : !keys.data.required ? "off"
          : keys.data.pending.some((p) => p.kid === bk.key!.kid) ? "pending" : "unknown";
  const deviceIdNow = device?.id;
  const sign: Sign = useCallback(async (op, c, zusatz) => {
    if (!deviceIdNow || !bk.key) return {};
    return { sig: await bk.key.sign(deviceIdNow, op, c, zusatz) };
  }, [deviceIdNow, bk.key]);
  const [sel, setSel] = useState<Selection | null>(null);
  const [top, setTop] = useState<number | undefined>(undefined);
  const topRef = useRef<number | undefined>(undefined);
  topRef.current = top;
  const historyKey = device?.online && sel?.sessionId ? historyPath(device.id, sel.projectId, sel.sessionId, top) : null;
  // beim Nachladen älterer Nachrichten bleibt der bisherige Verlauf stehen, bis der längere da ist
  // (nur dann: beim Wechsel der Sitzung ist top leer, dort darf kein fremder Verlauf stehen bleiben)
  const history = useGraph<History>(historyKey, { revalidateOnFocus: false, keepPreviousData: top !== undefined });
  /** beim Nachladen älterer Nachrichten nicht ans Ende springen */
  const keepScroll = useRef(false);
  const [model, setModelState] = useState("");
  const [effort, setEffortState] = useState("");
  useEffect(() => { setModelState(load(MODEL_KEY, MODELS)); setEffortState(load(EFFORT_KEY, EFFORTS)); }, []);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachError, setAttachError] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  /** zuletzt gemeldete Grösse des Kontextfensters (kommt mit dem Ende eines Laufs) */
  const [contextWindow, setContextWindow] = useState<number | undefined>(undefined);
  const [live, setLive] = useState<Live | null>(null);
  const [mode, setModeState] = useState<PermissionMode>("auto");
  useEffect(() => { setModeState(savedMode()); }, []);
  const setMode = (m: PermissionMode) => { setModeState(m); try { window.localStorage.setItem(MODE_KEY, m); } catch { /* ohne Speicher */ } };
  const [text, setText] = useState("");
  /** nachgeschobene Nachrichten: gehen raus, sobald der laufende Zug sauber fertig ist */
  const [queued, setQueued] = useState<string[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<Device | null>(null);
  const abort = useRef<AbortController | null>(null);
  const threadEnd = useRef<HTMLDivElement | null>(null);
  /** schon zu Ende verfolgte Läufe (die Liste der Läufe kann kurz veraltet sein) */
  const finished = useRef(new Set<string>());
  const busy = !!live && !ended(live.state);

  // Rechner und Sitzung aus der Adresse (?d=…&p=…&s=…), sonst der erste Rechner, der online ist. Die Adresse wird beim
  // Laden gemerkt: der Abgleich darunter schreibt sie neu, und das darf erst geschehen, wenn die Rechner geladen sind
  // (sonst gehen d/p/s verloren und ein geteilter Link oder Neuladen öffnet keine Sitzung).
  const urlOnLoad = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    if (!urlOnLoad.current) urlOnLoad.current = new URLSearchParams(window.location.search);
    const list = devices.data?.value;
    if (!list) return;
    if (deviceId && list.some((d) => d.id === deviceId)) return;
    const q = urlOnLoad.current;
    const fromUrl = list.find((d) => d.id === q.get("d"));
    const pick = fromUrl ?? list.find((d) => d.online) ?? list[0];
    setDeviceId(pick?.id ?? null);
    if (fromUrl && q.get("p")) setSel({ projectId: q.get("p")!, sessionId: ID_OK.test(q.get("s") ?? "") ? q.get("s") : null });
  }, [devices.data, deviceId]);
  useEffect(() => {
    if (!devices.data) return;
    const u = new URL(window.location.href);
    for (const [k, v] of [["d", deviceId], ["p", sel?.projectId], ["s", sel?.sessionId]] as const) if (v) u.searchParams.set(k, v); else u.searchParams.delete(k);
    window.history.replaceState(null, "", u);
  }, [deviceId, sel, devices.data]);
  useEffect(() => {
    if (keepScroll.current) { keepScroll.current = false; return; }
    threadEnd.current?.scrollIntoView({ block: "end" });
  }, [history.data, live]);
  useEffect(() => { if (live?.contextWindow) setContextWindow(live.contextWindow); }, [live?.contextWindow]);
  // Meldungen zur offenen Sitzung schliessen, solange man sie ansieht
  useEffect(() => {
    const id = sel?.sessionId;
    if (!id) return;
    const close = () => { if (document.visibilityState === "visible") void closeNotifications(id); };
    close();
    document.addEventListener("visibilitychange", close);
    return () => document.removeEventListener("visibilitychange", close);
  }, [sel?.sessionId, live?.permissions.length, live?.state]);
  useEffect(() => () => abort.current?.abort(), []);

  /** Ereignisse eines Laufs verfolgen (mit Wiederanschluss ab der letzten Nummer); danach Verlauf auffrischen. */
  const follow = useCallback(async (devId: string, run: Pick<RunInfo, "id" | "projectId" | "sessionId">, userText?: string, userImages?: string[]) => {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    let l: Live = { runId: run.id, sessionId: run.sessionId, projectId: run.projectId, state: "starting", items: userText ? [{ kind: "user", key: "user", text: userText, images: userImages }] : [], permissions: [], lastSeq: 0 };
    setLive(l);
    let tries = 0;
    while (!ac.signal.aborted && !ended(l.state)) {
      try {
        await runEvents(devId, run.id, l.lastSeq, (ev, d, seq) => { l = applyRunEvent(l, ev, d, seq); setLive(l); }, ac.signal);
        if (ended(l.state)) break;
      } catch (e) {
        if (ac.signal.aborted) return;
        if (e instanceof GraphError && e.status === 404) { l = { ...l, state: "error" }; setLive(l); break; }
        if (tries > 8) { setError(e); break; }
      }
      tries++;
      await sleep(Math.min(1000 * tries, 8000));
    }
    if (ac.signal.aborted) return;
    if (ended(l.state)) finished.current.add(run.id);
    // nicht sauber fertig (Fehler/Abbruch): Warteschlange anhalten, nichts ungefragt hinterherschicken
    if (l.state !== "done") setQueuePaused(true);
    void revalidate(`${companionPath(devId)}/runs`);
    void revalidate(`${companionPath(devId)}/projects`);
    if (l.state === "done" && l.sessionId) {
      // frischen Verlauf holen und erst dann die Live-Ansicht ersetzen (kein Flackern)
      const key = historyPath(devId, l.projectId, l.sessionId, topRef.current);
      try {
        const data = await graph<History>(key);
        await mutate(key, data, { revalidate: false });
        setSel((x) => (x && x.projectId === l.projectId ? { ...x, sessionId: l.sessionId } : x));
        setLive((cur) => (cur?.runId === l.runId ? null : cur));
      } catch { /* Verlauf bleibt live sichtbar */ }
    } else if (l.sessionId) {
      setSel((x) => (x && x.projectId === l.projectId && !x.sessionId ? { ...x, sessionId: l.sessionId } : x));
    }
  }, []);

  // Wiederanschluss: läuft für die gewählte Sitzung schon etwas (z. B. nach Neuladen), dem Lauf folgen
  useEffect(() => {
    if (!device || !sel?.sessionId || busy) return;
    const r = runs.data?.value.find((x) => x.sessionId === sel.sessionId && !ended(x.state) && !finished.current.has(x.id));
    if (r && live?.runId !== r.id) void follow(device.id, r);
  }, [runs.data, sel?.sessionId, device, busy, live?.runId, follow]);

  /** Gehört der laufende Lauf zu dieser Auswahl? Dann wird nur die Ansicht gewechselt, der Lauf geht weiter (Handy: Zurück und wieder hinein). */
  const isLive = (x: Selection | null) => !!x && !!live && live.projectId === x.projectId && (live.sessionId === x.sessionId || (!x.sessionId && !live.sessionId));
  const choose = (x: Selection) => {
    if (busy && !isLive(x)) return;
    if (!isLive(x)) { abort.current?.abort(); setLive(null); setQueued([]); setQueuePaused(false); setAttachments([]); }
    if (x.sessionId !== sel?.sessionId) { setTop(undefined); setRenaming(null); setContextWindow(undefined); }
    setError(null);
    setSel(x);
  };

  const startRun = useCallback(async (msg: string, imgs: Attachment[] = []): Promise<boolean> => {
    if (!msg || !device || !sel) return false;
    setError(null);
    try {
      const images = imgs.map((a) => ({ mediaType: a.mediaType, data: a.data }));
      // unterschrieben wird genau das, was der Rechner ausführen soll: Projekt, Sitzung, Nachricht, Modus, Modell, Bilder
      const sig = await sign("start", { projectId: sel.projectId, sessionId: sel.sessionId ?? undefined, text: msg, permissionMode: mode, model, effort, images });
      const run = await graph<RunInfo>(`${companionPath(device.id)}/runs`, {
        method: "POST",
        body: {
          projectId: sel.projectId, sessionId: sel.sessionId ?? undefined, permissionMode: mode,
          message: { text: msg, ...(images.length ? { images } : {}) },
          ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...sig,
        },
      });
      if (historyKey) void revalidate(historyKey);
      void follow(device.id, run, msg, imgs.map((a) => a.preview));
      return true;
    } catch (e) { setError(e); return false; }
  }, [device, sel, mode, model, effort, historyKey, follow, sign]);

  /** Senden; arbeitet Claude Code gerade, wird die Nachricht nachgeschoben (Warteschlange, ohne Bilder). */
  const send = useCallback(async () => {
    const msg = text.trim() || (attachments.length ? t("imageOnly") : "");
    if (!msg || !device || !sel) return;
    if (busy) { if (attachments.length) return; setQueued((q) => [...q, msg]); setText(""); return; }
    setQueuePaused(false);
    if (await startRun(msg, attachments)) { setText(""); setAttachments([]); }
  }, [text, busy, device, sel, startRun, attachments, t]);

  /** Bilder anhängen (Auswahl, Einfügen); verkleinert im Browser */
  const addFiles = useCallback(async (files: FileList | File[]) => {
    const list = [...files].filter((x) => x.type.startsWith("image/")).slice(0, MAX_ATTACH);
    setAttachError(false);
    for (const file of list) {
      try {
        const a = await prepareImage(file);
        setAttachments((cur) => (cur.length >= MAX_ATTACH ? cur : [...cur, a]));
      } catch { setAttachError(true); }
    }
  }, []);

  /** Kontext zusammenfassen (wie /compact am Rechner) */
  const compact = useCallback(() => { if (!busy && sel?.sessionId) void startRun("/compact"); }, [busy, sel?.sessionId, startRun]);

  const saveTitle = useCallback(async () => {
    const v = renaming?.trim();
    setRenaming(null);
    if (!v || !device || !sel?.sessionId) return;
    try {
      const sig = await sign("rename", { projectId: sel.projectId, sessionId: sel.sessionId, title: v });
      await graph(`${companionPath(device.id)}/projects/${encodeURIComponent(sel.projectId)}/sessions/${encodeURIComponent(sel.sessionId)}`, { method: "PATCH", body: { title: v, ...sig } });
      void revalidate(`${companionPath(device.id)}/projects`);
    } catch (e) { setError(e); }
  }, [renaming, device, sel, sign]);

  /** Warteschlange als eine Nachricht schicken (automatisch nach sauberem Ende oder per Knopf) */
  const sendQueue = useCallback(async () => {
    if (busy || !queued.length) return;
    const msg = queued.join("\n\n");
    setQueued([]);
    setQueuePaused(false);
    if (!(await startRun(msg))) setQueued((q) => [msg, ...q]);
  }, [busy, queued, startRun]);
  // erst wenn die neue Sitzungs-ID bekannt ist (neue Sitzung) und der Zug sauber fertig ist
  useEffect(() => {
    if (!busy && queued.length && !queuePaused && sel?.sessionId && device?.online) void sendQueue();
  }, [busy, queued.length, queuePaused, sel?.sessionId, device?.online, sendQueue]);

  const stop = useCallback(async () => {
    if (!device || !live) return;
    try { await graph(`${companionPath(device.id)}/runs/${live.runId}/cancel`, { method: "POST", body: await sign("cancel", { runId: live.runId }) }); } catch (e) { setError(e); }
  }, [device, live, sign]);

  const answer = useCallback(async (pid: string, decision: Decision, extra?: { answers?: Record<string, string>; message?: string }) => {
    if (!device || !live) return;
    const perm = live.permissions.find((p) => p.id === pid);
    if (!perm) return;
    const runId = live.runId;
    setLive((l) => (l ? { ...l, permissions: l.permissions.filter((p) => p.id !== pid) } : l));
    try {
      // die Unterschrift bindet die Antwort an genau diese Frage: ihre ID und den Hash dessen, was hier angezeigt wurde
      const sig = await sign("permission", { runId, permissionId: pid, decision, answers: extra?.answers, message: extra?.message }, { frage: await frageHash(perm.raw) });
      await graph(`${companionPath(device.id)}/runs/${runId}/permissions/${pid}`, { method: "POST", body: { decision, ...extra, ...sig } });
    } catch (e) {
      setError(e);
      // vom Rechner abgelehnt (z. B. Browser nicht bestätigt): die Frage ist dort noch offen, also wieder zeigen
      if (!(e instanceof GraphError && e.status === 404)) setLive((l) => (l && l.runId === runId && !ended(l.state) && !l.permissions.some((p) => p.id === pid) ? { ...l, permissions: [...l.permissions, perm] } : l));
    }
  }, [device, live, sign]);

  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (projects.data?.value ?? []).map((p) => ({
      ...p,
      sessions: p.sessions.filter((x) => !q || p.name.toLowerCase().includes(q) || x.title.toLowerCase().includes(q) || (x.firstPrompt ?? "").toLowerCase().includes(q)),
    })).filter((p) => !q || p.sessions.length || p.name.toLowerCase().includes(q));
  }, [projects.data, filter]);

  const project = projects.data?.value.find((p) => p.id === sel?.projectId);
  const session = project?.sessions.find((x) => x.id === sel?.sessionId);
  const activeIds = new Set((runs.data?.value ?? []).filter((r) => !ended(r.state)).map((r) => r.sessionId));
  const claudeMissing = projects.data?.claude && !projects.data.claude.available;
  const outPath = device && sel?.sessionId ? (tid: string) => taskOutputPath(device.id, sel.projectId, sel.sessionId!, tid) : undefined;
  // laufende Hintergrundaufgaben dieser Sitzung (Verlauf + Live; nur solange noch etwas laufen kann)
  const canRun = busy || !!session?.openOnComputer;
  const bgTasks: { name: string; input: Record<string, string>; background: Background }[] = [];
  if (canRun) {
    const seen = new Set<string>();
    const add = (name: string, input: Record<string, string>, b?: Background) => {
      if (!b || seen.has(b.taskId)) return;
      seen.add(b.taskId);
      if (bgState(b, true) === "running") bgTasks.push({ name, input, background: b });
    };
    for (const it of live?.items ?? []) if (it.kind === "tool") add(it.name, it.input, it.background);
    // ältere Aufgaben ohne Meldung (z. B. abgebrochen) sollen die Leiste nicht für immer füllen: nur die letzten 12 h
    const seit = Date.now() - 12 * 3600_000;
    for (const m of [...(history.data?.value ?? [])].reverse()) {
      if (!m.time || Date.parse(m.time) < seit) continue;
      for (const p of m.parts) if (p.type === "tool") add(p.name, p.input, p.background);
    }
  }

  if (devices.error) return <div className={s.page}><main className={s.main}><ErrorState error={devices.error} onRetry={() => devices.mutate()} /></main></div>;

  const noDevices = devices.data && devices.data.value.length === 0;
  const title = sel ? (sel.sessionId ? session?.title || t("untitled") : t("newIn", { project: project?.name ?? "" })) : t("title");

  return (
    <div className={`${s.page} ${sel ? s.hasSel : ""}`}>
      <section className={s.side} aria-label={t("projects")}>
        <label className={s.field}>
          <span>{t("device")}</span>
          <select className="ic-select" value={deviceId ?? ""} onChange={(e) => { if (!busy) { setDeviceId(e.target.value || null); setSel(null); setLive(null); } }} disabled={busy || !devices.data?.value.length}>
            {/* ohne gekoppelten Rechner nicht leer, sondern mit Hinweis */}
            {devices.data && devices.data.value.length === 0 && <option value="">{t("noDevices.title")}</option>}
            {devices.data?.value.map((d) => <option key={d.id} value={d.id}>{`${d.displayName} · ${d.online ? t("online") : t("offline")}`}</option>)}
          </select>
        </label>
        {device && (
          <div className={s.deviceState}>
            <span className={s.dot} style={{ background: `hsl(var(${device.online ? "--success" : "--muted-foreground"}))` }} aria-hidden="true" />
            <span>{device.online ? t("online") : t("offline")}</span>
            {projects.data?.claude?.version && <span>· {t("claudeVersion", { version: projects.data.claude.version })}</span>}
          </div>
        )}
        <PushToggle />
        {device?.online && (
          <label className={s.field}>
            <span className="ic-sr">{t("search")}</span>
            <input className="ic-input" type="search" placeholder={t("search")} value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        )}
        {projects.isLoading && <SkeletonRows rows={4} />}
        {projects.error && <ErrorBox error={projects.error} />}
        {device?.online && projects.data && projects.data.value.length === 0 && <span className="ic-muted">{t("noProjects")}</span>}
        {groups.map((p) => {
          const all = expanded[p.id] || filter.trim();
          const shown = all ? p.sessions : p.sessions.slice(0, PER_PROJECT);
          return (
            <div key={p.id} className={s.group}>
              <div className={s.groupHead} title={p.path}>
                <span className={`ic-ellipsis ${s.groupLabel}`}>{p.name}</span>
                <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("newIn", { project: p.name })} title={t("newIn", { project: p.name })} onClick={() => choose({ projectId: p.id, sessionId: null })} disabled={busy}><Plus /></button>
              </div>
              {shown.map((x) => {
                const active = sel?.projectId === p.id && sel.sessionId === x.id;
                return (
                  <button key={x.id} type="button" className={`${s.session} ${active ? s.sessionActive : ""}`} onClick={() => choose({ projectId: p.id, sessionId: x.id })} aria-current={active ? "true" : undefined} disabled={busy && !active && !isLive({ projectId: p.id, sessionId: x.id })}>
                    <span className={`ic-ellipsis ${s.sessionTitle}`}>{x.title || t("untitled")}</span>
                    <span className={s.sessionMeta}>
                      <span className="ic-label">{f.listDate(new Date(x.lastModifiedDateTime))}</span>
                      {activeIds.has(x.id) && <span className={s.badge}>{t("running")}</span>}
                      {!activeIds.has(x.id) && x.openOnComputer && <span className={s.badgeWarn} title={t("openOnComputerHint")}>{t("openOnComputer")}</span>}
                    </span>
                  </button>
                );
              })}
              {!all && p.sessions.length > PER_PROJECT && (
                <button type="button" className={s.more} onClick={() => setExpanded((e) => ({ ...e, [p.id]: true }))}>{t("showAll", { count: p.sessions.length })}</button>
              )}
            </div>
          );
        })}
      </section>

      <main className={s.main}>
        <div role="toolbar" aria-label={t("title")} className={s.toolbar}>
          {/* Handy: zurück zur Liste; ein laufender Lauf läuft weiter, nur die Ansicht wechselt */}
          {sel && <button type="button" className={`ic-iconbtn ${s.back}`} aria-label={tc("back")} onClick={() => setSel(null)}><ArrowLeft className="ic-flip" /></button>}
          <div className={s.title}>
            {renaming !== null ? (
              <form className={s.rename} onSubmit={(e) => { e.preventDefault(); void saveTitle(); }}>
                <input className="ic-input" autoFocus maxLength={200} aria-label={t("rename")} value={renaming} onChange={(e) => setRenaming(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setRenaming(null); }} />
                <button type="submit" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("save")}><Check /></button>
                <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("cancel")} onClick={() => setRenaming(null)}><X /></button>
              </form>
            ) : (
              <div className={s.titleRow}>
                <h1 className={`ic-ellipsis ${s.titleText}`}>{title}</h1>
                {sel?.sessionId && session && !busy && (
                  <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("rename")} title={t("rename")} onClick={() => setRenaming(session.title)}><Pencil /></button>
                )}
              </div>
            )}
            {project && <span className={`ic-ellipsis ${s.subtitle}`} dir="ltr">{project.path}</span>}
          </div>
          {sel?.sessionId && device?.online && (
            <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={compact} disabled={busy} title={t("compactHint")}><Minimize2 size={14} />{t("compact")}</button>
          )}
          <div className={s.modes}>
            <div className="ic-seg" role="radiogroup" aria-label={t("mode")}>
              {MODES.map((m) => (
                <button key={m} type="button" role="radio" aria-checked={mode === m} aria-pressed={mode === m} title={t(`modeHints.${m}`)} onClick={() => setMode(m)} disabled={busy}>{t(`modes.${m}`)}</button>
              ))}
            </div>
          </div>
        </div>

        <div className={s.thread} aria-live="polite">
          {error ? <ErrorBox error={error} /> : null}
          {device?.online && <TrustNotice trust={trust} device={device} bk={bk.key} hasTrusted={(keys.data?.value.length ?? 0) > 0} onChanged={() => void keys.mutate()} />}
          {device?.online && trust === "ok" && keys.data && keys.data.pending.length > 0 && <PendingApprovals device={device} pending={keys.data.pending} sign={sign} onChanged={() => void keys.mutate()} />}
          {noDevices ? (
            <EmptyState icon={<PathIcon d={ICONS.sessions} size={22} />} title={t("noDevices.title")} text={t("noDevices.text")}>
              <button type="button" className="ic-btn ic-btn-primary" onClick={() => setPairOpen(true)}><Plus />{t("pair")}</button>
            </EmptyState>
          ) : device && !device.online ? (
            <EmptyState icon={<PathIcon d={ICONS.sessions} size={22} />} title={t("offlineState.title")} text={t("offlineState.text", { name: device.displayName })} />
          ) : claudeMissing ? (
            <EmptyState icon={<AlertTriangle />} title={t("noClaude.title")} text={t("noClaude.text", { name: device?.displayName ?? "" })} />
          ) : !sel ? (
            <EmptyState icon={<PathIcon d={ICONS.sessions} size={22} />} title={t("pick.title")} text={t("pick.text")} />
          ) : null}
          {sel?.sessionId && history.isLoading && <SkeletonRows rows={3} />}
          {history.error && <ErrorBox error={history.error} />}
          {sel?.sessionId && history.data?.truncated && (
            <div className={s.note}>
              {(top ?? 400) < 5000
                ? <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" disabled={history.isValidating} onClick={() => { keepScroll.current = true; setTop(Math.min(5000, (top ?? 400) * 3)); }}>{history.isValidating ? <LoaderCircle className={s.spin} size={14} /> : null}{t("loadOlder")}</button>
                : t("truncated")}
            </div>
          )}
          {sel?.sessionId && device && history.data?.value.map((m, i) => <HistoryView key={i} m={m} img={(ref) => imageUrl(device.id, sel.projectId, sel.sessionId!, ref)} canRun={busy || !!session?.openOnComputer} outPath={outPath} />)}
          {live && <LiveView live={live} outPath={live.sessionId && device ? (tid) => taskOutputPath(device.id, live.projectId, live.sessionId!, tid) : undefined} />}
          {live?.permissions.map((p) => (
            p.questions?.length ? <QuestionCard key={p.id} p={p} onAnswer={answer} />
              : p.plan !== undefined ? <PlanCard key={p.id} p={p} onAnswer={answer} />
                : <PermissionCard key={p.id} p={p} deviceName={device?.displayName ?? ""} onAnswer={answer} />
          ))}
          <div ref={threadEnd} />
        </div>

        <form className={s.composer} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          {queued.length > 0 && (
            <div className={s.queue} aria-live="polite">
              <span className="ic-label">{queuePaused ? t("queuePaused") : t("queued")}</span>
              {queued.map((q, i) => (
                <div key={i} className={s.queueItem}>
                  <span className="ic-ellipsis">{q}</span>
                  <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("queueRemove")} title={t("queueRemove")} onClick={() => setQueued((x) => x.filter((_, j) => j !== i))}><X /></button>
                </div>
              ))}
              {queuePaused && !busy && <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => void sendQueue()}><Send size={14} />{t("queueSendNow")}</button>}
            </div>
          )}
          {bgTasks.length > 0 && (
            <details className={s.bgBar}>
              <summary>
                <LoaderCircle className={s.spin} aria-hidden="true" />
                <span>{t("background.bar", { count: bgTasks.length })}</span>
              </summary>
              <div className={s.bgList}>
                {bgTasks.map((x) => (
                  <div key={x.background.taskId} className={s.bgItem}>
                    <span className={s.toolName}>{x.name}</span>
                    <span className={`ic-ellipsis ${s.toolSummary}`} dir="ltr">{x.input.description || x.input.command?.split("\n")[0] || x.input.prompt?.split("\n")[0] || x.background.taskId}</span>
                    {outPath && <TaskOutput path={outPath(x.background.taskId)} />}
                  </div>
                ))}
              </div>
            </details>
          )}
          {session?.openOnComputer && !busy && (
            <div className={s.warnBox} role="note"><AlertTriangle aria-hidden="true" /><span>{t("openOnComputerWarn", { name: device?.displayName ?? "" })}</span></div>
          )}
          {(attachments.length > 0 || attachError) && (
            <div className={s.attachments}>
              {attachments.map((a, i) => (
                <div key={a.preview} className={s.attachment}>
                  {/* eslint-disable-next-line @next/next/no-img-element -- lokale Vorschau (blob:) */}
                  <img src={a.preview} alt={a.name} />
                  <button type="button" className={s.attachRemove} aria-label={t("attachRemove", { name: a.name })} onClick={() => setAttachments((x) => x.filter((_, j) => j !== i))}><X /></button>
                </div>
              ))}
              {attachError && <span className="ic-muted">{t("attachError")}</span>}
            </div>
          )}
          <label htmlFor="fern-input" className="ic-sr">{t("messageLabel")}</label>
          <div className={s.composerBox}>
            <textarea
              id="fern-input" rows={3} value={text} disabled={!sel || !device?.online}
              placeholder={busy ? t("placeholderBusy") : device ? t("placeholder", { name: device.displayName }) : ""}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => { const files = [...e.clipboardData.files].filter((x) => x.type.startsWith("image/")); if (files.length && !busy) { e.preventDefault(); void addFiles(files); } }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
            />
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
            <div className={s.composerRow}>
              <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("attach")} title={busy ? t("attachBusy") : t("attach")} disabled={!sel || !device?.online || busy || attachments.length >= MAX_ATTACH} onClick={() => fileInput.current?.click()}><Paperclip /></button>
              <select className={`ic-select ${s.miniSelect}`} aria-label={t("model")} title={t("model")} value={model} disabled={busy} onChange={(e) => { setModelState(e.target.value); store(MODEL_KEY, e.target.value); }}>
                {MODELS.map((m) => <option key={m} value={m}>{t(`models.${m || "default"}`)}</option>)}
              </select>
              <select className={`ic-select ${s.miniSelect}`} aria-label={t("effort")} title={t("effort")} value={effort} disabled={busy} onChange={(e) => { setEffortState(e.target.value); store(EFFORT_KEY, e.target.value); }}>
                {EFFORTS.map((x) => <option key={x} value={x}>{t(`efforts.${x || "default"}`)}</option>)}
              </select>
              <ContextChip tokens={live?.context?.tokens ?? history.data?.context?.tokens} window={contextWindow} />
              <span className={`ic-label ${s.poweredBy}`}>{t("poweredBy")}</span>
              <span style={{ flex: 1 }} />
              {busy && <button type="button" className="ic-btn ic-btn-secondary" onClick={stop}><Square size={14} />{t("stop")}</button>}
              {busy
                ? <button type="submit" className="ic-btn ic-btn-primary" disabled={!text.trim() || attachments.length > 0} title={t("queueHint")}><Send size={14} />{t("queueAdd")}</button>
                : <button type="submit" className="ic-btn ic-btn-primary" disabled={(!text.trim() && !attachments.length) || !sel || !device?.online}><Send size={14} />{t("send")}</button>}
            </div>
          </div>
        </form>
      </main>

      <aside className={s.details} aria-label={t("devices")}>
        <section className={`ic-card ${s.box}`}>
          <h2 className={s.boxTitle}>{t("devices")}</h2>
          {devices.isLoading && <SkeletonRows rows={2} />}
          {devices.data?.value.map((d) => (
            <div key={d.id} className={s.deviceRow}>
              <span className={s.dot} style={{ background: `hsl(var(${d.online ? "--success" : "--muted-foreground"}))` }} aria-hidden="true" />
              <span className={s.deviceInfo}>
                <span className="ic-ellipsis">{d.displayName}</span>
                <span className="ic-label">{d.online ? t("online") : d.lastSeenDateTime ? t("lastSeen", { time: f.relative(new Date(d.lastSeenDateTime)) }) : t("offline")}{` · ${d.platform}`}</span>
              </span>
              <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("removeDevice", { name: d.displayName })} onClick={() => setRemoving(d)}><Trash2 /></button>
            </div>
          ))}
          <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => setPairOpen(true)}><Plus />{t("pair")}</button>
        </section>
        {device?.online && keys.data?.supported && <TrustedBrowsers device={device} keys={keys.data} bk={bk.key} trust={trust} sign={sign} onChanged={() => void keys.mutate()} />}
        <section className={s.footnote}>
          <span>{t("footnote")}</span>
          <span>{t("modeNote")}</span>
        </section>
      </aside>

      {pairOpen && <PairDialog onClose={() => { setPairOpen(false); void devices.mutate(); }} devices={devices.data?.value ?? []} bk={bk.key} />}
      {removing && (
        <ConfirmDialog
          title={t("removeTitle")} text={t("removeText", { name: removing.displayName })} confirmLabel={t("remove")} danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await graph(companionPath(removing.id), { method: "DELETE" });
              if (removing.id === deviceId) { setDeviceId(null); setSel(null); setLive(null); }
              await devices.mutate();
            } catch (e) { setError(e); }
          }}
        />
      )}
    </div>
  );
}

/** Kontext der Sitzung: "Kontext 143k" bzw. "143k / 200k" mit Füllstand */
function ContextChip({ tokens, window }: { tokens?: number; window?: number }) {
  const t = useTranslations("sessions");
  if (!tokens) return null;
  const pct = window ? Math.min(100, Math.round((tokens / window) * 100)) : undefined;
  return (
    <span className={`ic-chip ${pct !== undefined && pct >= 80 ? s.chipWarn : ""}`} title={t("contextHint")}>
      {pct !== undefined ? t("contextOf", { used: kTokens(tokens), total: kTokens(window!), pct }) : t("context", { used: kTokens(tokens) })}
    </span>
  );
}

/** Meldungen aufs Handy ein-/ausschalten (Web Push); auf dem iPhone erst nach "Zum Home-Bildschirm" möglich */
function PushToggle() {
  const t = useTranslations("sessions");
  const p = usePush();
  const [ios, setIos] = useState(false);
  useEffect(() => { setIos(/iPhone|iPad|iPod/.test(navigator.userAgent)); }, []);
  if (p.state === "disabled" || (p.state === "unsupported" && !ios)) return null;
  return (
    <div className={s.push}>
      <div className={s.pushHead}>
        <Bell aria-hidden="true" />
        <span className={s.pushTitle}>{t("push.title")}</span>
        {p.state === "loading" && <LoaderCircle className={s.spin} aria-hidden="true" />}
        {p.state === "on" && <span className={s.badge}>{t("push.isOn")}</span>}
      </div>
      {p.state === "unsupported" && <span className="ic-muted">{t("push.ios")}</span>}
      {p.state === "denied" && <span className="ic-muted">{t("push.denied")}</span>}
      {p.state === "off" && <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => void p.enable()}>{t("push.enable")}</button>}
      {p.state === "on" && (
        <div className={s.pushActions}>
          <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => void p.test()}>{t("push.test")}</button>
          <button type="button" className="ic-btn ic-btn-ghost ic-btn-sm" onClick={() => void p.disable()}>{t("push.disable")}</button>
        </div>
      )}
      {p.error ? <ErrorBox error={p.error} /> : null}
    </div>
  );
}

type OnAnswer = (pid: string, decision: Decision, extra?: { answers?: Record<string, string>; message?: string }) => void;

/** "Bash:git status" -> "git status" (Anzeige der Regel für "immer erlauben": bei Befehlen der genaue Befehl) */
const ruleLabel = (r: string) => (r.includes(":") ? r.slice(r.indexOf(":") + 1) : r);

function PermissionCard({ p, deviceName, onAnswer }: { p: Permission; deviceName: string; onAnswer: OnAnswer }) {
  const t = useTranslations("sessions");
  return (
    <div className={s.permission} role="alertdialog" aria-labelledby={`perm-${p.id}`}>
      <div className={s.permTitle} id={`perm-${p.id}`}><AlertTriangle aria-hidden="true" />{t("permissionTitle", { tool: p.tool })}</div>
      <span className="ic-muted">{t("permissionHint", { name: deviceName })}</span>
      {Object.keys(p.input).length > 0 && <pre className={s.code} dir="ltr">{Object.entries(p.input).map(([k, v]) => `${k}: ${v}`).join("\n")}</pre>}
      <div className={s.permActions}>
        <button type="button" className="ic-btn ic-btn-primary" onClick={() => onAnswer(p.id, "allow")}>{t("allowOnce")}</button>
        {p.rule && (
          <button type="button" className="ic-btn ic-btn-secondary" title={t("allowAlwaysHint")} onClick={() => onAnswer(p.id, "allowAlways")}>
            {p.rule.includes(":") ? t("allowAlwaysCommand", { command: ruleLabel(p.rule) }) : t("allowAlways", { tool: p.rule })}
          </button>
        )}
        <button type="button" className="ic-btn ic-btn-danger" onClick={() => onAnswer(p.id, "deny")}>{t("deny")}</button>
      </div>
    </div>
  );
}

/** Rückfrage von Claude Code (AskUserQuestion): Auswahl per Knopf, Mehrfachauswahl, eigene Antwort. */
function QuestionCard({ p, onAnswer }: { p: Permission; onAnswer: OnAnswer }) {
  const t = useTranslations("sessions");
  const qs = p.questions ?? [];
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const value = (i: number) => [...(picked[i] ?? []), ...(other[i]?.trim() ? [other[i].trim()] : [])];
  const complete = qs.every((_, i) => value(i).length > 0);
  const toggle = (i: number, label: string, multi: boolean) => setPicked((x) => {
    const cur = x[i] ?? [];
    if (!multi) return { ...x, [i]: cur[0] === label ? [] : [label] };
    return { ...x, [i]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label] };
  });
  const submit = () => onAnswer(p.id, "allow", { answers: Object.fromEntries(qs.map((q, i) => [q.question, value(i).join(", ")])) });
  return (
    <div className={s.permission} role="dialog" aria-labelledby={`q-${p.id}`}>
      <div className={s.permTitle} id={`q-${p.id}`}>{t("questionTitle")}</div>
      {qs.map((q, i) => (
        <fieldset key={i} className={s.question}>
          <legend className={s.questionText}>{q.header && <span className="ic-chip">{q.header}</span>} {q.question}</legend>
          <div className={s.options}>
            {q.options.map((o) => {
              const on = (picked[i] ?? []).includes(o.label);
              return (
                <button key={o.label} type="button" className={`${s.option} ${on ? s.optionOn : ""}`} aria-pressed={on} onClick={() => toggle(i, o.label, q.multiSelect)}>
                  <span className={s.optionLabel}>{o.label}</span>
                  {o.description && <span className="ic-muted">{o.description}</span>}
                </button>
              );
            })}
          </div>
          <input className="ic-input" placeholder={t("questionOther")} aria-label={t("questionOther")} value={other[i] ?? ""} onChange={(e) => setOther((x) => ({ ...x, [i]: e.target.value }))} />
          {q.multiSelect && <span className="ic-label">{t("questionMulti")}</span>}
        </fieldset>
      ))}
      <div className={s.permActions}>
        <button type="button" className="ic-btn ic-btn-primary" disabled={!complete} onClick={submit}>{t("questionSend")}</button>
        <button type="button" className="ic-btn ic-btn-secondary" onClick={() => onAnswer(p.id, "deny")}>{t("questionSkip")}</button>
      </div>
    </div>
  );
}

/** Plan zur Freigabe (ExitPlanMode): annehmen oder mit Rückmeldung weiter planen lassen. */
function PlanCard({ p, onAnswer }: { p: Permission; onAnswer: OnAnswer }) {
  const t = useTranslations("sessions");
  const [revise, setRevise] = useState(false);
  const [note, setNote] = useState("");
  return (
    <div className={s.permission} role="dialog" aria-labelledby={`plan-${p.id}`}>
      <div className={s.permTitle} id={`plan-${p.id}`}>{t("planTitle")}</div>
      <div className={`${s.plan} ${s.answer}`}><Markdown src={p.plan ?? ""} code={codeBlock} /></div>
      {revise && <textarea className="ic-input" rows={3} placeholder={t("planFeedback")} aria-label={t("planFeedback")} value={note} onChange={(e) => setNote(e.target.value)} />}
      <div className={s.permActions}>
        {!revise && <button type="button" className="ic-btn ic-btn-primary" onClick={() => onAnswer(p.id, "allow")}>{t("planApprove")}</button>}
        {!revise
          ? <button type="button" className="ic-btn ic-btn-secondary" onClick={() => setRevise(true)}>{t("planRevise")}</button>
          : <button type="button" className="ic-btn ic-btn-primary" onClick={() => onAnswer(p.id, "deny", note.trim() ? { message: note.trim() } : undefined)}>{t("planReviseSend")}</button>}
      </div>
    </div>
  );
}

/** Code-Blöcke in Antworten: hervorgehoben, mit Kopierknopf */
const codeBlock = (text: string, lang: string) => <CodeBlock text={text} lang={lang || undefined} />;

function HistoryView({ m, img, canRun, outPath }: { m: HistoryMessage; img: (ref: string) => string; canRun: boolean; outPath?: (taskId: string) => string }) {
  const t = useTranslations("sessions");
  if (m.role === "user") {
    const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).filter(Boolean).join("\n");
    const pics = m.parts.flatMap((p) => (p.type === "image" ? [img(p.ref)] : []));
    return (
      <>
        {text && <div className={s.prompt}>{text}</div>}
        {pics.length > 0 && <div className={s.promptImages}><ImageStrip urls={pics} alt={t("tools.image")} /></div>}
      </>
    );
  }
  return (
    <>
      {m.parts.map((p, i) => (p.type === "tool"
        ? <ToolStep key={i} name={p.name} input={p.input} output={p.output} ok={p.ok} done images={(p.images ?? []).map((x) => img(x.ref))} background={p.background} canRun={canRun} outputPath={outPath} />
        : p.type === "task" ? <TaskLine key={i} note={p} />
          : p.type === "text" ? <div key={i} className={s.answer}><Markdown src={p.text} code={codeBlock} /></div> : null))}
    </>
  );
}

function LiveView({ live, outPath }: { live: Live; outPath?: (taskId: string) => string }) {
  const t = useTranslations("sessions");
  const hasText = live.items.some((x) => x.kind === "text" && x.text);
  return (
    <>
      {live.items.map((x: LiveItem) => {
        switch (x.kind) {
          case "user": return (
            <div key={x.key} style={{ display: "contents" }}>
              <div className={s.prompt}>{x.text}</div>
              {x.images?.length ? <div className={s.promptImages}><ImageStrip urls={x.images} alt={t("tools.image")} /></div> : null}
            </div>
          );
          case "text": return x.text ? <div key={x.key} className={s.answer}><Markdown src={x.text} code={codeBlock} /></div> : null;
          case "thinking": return x.text.trim() ? <details key={x.key} className={s.reasoning}><summary>{t("reasoning")}</summary><p>{x.text}</p></details> : null;
          case "tool": return <ToolStep key={x.key} name={x.name} input={x.input} output={x.output} ok={x.ok} done={x.ok !== undefined || ended(live.state)} sub={!!x.parent} imageCount={x.imageCount} background={x.background} canRun={!ended(live.state)} outputPath={outPath} />;
          case "task": return <TaskLine key={x.key} note={x} />;
          case "notice": return <div key={x.key} className={x.tone === "error" ? "ic-error-box" : s.step} role={x.tone === "error" ? "alert" : undefined}>{x.tone === "info" ? <AlertTriangle className={s.warn} aria-hidden="true" /> : null}{x.tone === "info" ? t("retry", { error: x.text }) : x.text}</div>;
          case "result": return (
            <div key={x.key} className={s.step}>
              {x.ok ? <Check className={s.ok} aria-hidden="true" /> : <X className={s.bad} aria-hidden="true" />}
              <span>{x.ok ? t("result", { seconds: Math.round((x.durationMs ?? 0) / 100) / 10, turns: x.turns ?? 0 }) : t("resultError")}</span>
              {x.denials > 0 && <span className="ic-muted">· {t("denials", { count: x.denials })}</span>}
              {x.text && !x.ok && <span className="ic-muted">· {x.text.slice(0, 300)}</span>}
            </div>
          );
        }
      })}
      {!ended(live.state) && !hasText && !live.permissions.length && <div className={s.step}><LoaderCircle className={s.spin} aria-hidden="true" />{t("working")}</div>}
      {live.state === "cancelled" && <div className={s.step}><Square className={s.warn} aria-hidden="true" />{t("cancelled")}</div>}
    </>
  );
}

/**
 * Hinweis, solange dieser Browser auf dem Rechner nicht bestätigt ist: Fingerabdruck, fertiger Befehl für den Rechner
 * (der öffentliche Schlüssel geht über die Zwischenablage des Menschen dorthin, nicht über die Graph) oder Anfrage an
 * einen schon bestätigten Browser.
 */
function TrustNotice({ trust, device, bk, hasTrusted, onChanged }: { trust: Trust; device: Device; bk: BrowserKey | undefined; hasTrusted: boolean; onChanged: () => void }) {
  const t = useTranslations("sessions");
  const tc = useTranslations("common");
  const [copied, setCopied] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (trust === "ok" || trust === "loading") return null;
  if (trust === "unsupported" || trust === "legacy" || trust === "off") {
    return <div className={s.warnBox} role="note"><AlertTriangle aria-hidden="true" /><span>{t(`trust.${trust}`, { name: device.displayName })}</span></div>;
  }
  if (!bk) return null;
  const name = browserName();
  const cmd = `node begleiter.mjs schluessel hinzufuegen ${bk.publicKey} --name ${name}`;
  const run = async (f: () => Promise<unknown>) => {
    setWorking(true);
    setError(null);
    try { await f(); onChanged(); } catch (e) { setError(e); } finally { setWorking(false); }
  };
  const ask = () => run(() => graph(`${companionPath(device.id)}/keys/pending`, { method: "POST", body: { key: bk.publicKey, name } }));
  const withdraw = () => run(() => graph(`${companionPath(device.id)}/keys/pending/${encodeURIComponent(bk.kid)}`, { method: "DELETE" }));
  const copy = async () => { try { await navigator.clipboard.writeText(cmd); setCopied(true); } catch { /* ohne Zwischenablage */ } };
  return (
    <div className={s.permission} role="note">
      <div className={s.permTitle}><AlertTriangle aria-hidden="true" />{t(trust === "pending" ? "trust.pendingTitle" : "trust.unknownTitle", { name: device.displayName })}</div>
      <span>{t(trust === "pending" ? "trust.pendingText" : "trust.unknownText", { name: device.displayName })}</span>
      <div className={s.fingerprintRow}>
        <span className="ic-label">{t("trust.fingerprint")}</span>
        <span className={s.fingerprint} dir="ltr">{bk.fingerprint}</span>
      </div>
      <span className="ic-muted">{t("trust.atComputer")}</span>
      <div className={s.pairCmd}>
        <pre className={s.code} dir="ltr">{cmd}</pre>
        <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("copy")} onClick={copy}>{copied ? <Check /> : <Copy />}</button>
      </div>
      <div className={s.permActions}>
        {trust === "unknown" && hasTrusted && <button type="button" className="ic-btn ic-btn-secondary" disabled={working} onClick={ask}>{t("trust.ask")}</button>}
        {trust === "pending" && <button type="button" className="ic-btn ic-btn-secondary" disabled={working} onClick={withdraw}>{t("trust.withdraw")}</button>}
      </div>
      <span className="ic-muted">{t("trust.privateNote")}</span>
      {error ? <ErrorBox error={error} /> : null}
    </div>
  );
}

/** In einem bestätigten Browser: andere Browser warten auf Freigabe für diesen Rechner. */
function PendingApprovals({ device, pending, sign, onChanged }: { device: Device; pending: PendingKey[]; sign: Sign; onChanged: () => void }) {
  const t = useTranslations("sessions");
  const [open, setOpen] = useState<PendingKey | null>(null);
  return (
    <div className={s.permission} role="note">
      <div className={s.permTitle}><AlertTriangle aria-hidden="true" />{t("trust.pendingNotice", { count: pending.length, name: device.displayName })}</div>
      {pending.map((p) => (
        <div key={p.kid} className={s.deviceRow}>
          <span className={`ic-ellipsis ${s.deviceInfo}`}>{p.name}</span>
          <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => setOpen(p)}>{t("trust.review")}</button>
        </div>
      ))}
      {open && <ApproveDialog device={device} p={open} sign={sign} onClose={() => setOpen(null)} onDone={() => { setOpen(null); onChanged(); }} />}
    </div>
  );
}

/**
 * Browser freigeben: der Fingerabdruck wird hier aus dem gemeldeten Schlüssel selbst gerechnet und muss mit der Anzeige
 * im neuen Browser übereinstimmen. Erst die Unterschrift dieses (bestätigten) Browsers trägt den Schlüssel am Rechner
 * ein – die Graph hat ihn nur zwischengelagert und kann keinen eigenen unterschieben, ohne dass der Vergleich auffällt.
 */
function ApproveDialog({ device, p, sign, onClose, onDone }: { device: Device; p: PendingKey; sign: Sign; onClose: () => void; onDone: () => void }) {
  const t = useTranslations("sessions");
  const [fp, setFp] = useState<string | null | false>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { fingerprintOf(p.key).then((x) => setFp(x.fingerprint), () => setFp(false)); }, [p.key]);
  const run = async (f: () => Promise<unknown>) => {
    setWorking(true);
    setError(null);
    try { await f(); onDone(); } catch (e) { setError(e); setWorking(false); }
  };
  const approve = () => run(async () => graph(`${companionPath(device.id)}/keys`, { method: "POST", body: { key: p.key, name: p.name, ...(await sign("keyAdd", { key: p.key, name: p.name })) } }));
  const reject = () => run(() => graph(`${companionPath(device.id)}/keys/pending/${encodeURIComponent(p.kid)}`, { method: "DELETE" }));
  return (
    <Dialog
      title={t("trust.approveTitle")} onClose={onClose} width={520}
      footer={(
        <>
          <button type="button" className="ic-btn ic-btn-secondary" disabled={working} onClick={reject}>{t("trust.reject")}</button>
          <button type="button" className="ic-btn ic-btn-primary" disabled={working || !fp} onClick={approve}>{t("trust.approve")}</button>
        </>
      )}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <span>{t("trust.approveText", { name: device.displayName, browser: p.name })}</span>
        <div className={s.pairCode} dir="ltr">{fp || "…"}</div>
        <span className="ic-muted">{fp === false ? t("trust.invalidKey") : t("trust.approveCompare")}</span>
        {error ? <ErrorBox error={error} /> : null}
      </div>
    </Dialog>
  );
}

/** Seitenleiste: die auf dem Rechner bestätigten Browser, mit Entfernen (unterschrieben). */
function TrustedBrowsers({ device, keys, bk, trust, sign, onChanged }: { device: Device; keys: KeysInfo; bk: BrowserKey | undefined; trust: Trust; sign: Sign; onChanged: () => void }) {
  const t = useTranslations("sessions");
  const [removing, setRemoving] = useState<TrustedKey | null>(null);
  const [error, setError] = useState<unknown>(null);
  return (
    <section className={`ic-card ${s.box}`}>
      <h2 className={s.boxTitle}>{t("trust.title")}</h2>
      <span className="ic-muted">{t(keys.required ? "trust.intro" : "trust.off", { name: device.displayName })}</span>
      {keys.value.length === 0 && <span className="ic-muted">{t("trust.none")}</span>}
      {keys.value.map((k) => (
        <div key={k.kid} className={s.deviceRow}>
          <span className={s.deviceInfo}>
            <span className="ic-ellipsis">{k.name || t("trust.unnamed")}</span>
            <span className={`ic-label ${s.fingerprintSmall}`} dir="ltr">{fingerprintOfKid(k.kid)}</span>
            {bk?.kid === k.kid && <span className={s.badge}>{t("trust.thisBrowser")}</span>}
          </span>
          {trust === "ok" && <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("trust.remove", { name: k.name || t("trust.unnamed") })} onClick={() => setRemoving(k)}><Trash2 /></button>}
        </div>
      ))}
      {bk && trust !== "ok" && (
        <span className="ic-label">{t(trust === "pending" ? "trust.selfPending" : "trust.selfUnknown", { fingerprint: bk.fingerprint })}</span>
      )}
      {error ? <ErrorBox error={error} /> : null}
      {removing && (
        <ConfirmDialog
          title={t("trust.removeTitle")} text={t(removing.kid === bk?.kid ? "trust.removeSelfText" : "trust.removeText", { name: removing.name || t("trust.unnamed") })} confirmLabel={t("remove")} danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            setError(null);
            try {
              await graph(`${companionPath(device.id)}/keys/${encodeURIComponent(removing.kid)}/remove`, { method: "POST", body: await sign("keyRemove", { kid: removing.kid }) });
              onChanged();
            } catch (e) { setError(e); }
          }}
        />
      )}
    </section>
  );
}

function PairDialog({ onClose, devices, bk }: { onClose: () => void; devices: Device[]; bk: BrowserKey | undefined }) {
  const t = useTranslations("sessions");
  const tc = useTranslations("common");
  const f = useFormatters();
  const [code, setCode] = useState<PairingCode | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const before = useRef<Set<string> | null>(null);
  useEffect(() => {
    before.current = new Set(devices.map((d) => d.id));
    graph<PairingCode>("/me/companions/pairingCodes", { method: "POST" }).then(setCode, setError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const added = before.current ? devices.find((d) => !before.current!.has(d.id)) : undefined;
  // der Befehl trägt den öffentlichen Schlüssel dieses Browsers gleich mit: er geht über die Zwischenablage des Menschen
  // zum Rechner, nicht über die Graph – damit ist dieser Browser dort von Anfang an bestätigt
  const pairCmd = code ? `node begleiter.mjs koppeln --server ${code.serverUrl} --code ${code.code}${bk ? ` --schluessel ${bk.publicKey} --schluessel-name ${browserName()}` : ""}` : "";
  const runCmd = "node begleiter.mjs lauf";
  const copy = async (v: string) => { try { await navigator.clipboard.writeText(v); setCopied(v); } catch { /* ohne Zwischenablage */ } };
  return (
    <Dialog title={t("pairTitle")} onClose={onClose} width={600} footer={<button type="button" className="ic-btn ic-btn-primary" onClick={onClose}>{tc("close")}</button>}>
      {error ? <ErrorBox error={error} /> : null}
      {!code && !error && <SkeletonRows rows={2} />}
      {code && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className={s.pairCode} dir="ltr">{code.code}</div>
          <span className="ic-muted">{t("pairExpires", { time: f.relative(new Date(code.expiresDateTime)) })}</span>
          <ol className={s.pairSteps}>
            <li>{t("pairStep1")}</li>
            <li>
              {t("pairStep2")}
              <div className={s.pairCmd}>
                <pre className={s.code} dir="ltr">{pairCmd}</pre>
                <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("copy")} onClick={() => copy(pairCmd)}>{copied === pairCmd ? <Check /> : <Copy />}</button>
              </div>
              {bk && <span className="ic-muted">{t("trust.pairNote", { fingerprint: bk.fingerprint })}</span>}
            </li>
            <li>
              {t("pairStep3")}
              <div className={s.pairCmd}>
                <pre className={s.code} dir="ltr">{runCmd}</pre>
                <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={tc("copy")} onClick={() => copy(runCmd)}>{copied === runCmd ? <Check /> : <Copy />}</button>
              </div>
            </li>
          </ol>
          {added
            ? <div className={s.step}><Check className={s.ok} aria-hidden="true" />{t("pairDone", { name: added.displayName })}</div>
            : <div className={s.step}><LoaderCircle className={s.spin} aria-hidden="true" />{t("pairWaiting")}</div>}
        </div>
      )}
    </Dialog>
  );
}
