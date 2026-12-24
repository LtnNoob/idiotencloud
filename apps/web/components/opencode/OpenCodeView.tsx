"use client";
// OpenCode (Assistent mit eigenen Anbieter-Zugängen) nach Entwurf OpenCode.dc.html, angebunden an die Weiche der Graph
// (/v1.0/copilot/…): Unterhaltungen (dauerhafter Verlauf), Antwort als Datenstrom, Werkzeuge der Graph (MCP) als Schritte,
// Freigabe vor dem Senden, Modus und Modell wählbar. opencode selbst ist nie von außen erreichbar.
import { AlertTriangle, Check, LoaderCircle, Plus, Send, Square, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorBox, ErrorState, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { Markdown } from "@/components/notes/markdown";
import { ICONS } from "@/lib/apps";
import { useFormatters } from "@/lib/format";
import { graph, revalidate, useGraph, type Page } from "@/lib/graph";
import { applyEvent, chatStream, type ChatMessage, type Conversation, type Model, type Part, type PermissionRequest, type Status } from "./api";
import s from "./OpenCode.module.css";

const TOOL_KEYS = ["get_profile", "list_mail_folders", "list_messages", "get_message", "create_draft", "send_draft", "send_mail", "reply_to_message", "list_events", "create_event", "list_contacts", "list_task_lists", "list_tasks", "create_task", "update_task", "list_files", "read_file", "search"];
const SUGGESTIONS = ["s1", "s2", "s3"] as const;
const compact = (n: number) => (n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n));
/** Kennung aus der Adresse (?c=…): nur Zeichen, die keinen Pfad bilden können */
const ID_OK = /^[A-Za-z0-9._~-]{1,128}$/;

