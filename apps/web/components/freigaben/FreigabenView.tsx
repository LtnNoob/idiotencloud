"use client";
// Freigaben: was angeschlossene MCP-Clients (Connector für Claude, eigene Clients) im Namen der Person nach außen
// schicken wollen, führt die Graph erst aus, wenn die Person es hier bestätigt (Graph: mcp/pending.ts,
// /v1.0/me/approvals). Gezeigt wird der volle Inhalt des gespeicherten Auftrags – immer als Text, nie als HTML.
// Ein "für diesen Client nicht mehr fragen" gibt es bewusst nicht.
import { Check, ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { EmptyState, ErrorState, PathIcon, SkeletonRows } from "@/components/ui/basics";
import { useToast } from "@/components/ui/overlay";
import { ICONS } from "@/lib/apps";
import { useFormatters } from "@/lib/format";
import { graph, GraphError, revalidate, useGraph } from "@/lib/graph";
import s from "./Freigaben.module.css";

type State = "pending" | "approved" | "declined" | "expired" | "executed" | "failed";
interface Approval {
  id: string;
  tool: string;
  state: State;
  client: { id: string; name?: string };
  createdDateTime: string;
  expiresDateTime: string;
  decidedDateTime: string | null;
  reason: string | null;
  summary: { name: string; value: string }[];
  truncated: boolean;
  result: { text: string; isError: boolean } | null;
}

const PATH = "/me/approvals";
/** Abfragetakt für Liste und Zähler; zusätzlich beim Fokus (useGraph) */
const TAKT = 25_000;
const TOOLS = new Set(["send_mail", "send_draft", "reply_to_message", "create_event"]);
const FIELDS = new Set(["from", "to", "cc", "bcc", "replyTo", "subject", "body", "format", "attachments", "draftId", "inReplyTo", "replyAll", "organizer", "start", "end", "timeZone", "allDay", "location", "attendees"]);
const BADGE: Record<State, string> = { pending: "ic-badge-warning", approved: "ic-badge-info", declined: "", expired: "", executed: "ic-badge-success", failed: "ic-badge-danger" };

/** Zähler wartender Vorgänge in der Kopfleiste */
export function ApprovalsButton() {
  const t = useTranslations("approvals");
  const q = useGraph<{ pending: number }>(`${PATH}/count`, { refreshInterval: TAKT });
  const n = q.data?.pending ?? 0;
  const label = n > 0 ? t("openCount", { count: n }) : t("open");
  return (
    <Link href="/freigaben" className={`ic-barbtn ${s.bar}`} aria-label={label} title={label}>
      <PathIcon d={ICONS.approvals} size={18} />
      {n > 0 && <span className={s.count} aria-hidden="true">{n > 99 ? "99+" : n}</span>}
    </Link>
  );
}

export function FreigabenView() {
  const t = useTranslations("approvals");
  const q = useGraph<{ value: Approval[] }>(PATH, { refreshInterval: TAKT });
  const list = q.data?.value ?? [];
  const pending = list.filter((a) => a.state === "pending");
  const done = list.filter((a) => a.state !== "pending");

  return (
    <div className={s.page}>
      <header>
        <h1 className="ic-h2">{t("title")}</h1>
        <p className="ic-muted">{t("subtitle")}</p>
      </header>
      {q.error && !q.data ? <ErrorState error={q.error} onRetry={() => void q.mutate()} />
        : !q.data ? <SkeletonRows rows={3} />
        : (
          <>
            <section className={s.section} aria-label={t("pendingHeading")}>
              <h2 className="ic-h3">{t("pendingHeading")}</h2>
              {pending.length === 0
                ? <EmptyState compact icon={<ShieldCheck />} title={t("emptyTitle")} text={t("emptyText")} />
                : pending.map((a) => <Card key={a.id} a={a} />)}
              {pending.length > 0 && <p className="ic-label">{t("noRemember")}</p>}
            </section>
            {done.length > 0 && (
              <section className={s.section} aria-label={t("doneHeading")}>
                <h2 className="ic-h3">{t("doneHeading")}</h2>
                {done.map((a) => <Card key={a.id} a={a} />)}
              </section>
            )}
          </>
        )}
    </div>
  );
}

function Card({ a }: { a: Approval }) {
  const t = useTranslations("approvals");
  const f = useFormatters();
  const toast = useToast();
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const open = a.state === "pending";

  const decide = async (what: "approve" | "decline") => {
    setBusy(what);
    try {
      const r = await graph<Approval>(`${PATH}/${encodeURIComponent(a.id)}/${what}`, { method: "POST" });
      if (r.state === "executed") toast("success", t("toast.executed"));
      else if (r.state === "failed") toast("error", t("toast.failed"));
      else if (r.reason === "contentChanged") toast("error", t("toast.contentChanged"));
      else toast("info", t("toast.declined"));
    } catch (e) {
      toast("error", e instanceof GraphError && e.status === 409 ? t("toast.gone") : e instanceof GraphError ? e.message : String((e as Error)?.message ?? e));
    } finally {
      setBusy(null);
      void revalidate(PATH);
    }
  };

  const client = a.client.name ? `${a.client.name} (${a.client.id})` : a.client.id;
  const html = a.summary.some((x) => x.name === "format");
  return (
    <article className={`ic-card ic-card-pad ${s.card}`} data-state={a.state}>
      <div className={s.head}>
        <strong>{TOOLS.has(a.tool) ? t(`tools.${a.tool}`) : t("tools.other", { tool: a.tool })}</strong>
        <span className={`ic-badge ${BADGE[a.state]}`}>{a.reason === "contentChanged" ? t("toast.contentChanged") : t(`states.${a.state}`)}</span>
      </div>
      <p className="ic-label">
        {[t("requestedBy", { client }), t("requestedAt", { when: f.relative(new Date(a.createdDateTime)) }), open ? t("expiresAt", { time: f.time(new Date(a.expiresDateTime)) }) : ""].filter(Boolean).join(" · ")}
      </p>
      <dl className={s.fields}>
        {a.summary.map((x, i) => (
          <div key={`${x.name}-${i}`} className={s.field}>
            <dt className="ic-label">{FIELDS.has(x.name) ? t(`fields.${x.name}`) : x.name}</dt>
            {/* Inhalt aus fremder Hand: nur als Text */}
            <dd className={x.name === "body" ? s.body : s.value}>{x.value}</dd>
          </div>
        ))}
      </dl>
      {html && <p className="ic-label">{t("htmlNote")}</p>}
      {a.truncated && <p className="ic-label">{t("truncated")}</p>}
      {a.result && (a.state === "failed" || a.result.isError) && (
        <div className={s.field}>
          <span className="ic-label">{t("result")}</span>
          <pre className={s.result}>{a.result.text}</pre>
        </div>
      )}
      {open && (
        <div className={s.actions}>
          <button type="button" className="ic-btn ic-btn-primary" disabled={busy !== null} onClick={() => void decide("approve")}>
            <Check />{busy === "approve" ? t("working") : t("approve")}
          </button>
          <button type="button" className="ic-btn ic-btn-danger" disabled={busy !== null} onClick={() => void decide("decline")}>
            <X />{t("decline")}
          </button>
        </div>
      )}
    </article>
  );
}
