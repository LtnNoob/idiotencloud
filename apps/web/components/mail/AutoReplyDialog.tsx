"use client";
// Automatische Antworten (Abwesenheit) über /me/mailboxSettings (automaticRepliesSetting).
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ErrorBox, SkeletonRows } from "@/components/ui/basics";
import { Dialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { graph, graphDate, toGraphDateTime, useGraph } from "@/lib/graph";
import type { MailboxSettings } from "@/lib/types";

type Auto = NonNullable<MailboxSettings["automaticRepliesSetting"]>;

/** Date -> Wert für <input type="datetime-local"> in der Zone tz */
function localInput(d: Date | undefined, tz: string): string {
  if (!d) return "";
  return toGraphDateTime(d, tz).dateTime.slice(0, 16);
}

export function useMailboxSettings() {
  return useGraph<MailboxSettings>("/me/mailboxSettings");
}

export function AutoReplyDialog({ onClose }: { onClose: () => void }) {
  const t = useTranslations("mail.auto");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const q = useMailboxSettings();
  const [v, setV] = useState<Auto | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!q.data || v) return;
    const a = q.data.automaticRepliesSetting ?? { status: "disabled", externalAudience: "all", internalReplyMessage: "", externalReplyMessage: "" };
    setV(a);
    const now = f.now;
    setFrom(localInput(graphDate(a.scheduledStartDateTime) ?? now, f.timeZone));
    setTo(localInput(graphDate(a.scheduledEndDateTime) ?? new Date(now.getTime() + 7 * 86400000), f.timeZone));
  }, [q.data, v, f.now, f.timeZone]);

  async function save() {
    if (!v) return;
    setBusy(true);
    setError(null);
    try {
      const body: Auto = { ...v };
      if (v.status === "scheduled") {
        body.scheduledStartDateTime = { dateTime: `${from}:00`, timeZone: f.timeZone };
        body.scheduledEndDateTime = { dateTime: `${to}:00`, timeZone: f.timeZone };
      }
      await graph("/me/mailboxSettings", { method: "PATCH", body: { automaticRepliesSetting: body } });
      await q.mutate();
      toast("success", t("saved"));
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  const on = v?.status !== "disabled";
  return (
    <Dialog title={t("title")} onClose={onClose} width={620} footer={<>
      <button type="button" className="ic-btn ic-btn-secondary" onClick={onClose}>{tc("cancel")}</button>
      <button type="button" className="ic-btn ic-btn-primary" onClick={save} disabled={!v || busy}>{busy ? tc("saving") : tc("save")}</button>
    </>}>
      {!v ? (q.error ? <ErrorBox error={q.error} /> : <SkeletonRows rows={3} />) : (
        <>
          <p className="ic-hint">{t("intro")}</p>
          <div className="ic-check" style={{ fontWeight: 600 }}>
            <button type="button" role="switch" id="ar-enable" aria-checked={on} className="ic-switch" onClick={() => setV({ ...v, status: on ? "disabled" : "alwaysEnabled" })} aria-labelledby="ar-enable-label" />
            <span id="ar-enable-label" onClick={() => setV({ ...v, status: on ? "disabled" : "alwaysEnabled" })}>{t("enable")}</span>
          </div>
          <fieldset disabled={!on} style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 14, opacity: on ? 1 : 0.55 }}>
            <label className="ic-check">
              <input type="checkbox" checked={v.status === "scheduled"} onChange={(e) => setV({ ...v, status: e.target.checked ? "scheduled" : "alwaysEnabled" })} />
              {t("scheduled")}
            </label>
            {v.status === "scheduled" && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                <div className="ic-field"><label htmlFor="ar-from">{t("start")}</label><input id="ar-from" type="datetime-local" className="ic-input" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
                <div className="ic-field"><label htmlFor="ar-to">{t("end")}</label><input id="ar-to" type="datetime-local" className="ic-input" value={to} onChange={(e) => setTo(e.target.value)} /></div>
                <span className="ic-hint" style={{ gridColumn: "1 / -1" }}>{t("timeZone", { tz: f.timeZone })}</span>
              </div>
            )}
            <div className="ic-field">
              <label htmlFor="ar-int">{t("internal")}</label>
              <textarea id="ar-int" className="ic-textarea" rows={4} value={v.internalReplyMessage} onChange={(e) => setV({ ...v, internalReplyMessage: e.target.value })} />
            </div>
            <div className="ic-field">
              <label htmlFor="ar-aud">{t("audience")}</label>
              <select id="ar-aud" className="ic-select" value={v.externalAudience} onChange={(e) => setV({ ...v, externalAudience: e.target.value as Auto["externalAudience"] })}>
                <option value="none">{t("audienceNone")}</option>
                <option value="contactsOnly">{t("audienceContacts")}</option>
                <option value="all">{t("audienceAll")}</option>
              </select>
            </div>
            {v.externalAudience !== "none" && (
              <div className="ic-field">
                <label htmlFor="ar-ext">{t("external")}</label>
                <textarea id="ar-ext" className="ic-textarea" rows={4} value={v.externalReplyMessage} onChange={(e) => setV({ ...v, externalReplyMessage: e.target.value })} />
              </div>
            )}
          </fieldset>
          {error ? <ErrorBox error={error} /> : null}
        </>
      )}
    </Dialog>
  );
}
