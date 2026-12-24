"use client";
// OpenCode › Anbieter & API-Schlüssel nach Entwurf OpenCodeSettings.dc.html, angebunden an die Weiche der Graph:
// Schlüssel werden beim Speichern einmal beim Anbieter geprüft und nur verschlüsselt in der Graph abgelegt; die Oberfläche
// sieht danach nur noch die letzten 4 Zeichen. Abo-Anmeldungen nur, wo der Anbieter sie in Fremdprogrammen erlaubt.
// "Claude (eigenes Abo)": Anmeldung auf Anthropics eigener Seite; die Oberfläche reicht nur den Code von dort einmal an
// die Graph weiter (die ihn an Claude Code gibt) – Passwort und Token sieht sie nie.
import { Copy, ExternalLink, Info, LogIn, LogOut, Plug, Plus, ShieldCheck, Trash2 } from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ErrorBox, ErrorState, SkeletonRows } from "@/components/ui/basics";
import { graph, revalidate, useGraph } from "@/lib/graph";
import type { Model, Provider } from "./api";
import s from "./OpenCodeSettings.module.css";

const SECTIONS = ["providers", "models", "permissions", "mcp", "claude"] as const;
type Status = "on" | "off" | "warn" | "blocked";
const COLOR: Record<Status, string> = { on: "--success", off: "--muted-foreground", warn: "--warning", blocked: "--danger" };
const TOOL_COUNT = 19;
/** Beispiele in Eingabefeldern (Adresse, Modellnamen: nicht übersetzt) */
const URL_EXAMPLE = "https://models.example.org/v1"; // i18n-ignore
const MODELS_EXAMPLE = "llama-4, qwen-3"; // i18n-ignore
/** Befehl für Claude Code (Befehlszeile, nicht übersetzt) */
const claudeCodeCommand = (url: string) => `claude mcp add --transport http --scope user idiotencloud ${url}`; // i18n-ignore
const CLAUDE_ID = "claude-subscription";
const CLAUDE_API = "/copilot/providers/claude-subscription";
const isClaudeAbo = (p: Provider) => p.id === CLAUDE_ID && !!p.subscription?.built;

