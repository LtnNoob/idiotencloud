"use client";
// Admin Center → Sicherheit & Anmeldung: Mail-Zugang der Graph (/admin/idiotencloud/mailAccess).
// Standard: die Graph hat nur ein App-Passwort je Anmeldung einer Person. Der Dauer-Zugang (ein Passwort je Postfach,
// das ohne Anmeldung gilt) ist aus; wer ihn einschaltet, liest vorher die Warnung und bestätigt sie ausdrücklich –
// die Graph nimmt das Einschalten ohne diese Bestätigung nicht an.
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { SkeletonRows } from "@/components/ui/basics";
import { Dialog, useToast } from "@/components/ui/overlay";
import { useFormatters } from "@/lib/format";
import { GraphError, graph, useGraph } from "@/lib/graph";
import s from "./Admin.module.css";

interface MailAccess {
  standingAccessEnabled: boolean;
  lastModifiedDateTime: string | null;
  lastModifiedBy: string | null;
  subscriptionsNeedingStandingAccess: number;
  sessionPasswords: number;
}

const PATH = "/admin/idiotencloud/mailAccess";

export function MailAccessCard() {
  const t = useTranslations("admin.mailAccess");
  const tc = useTranslations("common");
  const f = useFormatters();
  const toast = useToast();
  const q = useGraph<MailAccess>(PATH, { revalidateOnFocus: false, shouldRetryOnError: false });
  const [ask, setAsk] = useState<"on" | "off" | null>(null);
  const [gelesen, setGelesen] = useState(false);
  const [busy, setBusy] = useState(false);
  const on = q.data?.standingAccessEnabled === true;

  async function umschalten(ein: boolean) {
    setBusy(true);
    try {
      const neu = await graph<MailAccess>(PATH, { method: "PATCH", body: { standingAccessEnabled: ein, ...(ein ? { acknowledgeRisk: true } : {}) } });
      await q.mutate(neu, { revalidate: false });
      toast("success", ein ? t("toastOn") : t("toastOff"));
      setAsk(null);
    } catch (e) {
      toast("error", e instanceof GraphError ? e.message : String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }
  const schliessen = () => { if (!busy) { setAsk(null); setGelesen(false); } };

  return (
    <section className={`ic-card ${s.sideCard} ${s.wide}`} aria-labelledby="mailaccess-h">
      <h2 id="mailaccess-h" className="ic-panel-title">{t("title")}</h2>
      {q.error ? (
        <p role="alert" style={{ fontSize: 14, color: "hsl(var(--danger))" }}>{q.error.status === 403 ? t("forbidden") : q.error.message}</p>
      ) : !q.data ? <SkeletonRows rows={3} /> : (
        <>
          <p style={{ fontSize: 14, marginBottom: 16 }}>{t("intro")}</p>
          <ul className={s.health} style={{ marginBottom: 20 }}>
            <li>
              <ShieldCheck size={18} aria-hidden="true" style={{ color: "hsl(var(--success))", flex: "none" }} />
              <span className={s.healthName}>
                <span>{t("perSignIn")}</span>
                <span className="ic-label">{t("perSignInHint", { count: q.data.sessionPasswords })}</span>
              </span>
              <span className="ic-badge ic-badge-success">{t("always")}</span>
            </li>
            <li>
              <ShieldAlert size={18} aria-hidden="true" style={{ color: on ? "hsl(var(--warning))" : "hsl(var(--muted-foreground))", flex: "none" }} />
              <span className={s.healthName}>
                <span id="standing-label">{t("standing")}</span>
                <span className="ic-label" id="standing-hint">{t("standingHint")}</span>
              </span>
              <button
                type="button" role="switch" className="ic-switch" aria-checked={on} aria-labelledby="standing-label" aria-describedby="standing-hint"
                disabled={busy} onClick={() => { setGelesen(false); setAsk(on ? "off" : "on"); }}
              />
            </li>
          </ul>
          {on && <p role="status" className="ic-badge ic-badge-warning" style={{ alignSelf: "flex-start", marginBottom: 12, whiteSpace: "normal" }}>{t("onNotice")}</p>}
          {!on && q.data.subscriptionsNeedingStandingAccess > 0 && <p role="status" className="ic-badge ic-badge-warning" style={{ alignSelf: "flex-start", marginBottom: 12, whiteSpace: "normal" }}>{t("offBlocked", { count: q.data.subscriptionsNeedingStandingAccess })}</p>}
          <div className={s.healthMeta}>
            <span>{q.data.lastModifiedDateTime ? t("changed", { time: `${f.date(new Date(q.data.lastModifiedDateTime))}, ${f.time(new Date(q.data.lastModifiedDateTime))}`, by: q.data.lastModifiedBy ?? "–" }) : t("neverChanged")}</span>
          </div>
        </>
      )}

      {ask === "on" && (
        <Dialog title={t("warnTitle")} onClose={schliessen} width={560} footer={<>
          <button type="button" className="ic-btn ic-btn-secondary" data-autofocus onClick={schliessen} disabled={busy}>{tc("cancel")}</button>
          <button type="button" className="ic-btn ic-btn-danger-solid" disabled={!gelesen || busy} onClick={() => void umschalten(true)}>{t("warnConfirm")}</button>
        </>}>
          <div style={{ fontSize: 14, display: "flex", flexDirection: "column", gap: 12 }}>
            <p>{t("warnLead")}</p>
            <ul style={{ paddingInlineStart: 20, display: "flex", flexDirection: "column", gap: 6 }}>
              <li>{t("warn1")}</li>
              <li>{t("warn2")}</li>
              <li>{t("warn3")}</li>
            </ul>
            <p>{t("warnNeeded")}</p>
            <label className="ic-check"><input type="checkbox" checked={gelesen} onChange={(e) => setGelesen(e.target.checked)} />{t("warnAck")}</label>
          </div>
        </Dialog>
      )}
      {ask === "off" && (
        <Dialog title={t("offTitle")} onClose={schliessen} width={520} footer={<>
          <button type="button" className="ic-btn ic-btn-secondary" onClick={schliessen} disabled={busy}>{tc("cancel")}</button>
          <button type="button" className="ic-btn ic-btn-primary" data-autofocus disabled={busy} onClick={() => void umschalten(false)}>{t("offConfirm")}</button>
        </>}>
          <div style={{ fontSize: 14, display: "flex", flexDirection: "column", gap: 12 }}>
            <p>{t("offLead")}</p>
            {q.data && q.data.subscriptionsNeedingStandingAccess > 0 && <p>{t("offSubs", { count: q.data.subscriptionsNeedingStandingAccess })}</p>}
          </div>
        </Dialog>
      )}
    </section>
  );
}
