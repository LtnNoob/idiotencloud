"use client";
// Mein Konto (Entwurf Settings): Profil, Darstellung & Sprache, automatische Antworten, weitere E-Mail-Konten, Kalender,
// Sicherheit & Anmeldung mit angemeldeten Geräten, OpenCode-Schlüssel.
import { AtSign, Check, ExternalLink, Globe, KeyRound, LogOut, Mail, Monitor, Shield, Terminal, User } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import useSWR from "swr";
import { ACCENT_SWATCH, languageName, useAppearance } from "@/components/shell/AccountMenu";
import { useShell } from "@/components/shell/ShellContext";
import { ErrorBox, SkeletonRows } from "@/components/ui/basics";
import { ConfirmDialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph, revalidate, toGraphDateTime, useGraph } from "@/lib/graph";
import { ACCENTS, MODES, applyLanguage, applyTimeZone } from "@/lib/prefs";
import type { MailboxSettings, User as GraphUser } from "@/lib/types";
import { initials } from "@/lib/visual";
import { usePhotoUrl } from "@/components/ui/UserAvatar";
import { useAccountUrl } from "./AccountShell";
import { ExternalAccounts } from "./ExternalAccounts";
import s from "./Settings.module.css";

const SECTIONS = [
  { id: "overview", icon: User },
  { id: "security", icon: Shield },
  { id: "appearance", icon: Globe },
  { id: "mail", icon: Mail },
  { id: "mailaccounts", icon: AtSign },
  { id: "devices", icon: Monitor },
  { id: "opencode", icon: Terminal },
] as const;

export function SettingsView() {
  const t = useTranslations("settings");
  const [active, setActive] = useState<string>("overview");
  const mainRef = useRef<HTMLElement>(null);
  /** bis zu diesem Zeitpunkt bestimmt der Klick den aktiven Eintrag, nicht das Scrollen */
  const clickedUntil = useRef(0);
  useEffect(() => {
    const els = SECTIONS.map((x) => document.getElementById(`s-${x.id}`)).filter(Boolean) as HTMLElement[];
    const io = new IntersectionObserver((entries) => {
      if (Date.now() < clickedUntil.current) return;
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (vis) setActive(vis.target.id.slice(2));
    }, { rootMargin: "-10% 0px -60% 0px" });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, []);
  // Nur den Inhaltsbereich scrollen: der Sprung des Browsers zum Anker verschiebt sonst bei den letzten, kurzen
  // Abschnitten die ganze Seite (Navigation und Kopfzeile rutschen aus dem Bild).
  function go(e: MouseEvent, id: string) {
    const el = document.getElementById(`s-${id}`);
    const m = mainRef.current;
    if (!el || !m) return;
    e.preventDefault();
    clickedUntil.current = Date.now() + 1000;
    setActive(id);
    m.scrollTo({ top: el.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - 20, behavior: "smooth" });
    history.replaceState(null, "", `#s-${id}`);
  }
  return (
    <div className={s.wrap}>
      <nav className={s.nav} aria-label={t("sectionsLabel")}>
        {SECTIONS.map(({ id, icon: Icon }) => (
          <a key={id} href={`#s-${id}`} onClick={(e) => go(e, id)} className={`${s.navItem} ${active === id ? s.navActive : ""}`} aria-current={active === id ? "true" : undefined}>
            <Icon aria-hidden="true" />
            <span>{t(`nav.${id}`)}</span>
          </a>
        ))}
      </nav>
      <main ref={mainRef} className={s.main}>
        <div className={s.inner}>
          <h1 className="ic-h1">{t("title")}</h1>
          <Profile />
          <div className={s.grid}>
            <Appearance />
            <AutoReplies />
          </div>
          <ExternalAccounts id="mailaccounts" />
          <Security />
          <Calendar />
          <Simple id="opencode" title={t("opencodeKeys")} text={t("opencodeKeysText")}>
            <Link href="/opencode/settings" className="ic-btn ic-btn-secondary"><KeyRound />{t("opencodeKeysOpen")}</Link>
          </Simple>
        </div>
      </main>
    </div>
  );
}

function Card({ id, title, children, className }: { id?: string; title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id ? `s-${id}` : undefined} className={`ic-card ${s.card} ${className ?? ""}`} aria-labelledby={id ? `h-${id}` : undefined}>
      {title && <h2 id={id ? `h-${id}` : undefined} className="ic-panel-title">{title}</h2>}
      {children}
    </section>
  );
}