/** "Claude (eigenes Abo)": Anmelden über Anthropics Seite (Code einfügen), Abmelden */
function ClaudeAboRow({ p, onChanged }: { p: Provider; onChanged: () => Promise<void> }) {
  const t = useTranslations("opencode.settings");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [login, setLogin] = useState<{ url: string; expiresDateTime: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"start" | "complete" | "logout" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const signedIn = !!p.account?.loggedIn;
  const st: Status = !p.available ? "off" : signedIn ? "on" : "off";

  async function start() {
    setBusy("start"); setError(null); setDone(false);
    try { setLogin(await graph<{ url: string; expiresDateTime: string }>(`${CLAUDE_API}/login`, { method: "POST" })); } catch (e) { setError(e); } finally { setBusy(null); }
  }
  async function complete() {
    setBusy("complete"); setError(null);
    try {
      await graph(`${CLAUDE_API}/login/complete`, { method: "POST", body: { code: code.trim() } });
      setCode(""); setLogin(null); setDone(true);
      await onChanged();
    } catch (e) { setError(e); setCode(""); setLogin(null); } finally { setBusy(null); }
  }
  async function cancel() {
    setLogin(null); setCode(""); setError(null);
    await graph(`${CLAUDE_API}/login`, { method: "DELETE" }).catch(() => undefined);
  }
  async function logout() {
    if (!window.confirm(t("claudeAbo.signOutConfirm"))) return;
    setBusy("logout"); setError(null); setDone(false);
    try { await graph(CLAUDE_API, { method: "DELETE" }); await onChanged(); } catch (e) { setError(e); } finally { setBusy(null); }
  }

  return (
    <div className={s.provider}>
      <span className={s.provLetter} aria-hidden="true">C</span>
      <div className={s.provText}>
        <span className={s.provName}>{t("claudeAbo.name")}</span>
        <span className={s.provDetail}>{t("claudeAbo.runsWith")}</span>
        {signedIn && (
          <span className={s.provDetail}>
            {p.account?.email ? t("claudeAbo.signedInAs", { account: p.account.email }) : t("status.signedIn")}
            {p.account?.subscriptionType ? ` · ${t("claudeAbo.plan", { plan: p.account.subscriptionType })}` : ""}
          </span>
        )}
        {p.subscription && (
          <span className={s.provDetail}>
            <a href={p.subscription.source} target="_blank" rel="noreferrer noopener"><span className={s.nowrap}>{t("source", { date: format.dateTime(new Date(p.subscription.checked), { dateStyle: "medium" }) })} <ExternalLink size={12} aria-hidden="true" /></span></a>
            {p.subscription.terms ? <>{" · "}<a href={p.subscription.terms} target="_blank" rel="noreferrer noopener"><span className={s.nowrap}>{t("claudeAbo.terms")} <ExternalLink size={12} aria-hidden="true" /></span></a></> : null}
          </span>
        )}
      </div>
      <span className={s.status} style={{ color: `hsl(var(${COLOR[st]}))`, background: st === "off" ? "hsl(var(--muted))" : `hsl(var(${COLOR[st]}) / 0.1)` }}>
        <span aria-hidden="true" style={{ background: `hsl(var(${COLOR[st]}))` }} />{!p.available ? t("status.unavailable") : signedIn ? t("status.signedIn") : t("status.signedOut")}
      </span>
      {p.available && !login && (
        <div className={s.provActions}>
          {signedIn
            ? <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={logout} disabled={!!busy}><LogOut size={14} aria-hidden="true" />{t("claudeAbo.signOut")}</button>
            : <button type="button" className="ic-btn ic-btn-primary ic-btn-sm" onClick={start} disabled={!!busy}><LogIn size={14} aria-hidden="true" />{busy === "start" ? t("claudeAbo.starting") : t("claudeAbo.signIn")}</button>}
        </div>
      )}
      {(login || error || done) && (
        <div className={s.claudeLogin}>
          {error ? <ErrorBox error={error} /> : null}
          {done ? <div className={s.ok} role="status">{t("claudeAbo.done")}</div> : null}
          {login && (
            <>
              <p>{t("claudeAbo.step1")}</p>
              <a className="ic-btn ic-btn-primary ic-btn-sm" href={login.url} target="_blank" rel="noreferrer noopener"><ExternalLink size={14} aria-hidden="true" />{t("claudeAbo.openPage")}</a>
              <label className="ic-field">
                <span className="ic-field-label">{t("claudeAbo.step2")}</span>
                <input className={`ic-input ${s.code}`} autoComplete="off" spellCheck={false} value={code} placeholder={t("claudeAbo.code")} onChange={(e) => setCode(e.target.value)} />
                <span className="ic-hint">{t("claudeAbo.expires", { time: format.dateTime(new Date(login.expiresDateTime), { timeStyle: "short" }) })}</span>
              </label>
              <div className={s.formActions}>
                <button type="button" className="ic-btn ic-btn-secondary" onClick={cancel} disabled={busy === "complete"}>{tc("cancel")}</button>
                <button type="button" className="ic-btn ic-btn-primary" onClick={complete} disabled={busy === "complete" || code.trim().length < 8}>{busy === "complete" ? t("claudeAbo.confirming") : t("claudeAbo.confirm")}</button>
              </div>
            </>
          )}
          <span className="ic-hint">{t("claudeAbo.privacy")}</span>
        </div>
      )}
    </div>
  );
}

export function OpenCodeSettingsView() {
  const t = useTranslations("opencode.settings");
  const tc = useTranslations("common");
  const format = useFormatter();
  const providers = useGraph<{ value: Provider[] }>("/copilot/providers");
  const settings = useGraph<{ defaultModel: string | null; smallModel: string | null }>("/copilot/settings");
  const connected = providers.data?.value.filter((p) => p.connected && p.kind !== "subscription") ?? [];
  const anyConnected = !!providers.data?.value.some((p) => p.connected);
  const models = useGraph<{ value: Model[] }>(anyConnected ? "/copilot/models" : null);
  const connector = useGraph<{ mcpUrl: string; claudeClientId: string }>("/copilot/connector");
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (k: string, text: string) => navigator.clipboard?.writeText(text).then(() => { setCopied(k); setTimeout(() => setCopied(null), 2000); }, () => undefined);
  const [form, setForm] = useState<{ id: string; label: string; apiKey: string; baseURL: string; models: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);

  // Aktiver Eintrag links folgt dem Scrollen (wie in Mein Konto); Sprungmarken scrollen nur den Inhalt
  const [active, setActive] = useState<(typeof SECTIONS)[number]>("providers");
  const mainRef = useRef<HTMLElement>(null);
  /** bis zu diesem Zeitpunkt bestimmt der Klick den aktiven Eintrag, nicht das Scrollen */
  const clickedUntil = useRef(0);
  useEffect(() => {
    const els = SECTIONS.map((k) => document.getElementById(k)).filter(Boolean) as HTMLElement[];
    const io = new IntersectionObserver((entries) => {
      if (Date.now() < clickedUntil.current) return;
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (vis) setActive(vis.target.id as (typeof SECTIONS)[number]);
    }, { rootMargin: "-10% 0px -60% 0px" });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [providers.error]);
  function go(e: MouseEvent, id: (typeof SECTIONS)[number]) {
    const el = document.getElementById(id);
    const m = mainRef.current;
    if (!el || !m) return;
    e.preventDefault();
    clickedUntil.current = Date.now() + 1000;
    setActive(id);
    m.scrollTo({ top: el.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - 20, behavior: "smooth" });
    history.replaceState(null, "", `#${id}`);
  }

  const addable = providers.data?.value.filter((p) => p.kind !== "subscription") ?? [];
  const subscriptions = providers.data?.value.filter((p) => p.kind === "subscription") ?? [];
  const openForm = (p?: Provider) => {
    const d = p ?? addable.find((x) => !x.connected) ?? addable[0];
    if (!d) return;
    setError(null);
    setSaved(null);
    setForm({ id: d.id, label: d.label ?? "", apiKey: "", baseURL: d.baseURL ?? "", models: (d.models ?? []).join(", ") });
  };
  const def = form ? providers.data?.value.find((p) => p.id === form.id) : undefined;

  async function save() {
    if (!form || !def) return;
    setBusy(true);
    setError(null);
    try {
      const body = def.kind === "endpoint"
        ? { baseURL: form.baseURL, models: form.models.split(/[,\s]+/).filter(Boolean), label: form.label || undefined, ...(form.apiKey ? { apiKey: form.apiKey } : {}) }
        : { apiKey: form.apiKey, label: form.label || undefined };
      await graph(`/copilot/providers/${encodeURIComponent(def.id)}`, { method: "PUT", body });
      setSaved(t("saved", { provider: def.kind === "endpoint" ? form.label || t("ownModel") : def.name }));
      setForm(null);
      await Promise.all([revalidate("/copilot/providers"), revalidate("/copilot/models"), revalidate("/copilot/status")]);
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  async function remove(p: Provider) {
    if (!window.confirm(t("removeConfirm", { name: p.name }))) return;
    setError(null);
    try {
      await graph(`/copilot/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      await Promise.all([revalidate("/copilot/providers"), revalidate("/copilot/models"), revalidate("/copilot/settings"), revalidate("/copilot/status")]);
    } catch (e) { setError(e); }
  }
  async function claudeChanged() {
    await Promise.all([revalidate("/copilot/providers"), revalidate("/copilot/models"), revalidate("/copilot/settings"), revalidate("/copilot/status")]);
  }
  async function setModel(k: "defaultModel" | "smallModel", v: string) {
    setError(null);
    try {
      await graph("/copilot/settings", { method: "PATCH", body: { [k]: v || null } });
      await revalidate("/copilot/settings");
    } catch (e) { setError(e); }
  }

  if (providers.error) return <div className={s.page}><main className={s.main}><ErrorState error={providers.error} onRetry={() => providers.mutate()} /></main></div>;

  const statusOf = (p: Provider): Status => (p.kind === "subscription" ? (p.subscription?.allowed ? "warn" : "blocked") : p.connected ? (p.checked === "ok" ? "on" : "warn") : "off");
  const statusText = (p: Provider) => (p.kind === "subscription" ? (p.subscription?.allowed ? t("status.notBuilt") : t("status.notAllowed")) : p.connected ? (p.checked === "ok" ? t("status.connected") : t("status.unchecked")) : t("status.notConnected"));
  const detail = (p: Provider) => (p.kind === "endpoint" ? t("endpointDetail", { url: p.baseURL ?? "", count: p.models?.length ?? 0 }) : p.keyHint ?? "—");

  return (
    <div className={s.page}>
      <nav className={s.nav} aria-label={t("navLabel")}>
        <Link href="/opencode" className={s.back}><span className="ic-flip" aria-hidden="true">←</span> {t("back")}</Link>
        {SECTIONS.map((k) => (
          <a key={k} href={`#${k}`} onClick={(e) => go(e, k)} className={`${s.navItem} ${k === active ? s.navActive : ""}`} aria-current={k === active ? "page" : undefined}>{t(`sections.${k}`)}</a>
        ))}
      </nav>

      <main ref={mainRef} className={s.main}>
        <div className={s.inner}>
          <div id="providers">
            <h1 className="ic-h1">{t("title")}</h1>
            <p className={s.subtitle}>{t("subtitle")}</p>
          </div>
          <div className={s.note}>
            <Info aria-hidden="true" />
            <span>{t("policy")}</span>
          </div>
          {error ? <ErrorBox error={error} /> : null}
          {saved ? <div className={s.ok} role="status">{saved}</div> : null}

          <section className={`ic-card ${s.providers}`}>
            <div className={s.provHead}>
              <h2 className={s.cardTitle}>{t("connected")}</h2>
              <button type="button" className="ic-btn ic-btn-primary" onClick={() => openForm()} disabled={!addable.length}><Plus size={14} />{t("addProvider")}</button>
            </div>
            {providers.isLoading && <SkeletonRows rows={3} />}
            {!providers.isLoading && !anyConnected && <p className={s.emptyRow}>{t("none")}</p>}
            {[...connected, ...subscriptions].map((p) => {
              if (isClaudeAbo(p)) return <ClaudeAboRow key={p.id} p={p} onChanged={claudeChanged} />;
              const st = statusOf(p);
              return (
                <div key={p.id} className={s.provider}>
                  <span className={s.provLetter} aria-hidden="true">{(p.kind === "endpoint" ? p.label || t("ownModel") : p.name).slice(0, 1).toUpperCase()}</span>
                  <div className={s.provText}>
                    <span className={s.provName}>{p.kind === "endpoint" ? t("local", { name: p.label || t("ownModel") }) : p.label ? `${p.name} · ${p.label}` : p.name}</span>
                    <span className={s.provDetail}>
                      {t(`methods.${p.kind}`)}
                      {p.kind !== "subscription" ? <> · <span className={s.code}>{detail(p)}</span></> : null}
                    </span>
                    {p.subscription && (
                      <span className={s.provDetail}>
                        {t(`subscriptionReason.${p.subscription.reason}`, { name: p.name })}{" "}
                        <a href={p.subscription.source} target="_blank" rel="noreferrer noopener"><span className={s.nowrap}>{t("source", { date: format.dateTime(new Date(p.subscription.checked), { dateStyle: "medium" }) })} <ExternalLink size={12} aria-hidden="true" /></span></a>
                      </span>
                    )}
                  </div>
                  <span className={s.status} style={{ color: `hsl(var(${COLOR[st]}))`, background: st === "off" ? "hsl(var(--muted))" : `hsl(var(${COLOR[st]}) / 0.1)` }}>
                    <span aria-hidden="true" style={{ background: `hsl(var(${COLOR[st]}))` }} />{statusText(p)}
                  </span>
                  {p.kind !== "subscription" && (
                    <div className={s.provActions}>
                      <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => openForm(p)}>{p.kind === "endpoint" ? t("actions.edit") : t("actions.replaceKey")}</button>
                      <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("remove", { name: p.name })} onClick={() => remove(p)}><Trash2 /></button>
                    </div>
                  )}
                </div>
              );
            })}
          </section>

          {form && def && (
            <section className={`ic-card ${s.addKey}`} aria-labelledby="oc-add-title">
              <h2 className={s.cardTitleRule} id="oc-add-title">{t("addKeyTitle", { provider: def.kind === "endpoint" ? t("ownModel") : def.name })}</h2>
              <div className={s.grid2}>
                <label className="ic-field">
                  <span className="ic-field-label">{t("provider")}</span>
                  <select className="ic-select" value={form.id} onChange={(e) => { const p = addable.find((x) => x.id === e.target.value); setForm({ id: e.target.value, label: p?.label ?? "", apiKey: "", baseURL: p?.baseURL ?? "", models: (p?.models ?? []).join(", ") }); }}>
                    {addable.map((p) => <option key={p.id} value={p.id}>{p.kind === "endpoint" ? t("ownModelLong") : p.name}</option>)}
                  </select>
                </label>
                <label className="ic-field">
                  <span className="ic-field-label">{t("label")}</span>
                  <input className="ic-input" value={form.label} placeholder={t("labelExample")} maxLength={80} onChange={(e) => setForm({ ...form, label: e.target.value })} />
                </label>
              </div>
              {def.kind === "endpoint" && (
                <div className={s.grid2}>
                  <label className="ic-field">
                    <span className="ic-field-label">{t("baseUrl")}</span>
                    <input className={`ic-input ${s.code}`} type="url" required value={form.baseURL} placeholder={URL_EXAMPLE} onChange={(e) => setForm({ ...form, baseURL: e.target.value })} />
                    <span className="ic-hint">{t("baseUrlHint")}</span>
                  </label>
                  <label className="ic-field">
                    <span className="ic-field-label">{t("modelsField")}</span>
                    <input className={`ic-input ${s.code}`} required value={form.models} placeholder={MODELS_EXAMPLE} onChange={(e) => setForm({ ...form, models: e.target.value })} />
                    <span className="ic-hint">{t("modelsHint")}</span>
                  </label>
                </div>
              )}
              <label className="ic-field">
                <span className="ic-field-label">{def.kind === "endpoint" ? t("apiKeyOptional") : t("apiKey")}</span>
                <input className={`ic-input ${s.code}`} type="password" autoComplete="off" spellCheck={false} value={form.apiKey} required={def.kind !== "endpoint"} placeholder={def.keyHint ? t("keepKey", { hint: def.keyHint }) : ""} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} />
                <span className="ic-hint">{t("apiKeyHint")}{def.keyUrl ? <> · <a href={def.keyUrl} target="_blank" rel="noreferrer noopener">{t("getKey")}</a></> : null}</span>
              </label>
              <div className={s.formActions}>
                <button type="button" className="ic-btn ic-btn-secondary" onClick={() => { setForm(null); setError(null); }} disabled={busy}>{tc("cancel")}</button>
                <button type="button" className="ic-btn ic-btn-primary" onClick={save} disabled={busy || (def.kind !== "endpoint" && !form.apiKey) || (def.kind === "endpoint" && (!form.baseURL || !form.models.trim()))}>{busy ? t("testing") : t("testSave")}</button>
              </div>
            </section>
          )}

          <div className={s.duo}>
            <section className={`ic-card ${s.panel}`} id="models">
              <h2 className={s.cardTitleRule}>{t("defaultModels")}</h2>
              {(["defaultModel", "smallModel"] as const).map((k) => (
                <label key={k} className="ic-field">
                  <span className="ic-field-label">{t(`modelRoles.${k}`)}</span>
                  <select className="ic-select" value={settings.data?.[k] ?? ""} onChange={(e) => setModel(k, e.target.value)} disabled={!models.data?.value.length}>
                    <option value="">{t(k === "defaultModel" ? "modelDefaults.auto" : "modelDefaults.sameAsMain")}</option>
                    {models.data?.value.map((m) => <option key={m.id} value={m.id}>{`${m.providerName} · ${m.name}`}</option>)}
                  </select>
                </label>
              ))}
              {!anyConnected && <span className="ic-hint">{t("modelsNeedProvider")}</span>}
            </section>
            <section className={`ic-card ${s.panel}`} id="permissions">
              <h2 className={s.cardTitleRule}>{t("sections.permissions")}</h2>
              {(["read", "write", "send", "local"] as const).map((k) => (
                <div key={k} className={s.usageRow}>
                  <span style={{ flex: 1 }}>{t(`perm.${k}`)}</span>
                  <span className="ic-muted">{t(`permState.${k}`)}</span>
                </div>
              ))}
            </section>
          </div>

          <section className={`ic-card ${s.panel}`} id="mcp">
            <h2 className={`${s.cardTitleRule} ${s.titleIcon}`}><ShieldCheck size={18} aria-hidden="true" />{t("sections.mcp")}</h2>
            <p>{t("mcpText", { count: TOOL_COUNT })}</p>
            <ul className={s.points}>
              {(["s1", "s2", "s3", "s4"] as const).map((k) => <li key={k}>{t(`security.${k}`)}</li>)}
            </ul>
          </section>

          <section className={`ic-card ${s.panel}`} id="claude">
            <h2 className={`${s.cardTitleRule} ${s.titleIcon}`}><Plug size={18} aria-hidden="true" />{t("claude.title")}</h2>
            <p>{t("claude.text")}</p>
            {connector.data ? (
              <>
                <div className="ic-field">
                  <span className="ic-field-label">{t("claude.code")}</span>
                  <div className={s.copyRow}>
                    <code className={s.code}>{claudeCodeCommand(connector.data.mcpUrl)}</code>
                    <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => copy("code", claudeCodeCommand(connector.data!.mcpUrl))}><Copy size={14} aria-hidden="true" />{copied === "code" ? t("claude.copied") : t("claude.copy")}</button>
                  </div>
                </div>
                <div className="ic-field">
                  <span className="ic-field-label">{t("claude.web")}</span>
                  <div className={s.copyRow}>
                    <code className={s.code}>{connector.data.mcpUrl}</code>
                    <button type="button" className="ic-btn ic-btn-secondary ic-btn-sm" onClick={() => copy("url", connector.data!.mcpUrl)}><Copy size={14} aria-hidden="true" />{copied === "url" ? t("claude.copied") : t("claude.copy")}</button>
                  </div>
                  <span className="ic-hint">{t("claude.webHint", { clientId: connector.data.claudeClientId })}</span>
                </div>
              </>
            ) : connector.error ? <ErrorBox error={connector.error} /> : <SkeletonRows rows={2} />}
            <ul className={s.points}>
              {(["n1", "n2", "n3"] as const).map((k) => <li key={k}>{t(`claude.${k}`)}</li>)}
            </ul>
          </section>
        </div>
      </main>
    </div>
  );
}