export function OpenCodeView() {
  const t = useTranslations("opencode");
  const f = useFormatters();
  const status = useGraph<Status>("/copilot/status");
  const convs = useGraph<Page<Conversation>>(status.data ? "/copilot/conversations" : null);
  const models = useGraph<{ value: Model[]; defaultModel: string | null }>(status.data?.connectedProviders ? "/copilot/models" : null);
  const [current, setCurrent] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [agent, setAgent] = useState<"build" | "plan">("build");
  const [model, setModel] = useState<string>("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [live, setLive] = useState<{ user: string; answer?: ChatMessage; error?: string; retry?: string } | null>(null);
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [error, setError] = useState<unknown>(null);
  const abort = useRef<AbortController | null>(null);
  const threadEnd = useRef<HTMLDivElement | null>(null);
  const messages = useGraph<Page<ChatMessage>>(current ? `/copilot/conversations/${encodeURIComponent(current)}/messages` : null);

  // Auswahl aus der Adresse (?c=…) übernehmen und dorthin zurückschreiben
  useEffect(() => {
    const c = new URLSearchParams(window.location.search).get("c");
    if (c && ID_OK.test(c)) setCurrent(c);
  }, []);
  useEffect(() => {
    const u = new URL(window.location.href);
    if (current) u.searchParams.set("c", current); else u.searchParams.delete("c");
    window.history.replaceState(null, "", u);
  }, [current]);
  useEffect(() => {
    if (!model && models.data) setModel(models.data.defaultModel ?? models.data.value[0]?.id ?? "");
  }, [models.data, model]);
  useEffect(() => { threadEnd.current?.scrollIntoView({ block: "end" }); }, [messages.data, live]);

  const list = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const v = (convs.data?.value ?? []).filter((c) => !q || c.title.toLowerCase().includes(q));
    const today = v.filter((c) => c.lastModifiedDateTime && f.isToday(new Date(c.lastModifiedDateTime)));
    const earlier = v.filter((c) => !today.includes(c));
    return [{ key: "today", items: today }, { key: "earlier", items: earlier }].filter((g) => g.items.length);
  }, [convs.data, filter, f]);

  const conv = convs.data?.value.find((c) => c.id === current);
  const shown = messages.data?.value ?? [];
  const lastAssistant = [...shown].reverse().find((m) => m.role === "assistant");
  const tokens = shown.reduce((n, m) => n + (m.tokens?.total ?? 0), 0);
  const modelInfo = models.data?.value.find((m) => m.id === model);
  const used = lastAssistant?.tokens ? lastAssistant.tokens.input + lastAssistant.tokens.output : 0;

  const newConversation = useCallback(async () => {
    setError(null);
    try {
      const c = await graph<Conversation>("/copilot/conversations", { method: "POST", body: {} });
      await revalidate("/copilot/conversations");
      setCurrent(c.id);
      setLive(null);
      return c.id;
    } catch (e) { setError(e); return null; }
  }, []);

  const send = useCallback(async (prompt?: string) => {
    const msg = (prompt ?? text).trim();
    if (!msg || busy) return;
    setError(null);
    const id = current ?? (await newConversation());
    if (!id) return;
    setText("");
    setBusy(true);
    setPermissions([]);
    setLive({ user: msg });
    const ac = new AbortController();
    abort.current = ac;
    try {
      await chatStream(id, { message: { text: msg }, agent, ...(model ? { model } : {}) }, (e) => {
        if (e.event === "permission") setPermissions((p) => [...p.filter((x) => x.id !== e.data.id), e.data]);
        else if (e.event === "permissionReplied") setPermissions((p) => p.filter((x) => x.id !== e.data.id));
        else if (e.event === "error") setLive((l) => (l ? { ...l, error: e.data.message } : l));
        else if (e.event === "retry") setLive((l) => (l ? { ...l, retry: t("retry", { attempt: e.data.attempt, message: e.data.message }) } : l));
        else setLive((l) => (l ? { ...l, answer: applyEvent(l.answer, e), retry: e.event === "delta" ? undefined : l.retry } : l));
      }, ac.signal);
      await Promise.all([revalidate(`/copilot/conversations/${id}/messages`), revalidate("/copilot/conversations"), revalidate("/copilot/status")]);
      setLive((l) => (l?.error ? l : null));
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError(e);
      await revalidate(`/copilot/conversations/${id}/messages`);
      setLive(null);
    } finally {
      setBusy(false);
      setPermissions([]);
      abort.current = null;
    }
  }, [text, busy, current, newConversation, agent, model, t]);

  const stop = useCallback(async () => {
    if (!current) return;
    try { await graph(`/copilot/conversations/${encodeURIComponent(current)}/cancel`, { method: "POST" }); } catch (e) { setError(e); }
  }, [current]);

  const answer = useCallback(async (p: PermissionRequest, reply: "once" | "always" | "reject") => {
    if (!current) return;
    setPermissions((x) => x.filter((y) => y.id !== p.id));
    try { await graph(`/copilot/conversations/${encodeURIComponent(current)}/permissions/${encodeURIComponent(p.id)}`, { method: "POST", body: { reply } }); } catch (e) { setError(e); }
  }, [current]);

  const remove = useCallback(async (id: string) => {
    if (!window.confirm(t("confirmDelete"))) return;
    try {
      await graph(`/copilot/conversations/${id}`, { method: "DELETE" });
      if (id === current) setCurrent(null);
      await revalidate("/copilot/conversations");
    } catch (e) { setError(e); }
  }, [current, t]);

  if (status.error) {
    return <div className={s.page}><main className={s.main}><ErrorState error={status.error} title={status.error.status === 503 ? t("unavailable") : undefined} onRetry={() => status.mutate()} /></main></div>;
  }
  const noProvider = status.data && status.data.connectedProviders === 0;
  const mcpState = status.data?.mcp === "connected" ? "connected" : status.data?.mcp === "failed" ? "failed" : "idle";

  return (
    <div className={s.page}>
      <section className={s.sessions} aria-label={t("sessions")}>
        <button type="button" className={`ic-btn ic-btn-primary ${s.newSession}`} onClick={() => { setCurrent(null); setLive(null); }} disabled={busy}><Plus />{t("newSession")}</button>
        <label className={s.field}>
          <span className="ic-sr">{t("search")}</span>
          <input className="ic-input" type="search" placeholder={t("search")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        {convs.isLoading && <SkeletonRows rows={4} />}
        {list.map((g) => (
          <div key={g.key} className={s.group}>
            <span className={s.groupLabel}>{t(`groups.${g.key}`)}</span>
            {g.items.map((c) => (
              <div key={c.id} className={s.sessionRow}>
                <button type="button" className={`${s.session} ${c.id === current ? s.sessionActive : ""}`} onClick={() => { setCurrent(c.id); setLive(null); }} aria-current={c.id === current ? "true" : undefined} disabled={busy && c.id !== current}>
                  <span className={`ic-ellipsis ${s.sessionTitle}`}>{c.title || t("untitled")}</span>
                  <span className="ic-label">{c.lastModifiedDateTime ? f.listDate(new Date(c.lastModifiedDateTime)) : ""}</span>
                </button>
                <button type="button" className={`ic-iconbtn ic-iconbtn-sm ${s.sessionDelete}`} aria-label={t("deleteConversation")} onClick={() => remove(c.id)} disabled={busy}><Trash2 /></button>
              </div>
            ))}
          </div>
        ))}
      </section>

      <main className={s.main}>
        <div role="toolbar" aria-label={t("session")} className={s.toolbar}>
          <h1 className={`ic-ellipsis ${s.title}`}>{conv?.title || (current ? t("untitled") : t("newSession"))}</h1>
          <label className={s.mobileConv}>
            <span className="ic-sr">{t("sessions")}</span>
            <select className="ic-select" value={current ?? ""} onChange={(e) => { setCurrent(e.target.value || null); setLive(null); }} disabled={busy}>
              <option value="">{t("newSession")}</option>
              {convs.data?.value.map((c) => <option key={c.id} value={c.id}>{c.title || t("untitled")}</option>)}
            </select>
          </label>
          <div className="ic-seg" role="radiogroup" aria-label={t("agent")}>
            {(["build", "plan"] as const).map((a) => (
              <button key={a} type="button" role="radio" aria-checked={agent === a} aria-pressed={agent === a} onClick={() => setAgent(a)} disabled={busy}>{t(`modes.${a}`)}</button>
            ))}
          </div>
          <label className={s.inlineField}>
            {t("model")}
            <select className="ic-select" value={model} onChange={(e) => setModel(e.target.value)} disabled={busy || !models.data?.value.length}>
              {!models.data?.value.length && <option value="">{t("noModel")}</option>}
              {models.data?.value.map((m) => <option key={m.id} value={m.id}>{`${m.providerName} · ${m.name}`}</option>)}
            </select>
          </label>
          {modelInfo?.contextLimit ? <span className="ic-label">{t("context", { used: compact(used), total: compact(modelInfo.contextLimit) })}</span> : null}
        </div>

        <div className={s.thread} aria-live="polite">
          {error ? <ErrorBox error={error} /> : null}
          {noProvider ? (
            <EmptyState icon={<PathIcon d={ICONS.opencode} size={22} />} title={t("noProvider.title")} text={t("noProvider.text")}>
              <Link href="/opencode/settings" className="ic-btn ic-btn-primary">{t("noProvider.action")}</Link>
            </EmptyState>
          ) : !current && !live ? (
            <EmptyState icon={<PathIcon d={ICONS.opencode} size={22} />} title={t("empty.title")} text={t("empty.text")}>
              {SUGGESTIONS.map((k) => <button key={k} type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => send(t(`empty.${k}`))} disabled={busy}>{t(`empty.${k}`)}</button>)}
            </EmptyState>
          ) : null}
          {current && messages.isLoading && <SkeletonRows rows={3} />}
          {shown.map((m) => <MessageView key={m.id} m={m} />)}
          {live && (
            <>
              <div className={s.prompt}>{live.user}</div>
              {live.answer ? <MessageView m={live.answer} streaming /> : <div className={s.step}><LoaderCircle className={s.spin} aria-hidden="true" />{t("thinking")}</div>}
              {live.retry && <div className={s.step}><AlertTriangle className={s.warn} aria-hidden="true" />{live.retry}</div>}
              {live.error && <div className="ic-error-box" role="alert">{live.error}</div>}
            </>
          )}
          {permissions.map((p) => (
            <div key={p.id} className={s.permission} role="alertdialog" aria-labelledby={`perm-${p.id}`}>
              <div className={s.permTitle} id={`perm-${p.id}`}><AlertTriangle aria-hidden="true" />{t("permissionTitle", { tool: toolLabel(t, p.tool) })}</div>
              <span className="ic-muted">{t("permissionHint")}</span>
              {Object.keys(p.input ?? {}).length > 0 && <div className={s.permCmd} dir="ltr">{summarizeInput(p.input)}</div>}
              <div className={s.permActions}>
                <button type="button" className="ic-btn ic-btn-primary" onClick={() => answer(p, "once")}>{t("allowOnce")}</button>
                <button type="button" className="ic-btn ic-btn-secondary" onClick={() => answer(p, "always")}>{t("alwaysAllow")}</button>
                <button type="button" className="ic-btn ic-btn-danger" onClick={() => answer(p, "reject")}>{t("deny")}</button>
              </div>
            </div>
          ))}
          <div ref={threadEnd} />
        </div>

        <form className={s.composer} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <label htmlFor="oc-input" className="ic-sr">{t("messageLabel")}</label>
          <div className={s.composerBox}>
            <textarea
              id="oc-input" rows={3} placeholder={t("composerPlaceholder")} value={text} disabled={!!noProvider}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }}
            />
            <div className={s.composerRow}>
              <span className="ic-chip">{t(`modes.${agent}`)}</span>
              {modelInfo && <span className="ic-chip">{`${modelInfo.providerName} · ${modelInfo.name}`}</span>}
              <span style={{ flex: 1 }} />
              {busy
                ? <button type="button" className="ic-btn ic-btn-secondary" onClick={stop}><Square size={14} />{t("stop")}</button>
                : <button type="submit" className="ic-btn ic-btn-primary" disabled={!text.trim() || !!noProvider}><Send size={14} />{t("send")}</button>}
            </div>
          </div>
        </form>
      </main>

      <aside className={s.details} aria-label={t("details")}>
        <section className={`ic-card ${s.box}`} style={{ gap: 8 }}>
          <h2 className={s.boxTitle}>{t("tools")}</h2>
          <ToolRow label={t("toolNames.graph")} state={mcpState} t={t} />
          <ToolRow label={t("toolNames.send")} state="askFirst" t={t} />
          <ToolRow label={t("toolNames.shell")} state="off" t={t} />
          <ToolRow label={t("toolNames.web")} state="off" t={t} />
          <Link href="/opencode/settings" className={s.manage}>{t("manageProviders")} <span className="ic-flip" aria-hidden="true">→</span></Link>
        </section>
        <section className={s.footnote}>
          {tokens > 0 && <span>{t("usageNote", { tokens, provider: modelInfo?.providerName ?? lastAssistant?.model?.split("/")[0] ?? "" })}</span>}
          <span>{t("sandboxNote")}</span>
        </section>
      </aside>
    </div>
  );
}

