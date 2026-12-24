"use client";
// Dienstzustand je angebundenem Dienst aus der Graph (/admin/serviceAnnouncement/healthOverviews, wie Microsoft):
// Keycloak, Verzeichnis, AD, Mail, Kalender, Dateien, Datenbank. Ältere Graph ohne diese Route: Einzelprüfungen aus /readyz.
import { RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { SkeletonRows } from "@/components/ui/basics";
import { useFormatters } from "@/lib/format";
import { GraphError, useGraph } from "@/lib/graph";
import s from "./Admin.module.css";

interface Overview {
  id: string;
  service: string;
  status: "serviceOperational" | "serviceDegradation" | "serviceInterruption" | string;
  "@idiotencloud.product"?: string;
  "@wolke.exampletail"?: string | null;
  "@idiotencloud.latencyMs"?: number;
  "@idiotencloud.checkedDateTime"?: string;
}
interface Ready { ok: boolean; checks: Record<string, string> }
type Row = { key: string; name: string; product?: string; state: "ok" | "degraded" | "error"; detail?: string | null };

const KNOWN = new Set(["identity", "directory", "activeDirectory", "mail", "calendar", "files", "database"]);

export function HealthCard({ wide = false }: { wide?: boolean }) {
  const t = useTranslations("admin");
  const f = useFormatters();
  const q = useGraph<{ value: Overview[] }>("/admin/serviceAnnouncement/healthOverviews", { refreshInterval: 60_000, revalidateOnFocus: false, shouldRetryOnError: false });
  const legacy = q.error instanceof GraphError && (q.error.status === 404 || q.error.status === 501);
  // /readyz liegt neben /v1.0; antwortet mit 503, wenn eine Prüfung scheitert (Körper trotzdem lesbar)
  const r = useGraph<Ready>(legacy ? "/api/graph/readyz" : null, {
    refreshInterval: 60_000,
    fetcher: async (u: string) => {
      const res = await fetch(u, { credentials: "same-origin" });
      if (!res.ok && res.status !== 503) throw new Error(String(res.status));
      return res.json();
    },
  });

  const rows: Row[] = [];
  let checked: Date | undefined;
  if (q.data) {
    rows.push({ key: "graph", name: t("healthGraph"), product: "IdiotenCloud Graph", state: "ok" });
    for (const o of q.data.value) {
      const state = o.status === "serviceOperational" ? "ok" : o.status === "serviceDegradation" ? "degraded" : "error";
      const slow = state === "degraded" && o["@idiotencloud.latencyMs"] ? t("healthSlow", { ms: f.number(o["@idiotencloud.latencyMs"]) }) : null;
      rows.push({ key: o.id, name: KNOWN.has(o.id) ? t(`healthServices.${o.id}`) : o.service, product: o["@idiotencloud.product"], state, detail: slow ?? o["@wolke.exampletail"] });
      const c = o["@idiotencloud.checkedDateTime"] ? new Date(o["@idiotencloud.checkedDateTime"]) : undefined;
      if (c && (!checked || c > checked)) checked = c;
    }
  } else if (legacy && r.data) {
    rows.push({ key: "graph", name: t("healthGraph"), state: "ok", detail: t("healthReachable") });
    for (const [name, v] of Object.entries(r.data.checks ?? {})) rows.push({ key: name, name: t("healthCheck", { name }), state: v === "ok" ? "ok" : "error", detail: v === "ok" ? undefined : v });
  } else if (q.error && !legacy) {
    rows.push({ key: "graph", name: t("healthGraph"), state: "error", detail: q.error instanceof GraphError && q.error.status === 403 ? t("forbidden") : String((q.error as Error).message) });
  }
  const loading = !q.data && !q.error || (legacy && !r.data && !r.error);
  const bad = rows.filter((x) => x.state !== "ok").length;

  return (
    <section className={`ic-card ${s.sideCard} ${wide ? s.wide : ""}`} aria-labelledby="health-h">
      <h2 id="health-h" className="ic-panel-title">{t("health")}</h2>
      {loading ? <SkeletonRows rows={4} /> : (
        <>
          <ul className={s.health} aria-describedby="health-sum">
            {rows.map((x) => (
              <li key={x.key}>
                <span className="ic-dot" style={{ background: x.state === "ok" ? "hsl(var(--success))" : x.state === "degraded" ? "hsl(var(--warning))" : "hsl(var(--danger))" }} />
                <span className={s.healthName}>
                  <span>{x.name}{x.product ? <span className="ic-label"> · {x.product}</span> : null}</span>
                  {x.detail && x.state !== "ok" && <span className="ic-label" style={{ overflowWrap: "anywhere" }}>{x.detail}</span>}
                </span>
                <span className={`ic-badge ${x.state === "ok" ? "ic-badge-success" : x.state === "degraded" ? "ic-badge-warning" : "ic-badge-danger"}`}>{t(`healthStates.${x.state}`)}</span>
              </li>
            ))}
            {legacy && r.data && !Object.keys(r.data.checks ?? {}).length && <li className="ic-label">{t("healthNoChecks")}</li>}
          </ul>
          <div className={s.healthMeta}>
            <span id="health-sum" role="status">{bad ? t("healthBad", { count: bad }) : t("healthAllOk")}{checked ? ` · ${t("healthChecked", { time: f.time(checked) })}` : ""}</span>
            {!legacy && <button type="button" className="ic-iconbtn ic-iconbtn-sm" aria-label={t("healthRefresh")} title={t("healthRefresh")} onClick={() => q.mutate()} disabled={q.isValidating}><RefreshCw /></button>}
          </div>
        </>
      )}
    </section>
  );
}