function Profile() {
  const t = useTranslations("settings");
  const { user } = useShell();
  const me = useGraph<GraphUser>("/me");
  const accountUrl = useAccountUrl();
  const name = me.data?.displayName ?? user.name;
  const sub = [me.data?.jobTitle, me.data?.department, me.data?.officeLocation].filter(Boolean).join(" · ");
  const photo = usePhotoUrl("me");
  return (
    <section id="s-overview" className={`ic-card ${s.card} ${s.profile}`} aria-label={t("nav.overview")}>
      <span className={s.bigAvatar} aria-hidden="true">{photo ? <img src={photo} alt="" style={{ width: "100%", height: "100%", borderRadius: "inherit", objectFit: "cover" }} /> : initials(name)}</span>
      <div className={s.profileText}>
        <h2 className={s.profileName}>{name}</h2>
        <span className="ic-label">{[sub, me.data?.mail ?? user.email].filter(Boolean).join(" · ")}</span>
        <span className="ic-hint">{t("profileHint")}</span>
      </div>
      <a href={`${accountUrl}/#/personal-info`} target="_blank" rel="noopener noreferrer" className="ic-btn ic-btn-secondary">{t("editProfile")}<ExternalLink className="ic-flip" /></a>
    </section>
  );
}

function tzOffset(zone: string, locale: string, at: Date) {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

function Appearance() {
  const t = useTranslations("settings");
  const ta = useTranslations("account");
  const { locales } = useShell();
  const locale = useLocale();
  const router = useRouter();
  const toast = useToast();
  const f = useFormatters();
  const ap = useAppearance();
  // Liste erst im Browser bilden (Server und Browser kennen unterschiedliche Zonen -> sonst Hydrationsfehler)
  const [zones, setZones] = useState<string[]>([f.timeZone]);
  useEffect(() => {
    const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
    setZones(all.includes(f.timeZone) ? all : [f.timeZone, ...all]);
  }, [f.timeZone]);
  const [offsetsReady, setOffsetsReady] = useState(false);
  useEffect(() => setOffsetsReady(true), []);
  return (
    <Card id="appearance" title={t("appearance")}>
      <div className={s.fields}>
        <div className="ic-field">
          <span className="ic-field-label" id="lbl-theme">{t("theme")}</span>
          <div className={`ic-seg ${s.seg}`} role="radiogroup" aria-labelledby="lbl-theme">
            {MODES.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={ap.mode === m} aria-pressed={ap.mode === m} onClick={() => ap.setMode(m)}>
                {ta(m === "light" ? "modeLight" : m === "dark" ? "modeDark" : "modeSystem")}
              </button>
            ))}
          </div>
        </div>
        <div className="ic-field">
          <span className="ic-field-label" id="lbl-accent">{t("accent")}</span>
          <div className={s.swatches} role="radiogroup" aria-labelledby="lbl-accent">
            {ACCENTS.map((a) => (
              <button key={a} type="button" role="radio" aria-checked={ap.accent === a} aria-label={ta(`accentNames.${a}`)} title={ta(`accentNames.${a}`)} className={`${s.swatch} ${ap.accent === a ? s.swatchOn : ""}`} style={{ background: ACCENT_SWATCH[a] }} onClick={() => ap.setAccent(a)}>
                {ap.accent === a && <Check size={14} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </div>
        <div className="ic-field">
          <label htmlFor="set-lang">{t("language")}</label>
          <select id="set-lang" className="ic-select" value={locale} onChange={async (e) => { await applyLanguage(e.target.value); void revalidate("/me/mailFolders"); router.refresh(); }}>
            {locales.map((l) => <option key={l} value={l}>{languageName(l)}</option>)}
          </select>
          <span className="ic-hint">{t("languageHint")}</span>
        </div>
        <div className="ic-field">
          <label htmlFor="set-tz">{t("timeZone")}</label>
          <select
            id="set-tz"
            className="ic-select"
            value={f.timeZone}
            onChange={async (e) => {
              const tz = e.target.value;
              applyTimeZone(tz);
              try {
                await graph("/me/mailboxSettings", { method: "PATCH", body: { timeZone: tz } });
                toast("success", t("saved"));
              } catch (err) {
                toast("error", (err as Error).message);
              }
              router.refresh();
            }}
          >
            {zones.map((z) => <option key={z} value={z}>{offsetsReady ? t("timeZoneOption", { zone: z, offset: tzOffset(z, locale, f.now) }) : z}</option>)}
          </select>
        </div>
      </div>
    </Card>
  );
}

type Auto = NonNullable<MailboxSettings["automaticRepliesSetting"]>;

/** Graph-Zeit (Wandzeit in timeZone) -> Wert für <input type="datetime-local"> in der Benutzerzone */
function toLocalInput(v: { dateTime: string; timeZone: string } | undefined, tz: string): string {
  if (!v?.dateTime) return "";
  const utc = /utc/i.test(v.timeZone ?? "") ? new Date(v.dateTime.replace(/(\.\d{3})\d*$/, "$1") + "Z") : undefined;
  if (!utc) return v.dateTime.slice(0, 16);
  return toGraphDateTime(utc, tz).dateTime.slice(0, 16);
}

function AutoReplies() {
  const t = useTranslations("settings");
  const toast = useToast();
  const f = useFormatters();
  const ms = useGraph<MailboxSettings>("/me/mailboxSettings");
  const [draft, setDraft] = useState<Auto | null>(null);
  const [busy, setBusy] = useState(false);
  const cur = draft ?? ms.data?.automaticRepliesSetting ?? { status: "disabled", externalAudience: "none", internalReplyMessage: "", externalReplyMessage: "" };
  const on = cur.status !== "disabled";
  const set = (p: Partial<Auto>) => setDraft({ ...cur, ...p });
  const plain = (h: string) => h.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const asHtml = (s0: string) => s0.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
  const start = toLocalInput(cur.scheduledStartDateTime, f.timeZone);
  const end = toLocalInput(cur.scheduledEndDateTime, f.timeZone);
  async function save() {
    setBusy(true);
    try {
      await graph("/me/mailboxSettings", { method: "PATCH", body: { automaticRepliesSetting: cur } });
      setDraft(null);
      await ms.mutate();
      toast("success", t("saved"));
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card id="mail" title={t("autoReplies")}>
      {ms.error ? <ErrorBox error={ms.error} /> : !ms.data ? <SkeletonRows rows={3} /> : (
        <div className={s.fields}>
          <label className="ic-check">
            <input type="checkbox" checked={on} onChange={(e) => set({ status: e.target.checked ? (start && end ? "scheduled" : "alwaysEnabled") : "disabled" })} />
            {t("autoRepliesOn")}
          </label>
          <label className="ic-check">
            <input type="checkbox" disabled={!on} checked={cur.status === "scheduled"} onChange={(e) => {
              if (!e.target.checked) return set({ status: "alwaysEnabled" });
              const now = new Date();
              const st = cur.scheduledStartDateTime?.dateTime ? cur.scheduledStartDateTime : toGraphDateTime(now, f.timeZone);
              const en = cur.scheduledEndDateTime?.dateTime ? cur.scheduledEndDateTime : toGraphDateTime(new Date(now.getTime() + 7 * 86400000), f.timeZone);
              set({ status: "scheduled", scheduledStartDateTime: st, scheduledEndDateTime: en });
            }} />
            {t("autoRepliesScheduled")}
          </label>
          <div className={s.two}>
            <div className="ic-field">
              <label htmlFor="ar-from">{t("from")}</label>
              <input id="ar-from" type="datetime-local" className="ic-input" disabled={cur.status !== "scheduled"} value={start} onChange={(e) => set({ scheduledStartDateTime: { dateTime: `${e.target.value}:00`, timeZone: f.timeZone } })} />
            </div>
            <div className="ic-field">
              <label htmlFor="ar-until">{t("until")}</label>
              <input id="ar-until" type="datetime-local" className="ic-input" disabled={cur.status !== "scheduled"} value={end} onChange={(e) => set({ scheduledEndDateTime: { dateTime: `${e.target.value}:00`, timeZone: f.timeZone } })} />
            </div>
          </div>
          <div className="ic-field">
            <label htmlFor="ar-msg">{t("message")}</label>
            <textarea id="ar-msg" className="ic-textarea" rows={4} disabled={!on} placeholder={t("messagePlaceholder")} value={plain(cur.internalReplyMessage ?? "")} onChange={(e) => set({ internalReplyMessage: asHtml(e.target.value) })} />
          </div>
          <div className={s.two}>
            <div className="ic-field">
              <label htmlFor="ar-aud">{t("externalAudience")}</label>
              <select id="ar-aud" className="ic-select" disabled={!on} value={cur.externalAudience} onChange={(e) => set({ externalAudience: e.target.value as Auto["externalAudience"] })}>
                {(["none", "contactsOnly", "all"] as const).map((a) => <option key={a} value={a}>{t(`audience.${a}`)}</option>)}
              </select>
            </div>
          </div>
          {on && cur.externalAudience !== "none" && (
            <div className="ic-field">
              <label htmlFor="ar-ext">{t("externalMessage")}</label>
              <textarea id="ar-ext" className="ic-textarea" rows={3} value={plain(cur.externalReplyMessage ?? "")} onChange={(e) => set({ externalReplyMessage: asHtml(e.target.value) })} />
            </div>
          )}
          <div>
            <button type="button" className="ic-btn ic-btn-primary" disabled={!draft || busy} onClick={save}>{t("saveAutoReplies")}</button>
          </div>
        </div>
      )}
    </Card>
  );
}

interface SessionInfo { id: string; clientId?: string; createdDateTime?: string; lastRefreshDateTime?: string; expiresDateTime?: string; current?: boolean }

function Security() {
  const t = useTranslations("settings");
  const f = useFormatters();
  const accountUrl = useAccountUrl();
  const [confirm, setConfirm] = useState(false);
  const sessions = useSWR<{ value: SessionInfo[] }>("/api/sessions", async (u: string) => {
    const r = await fetch(u, { credentials: "same-origin" });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  });
  const tiles = [
    { key: "twoFactor", text: "twoFactorText", href: `${accountUrl}/#/account-security/signing-in` },
    { key: "passkeys", text: "passkeysText", href: `${accountUrl}/#/account-security/signing-in` },
    { key: "password", text: "passwordText", href: `${accountUrl}/#/account-security/signing-in` },
  ] as const;
  const when = (v?: string) => (v ? f.relative(new Date(v)) : "");
  return (
    <Card id="security" title={t("security")}>
      <div className={s.tiles}>
        {tiles.map((x) => (
          <div key={x.key} className={s.tile}>
            <div className={s.tileHead}>
              <strong>{t(x.key)}</strong>
              <span className="ic-badge">{t("statusManaged")}</span>
            </div>
            <span className="ic-muted" style={{ fontSize: 14 }}>{t(x.text)}</span>
            <a href={x.href} target="_blank" rel="noopener noreferrer" className={s.tileLink}>{t("manageInKeycloak")}</a>
          </div>
        ))}
      </div>
      <div id="s-devices" className={s.sessions}>
        <div className={s.sessionsHead}>
          <h3 className={s.subTitle}>{t("activeSessions")}</h3>
          <button type="button" className="ic-btn ic-btn-danger" onClick={() => setConfirm(true)}><LogOut />{t("signOutEverywhere")}</button>
        </div>
        <p className="ic-hint">{t("sessionsHint")}</p>
        {sessions.error ? <p className="ic-hint">{t("sessionsUnavailable")}</p> : !sessions.data ? <SkeletonRows rows={2} /> : !sessions.data.value?.length ? (
          <p className="ic-hint" style={{ padding: "10px 0" }}>{t("noSessions")}</p>
        ) : (
          <div className="ic-table-wrap">
            <table className={`ic-table ${s.sessionTable}`}>
              <thead>
                <tr><th>{t("sessionClient")}</th><th>{t("sessionSince")}</th><th>{t("sessionLast")}</th><th>{t("sessionUntil")}</th><th><span className="ic-sr">{t("thisDevice")}</span></th></tr>
              </thead>
              <tbody>
                {sessions.data.value.map((x) => (
                  <tr key={x.id}>
                    <td style={{ fontWeight: 500 }}>{x.clientId === "idiotencloud-web" ? t("clientNames.idiotencloud-web") : t("clientNames.other", { client: x.clientId ?? x.id })}</td>
                    <td className="ic-muted">{when(x.createdDateTime)}</td>
                    <td className="ic-muted">{when(x.lastRefreshDateTime)}</td>
                    <td className="ic-muted">{x.expiresDateTime ? f.dateTime(new Date(x.expiresDateTime)) : ""}</td>
                    <td style={{ textAlign: "end" }}>
                      {x.current ? (
                        <form method="post" action="/api/auth/logout" style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                          <span className={s.here}>{t("thisDevice")}</span>
                          <button type="submit" className="ic-btn ic-btn-danger ic-btn-sm">{t("signOutHere")}</button>
                        </form>
                      ) : <span className="ic-label">{t("otherDevice")}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {confirm && (
        <ConfirmDialog
          title={t("signOutEverywhereTitle")}
          text={t("signOutEverywhereText")}
          confirmLabel={t("signOutEverywhere")}
          danger
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            await fetch("/api/sessions", { method: "DELETE", credentials: "same-origin" });
            window.location.assign("/signed-out");
          }}
        />
      )}
    </Card>
  );
}

function Calendar() {
  const t = useTranslations("settings");
  const f = useFormatters();
  const weekday = useMemo(() => {
    // 2024-01-01 war ein Montag: Tag firstDay (1 = Mo … 7 = So)
    const d = new Date(Date.UTC(2024, 0, f.week.firstDay, 12));
    return new Intl.DateTimeFormat(f.locale, { weekday: "long", timeZone: "UTC" }).format(d);
  }, [f.week.firstDay, f.locale]);
  return (
    <Card title={t("calendarSettings")}>
      <dl className={s.dl}>
        <dt>{t("weekStart")}</dt>
        <dd>{t("fromLanguage", { value: weekday })}</dd>
        <dt>{t("timeFormat")}</dt>
        <dd>{t("fromLanguage", { value: t(f.hour12 ? "timeFormat12" : "timeFormat24") })} · {f.time(f.now)}</dd>
      </dl>
    </Card>
  );
}

function Simple({ id, title, text, children }: { id: string; title: string; text: string; children?: ReactNode }) {
  return (
    <Card id={id} title={title}>
      <p className="ic-muted" style={{ fontSize: 14 }}>{text}</p>
      {children && <div style={{ marginTop: 12 }}>{children}</div>}
    </Card>
  );
}
