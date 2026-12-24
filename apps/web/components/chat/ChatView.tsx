"use client";
// Chat & Besprechungen nach Entwurf Chat.dc.html – nur Ansicht, Anbindung folgt (Backend noch nicht entschieden).
import { Paperclip, PenSquare, Send, Video } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef } from "react";
import { FileTile, SoonBanner } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import { initials } from "@/lib/visual";
import { CHANNELS, CHATS, POSTS, TEAM, type Presence } from "./sample";
import s from "./Chat.module.css";

const PRESENCE: Record<Presence, string> = { available: "--success", busy: "--danger", away: "--warning" };

export function ChatView() {
  const t = useTranslations("chat");
  const f = useFormatters();
  const params = useSearchParams();
  const meet = params.get("view") === "meet";
  const meetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (meet) meetRef.current?.scrollIntoView({ block: "start" });
  }, [meet]);
  const ago = useMemo(() => (min: number) => new Date(f.now.getTime() - min * 60000), [f.now]);
  const when = (min: number) => {
    const d = ago(min);
    return f.isToday(d) ? f.time(d) : f.weekday(d);
  };

  return (
    <div className={s.page}>
      <section className={s.list} aria-label={t("conversations")}>
        <div className={s.listHead}>
          <h1 className={s.title}>{t("title")}</h1>
          <button type="button" className="ic-iconbtn" aria-label={t("newChat")} disabled><PenSquare /></button>
          <button type="button" className="ic-iconbtn" aria-label={t("meetNow")} disabled><Video /></button>
        </div>
        <span className="ic-section-label">{t("teams")}</span>
        <div className={s.team}>
          <span className={s.teamTile} style={{ background: `hsl(var(${TEAM.tile}))` }} aria-hidden="true">{TEAM.initials}</span>
          <span className="ic-ellipsis">{t("sample.team")}</span>
        </div>
        {CHANNELS.map((c) => (
          <span key={c.key} className={`${s.channel} ${c.active ? s.channelActive : ""}`} aria-current={c.active ? "true" : undefined}>
            <span className="ic-ellipsis" style={{ flex: 1 }}>{t(`sample.channels.${c.key}`)}</span>
            {c.live && <span className={s.live}><span aria-hidden="true" />{t("live")}</span>}
          </span>
        ))}
        <span className="ic-section-label" style={{ paddingBlockStart: 14 }}>{t("chats")}</span>
        {CHATS.map((c) => (
          <span key={c.key} className={s.chat}>
            <span className={s.avatar} style={{ background: `hsl(var(${c.tile}))` }} aria-hidden="true">
              {initials(c.name)}
              <span className={s.presence} style={{ background: `hsl(var(${PRESENCE[c.presence]}))` }} />
            </span>
            <span className="ic-sr">{t(`presence.${c.presence}`)}</span>
            <span className={s.chatText}>
              <span className={s.chatTop} style={{ fontWeight: c.unread ? 600 : 400 }}>
                <span className="ic-ellipsis" style={{ flex: 1 }}>{c.name}</span>
                <span className="ic-label">{when(c.minutesAgo)}</span>
              </span>
              <span className={`ic-ellipsis ${s.chatLast}`}>{t(`sample.last.${c.key}`)}</span>
            </span>
          </span>
        ))}
      </section>

      <main className={s.main}>
        <div className={s.head}>
          <span className={s.headTile} style={{ background: `hsl(var(${TEAM.tile}))` }} aria-hidden="true">{TEAM.initials}</span>
          <div className={s.headText}>
            <h2 className={s.headTitle}>{t("sample.channels.graphGateway")}</h2>
            <span className="ic-label">{t("channelMeta", { team: t("sample.team"), count: 5 })}</span>
          </div>
          <button type="button" className={`ic-btn ${s.joinBtn}`} disabled><Video />{t("joinRunning", { duration: "00:12:40" })}</button>
          <div role="tablist" aria-label={t("channelTabs")} className={`ic-tabs ic-tabs-md ${s.tabs}`}>
            <button type="button" role="tab" aria-selected="true" className="ic-tab">{t("tabs.posts")}</button>
            <button type="button" role="tab" aria-selected="false" className="ic-tab" disabled>{t("tabs.files")}</button>
            <button type="button" role="tab" aria-selected="false" className="ic-tab" disabled>{t("tabs.notes")}</button>
            <button type="button" role="tab" aria-selected="false" className="ic-tab" aria-label={t("tabs.add")} disabled>+</button>
          </div>
        </div>

        <div className={s.body}>
          <SoonBanner text={t("soon")} />
          <div ref={meetRef} className={`ic-card ${s.meeting} ${meet ? s.meetingFocus : ""}`}>
            <span className={s.meetingIcon} aria-hidden="true"><Video /></span>
            <div className={s.meetingText}>
              <div className={s.meetingTitle}>{t("meetingStarted", { channel: t("sample.channels.graphGateway") })}</div>
              <div className="ic-muted" style={{ fontSize: 13 }}>{t("meetingPeople", { names: f.list(["Tobias Brandt", "Jana Keller"]) })}</div>
            </div>
            <button type="button" className="ic-btn ic-btn-primary" disabled>{t("join")}</button>
          </div>

          {POSTS.map((p) => (
            <article key={p.key} className={`ic-card ${s.post}`}>
              <span className={s.postAvatar} style={{ background: `hsl(var(${p.tile}))` }} aria-hidden="true">{initials(p.name)}</span>
              <div className={s.postBody}>
                <div style={{ fontSize: 14 }}><b style={{ fontWeight: 600 }}>{p.name}</b> <span className="ic-label">{f.time(ago(p.minutesAgo))}</span></div>
                <p className={s.postText}>{t(`sample.posts.${p.key}`)}</p>
                {p.file && (
                  <span className={s.file}>
                    <FileTile name={p.file} size={26} />
                    <span className={s.fileText}>
                      <span style={{ fontSize: 14, fontWeight: 500 }}>{p.file}</span>
                      <span className="ic-label">{t("openInOffice")}</span>
                    </span>
                  </span>
                )}
                <div className={s.postActions}>
                  {p.reaction && <span className={s.reaction}>{t(`reactions.${p.reaction.kind}`, { count: p.reaction.count })}</span>}
                  {p.replies && <span className={s.replies}>{t("replies", { count: p.replies.count, names: f.list(p.replies.names) })}</span>}
                  <span className="ic-muted">{t("reply")}</span>
                </div>
              </div>
            </article>
          ))}
        </div>

        <form className={s.composer} onSubmit={(e) => e.preventDefault()}>
          <label htmlFor="chat-msg" className="ic-sr">{t("messageLabel", { channel: t("sample.channels.graphGateway") })}</label>
          <div className={s.composerBox}>
            <textarea id="chat-msg" rows={2} placeholder={t("composerPlaceholder")} disabled />
            <button type="button" className="ic-iconbtn" aria-label={t("attach")} disabled><Paperclip /></button>
            <button type="submit" className={`ic-btn ic-btn-primary ${s.send}`} aria-label={t("send")} disabled><Send /></button>
          </div>
        </form>
      </main>
    </div>
  );
}