type T = (key: string, values?: Record<string, string | number>) => string;
function toolLabel(t: T, tool: string) {
  return TOOL_KEYS.includes(tool) ? t(`toolLabels.${tool}`) : tool;
}
function summarizeInput(input: Record<string, unknown>) {
  return Object.entries(input).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : String(v)}`).join("\n").slice(0, 800);
}

function ToolRow({ label, state, t }: { label: string; state: "connected" | "idle" | "failed" | "askFirst" | "off"; t: T }) {
  const color = state === "connected" ? "--success" : state === "failed" ? "--danger" : state === "askFirst" ? "--warning" : "--muted-foreground";
  return (
    <div className={s.tool}>
      <span className={s.toolDot} style={{ background: `hsl(var(${color}))` }} aria-hidden="true" />
      <span style={{ flex: 1 }}>{label}</span>
      <span className="ic-label">{t(`toolStates.${state}`)}</span>
    </div>
  );
}

function MessageView({ m, streaming }: { m: ChatMessage; streaming?: boolean }) {
  const t = useTranslations("opencode");
  if (m.role === "user") {
    const text = m.parts.filter((p): p is Extract<Part, { type: "text" }> => p.type === "text").map((p) => p.text).join("\n");
    return <div className={s.prompt}>{text}</div>;
  }
  return (
    <>
      {m.parts.map((p) => {
        if (p.type === "tool") {
          const Icon = p.status === "completed" ? Check : p.status === "error" ? X : LoaderCircle;
          return (
            <div key={p.id} className={s.step}>
              <Icon className={p.status === "completed" ? s.ok : p.status === "error" ? s.bad : s.spin} aria-hidden="true" />
              <span>{toolLabel(t, p.tool)}</span>
              {p.status === "error" && <span className="ic-muted">· {t("toolFailed")}{p.error ? `: ${p.error.slice(0, 160)}` : ""}</span>}
              {p.status !== "completed" && p.status !== "error" && <span className="ic-muted">· {t("toolRunning")}</span>}
            </div>
          );
        }
        if (p.type === "reasoning") {
          return p.text.trim() ? <details key={p.id} className={s.reasoning}><summary>{t("reasoning")}</summary><p>{p.text}</p></details> : null;
        }
        return p.text ? <div key={p.id} className={s.answer}><Markdown src={p.text} /></div> : null;
      })}
      {streaming && !m.completedDateTime && !m.parts.some((p) => p.type === "text" && p.text) && <div className={s.step}><LoaderCircle className={s.spin} aria-hidden="true" />{t("thinking")}</div>}
      {m.error && <div className="ic-error-box" role="alert">{m.error}</div>}
    </>
  );
}
