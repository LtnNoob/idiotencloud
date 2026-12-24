// Freigabe für Claude Code ("Claude (eigenes Abo)"): Claude Code führt Werkzeuge selbst aus und fragt bei Werkzeugen, die
// nicht vorab erlaubt sind (Mail senden, Einladung …), über --permission-prompt-tool dieses MCP-Werkzeug. Es löst die
// bestehende Freigabe in der Oberfläche aus (assistant/hub.ts: Ereignis "permission.asked" in die laufende Unterhaltung)
// und wartet auf die Antwort der Person. Antwortformat laut Claude Code: {"behavior":"allow","updatedInput":…} oder
// {"behavior":"deny","message":…}.
// - Nur für den MCP-Zugang der Weiche (icmcp_…) und nur mit der Kennung der Unterhaltung (Kopf X-Igraph-Conversation, vom
//   Anbieter in die MCP-Konfiguration von Claude Code geschrieben); eigene MCP-Clients sehen das Werkzeug nicht.
// - Nur Werkzeuge der Graph, die nach außen senden, sind freigabefähig; alles andere wird abgelehnt. Ruft das Modell das
//   Werkzeug selbst auf, sieht die Person nur eine Frage – erlaubt wird dadurch nichts.
// Greppbar: "claude-abo freigabe angefragt|beantwortet" (assistant/hub.ts).
import { z } from "zod";
import { grantTicket } from "./pending.js";
import { approvalDetails, TOOLS, type ToolContext } from "./tools.js";

export const APPROVAL_TOOL = "request_approval";
export const CONVERSATION_HEADER = "x-igraph-conversation";
export const CONVERSATION = /^ses[A-Za-z0-9_-]{1,120}$/;

export type ApprovalHandler = (userId: string, conversation: string, tool: string, input: Record<string, unknown>) => Promise<boolean>;
let handler: ApprovalHandler | undefined;
export function setApprovalHandler(f: ApprovalHandler | undefined) {
  handler = f;
}

export const approvalInput = z.object({
  tool_name: z.string().max(200).describe("Name of the tool that wants to run"),
  input: z.record(z.string(), z.unknown()).default({}).describe("Arguments of that tool call"),
  tool_use_id: z.string().max(200).optional(),
});

const OUTWARD = new Set(TOOLS.filter((t) => t.outward).map((t) => t.name));
const answer = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }] });

/**
 * Antwort für Claude Code: nur nach ausdrücklicher Zustimmung der Person "allow". Gezeigt wird der Person, was wirklich
 * hinausgeht (approvalDetails: bei send_draft Empfänger, Betreff und Textanfang des Entwurfs, nicht nur seine Kennung);
 * lässt sich das nicht ermitteln, gibt es keine Frage und keine Freigabe. Claude Code bekommt die Eingabe unverändert zurück.
 */
export async function approve(userId: string, conversation: string, a: z.infer<typeof approvalInput>, ctx?: ToolContext) {
  const name = a.tool_name.startsWith("mcp__graph__") ? a.tool_name.slice("mcp__graph__".length) : "";
  if (!OUTWARD.has(name)) return answer({ behavior: "deny", message: "This tool cannot be approved here." });
  if (!handler) return answer({ behavior: "deny", message: "Approval is not available." });
  let shown: Record<string, unknown> | undefined = a.input ?? {};
  if (ctx) shown = await approvalDetails(ctx, name, a.input ?? {}).catch(() => undefined);
  if (!shown) return answer({ behavior: "deny", message: "The draft could not be loaded, so the user cannot be asked to approve sending it." });
  const ok = await handler(userId, conversation, name, shown).catch(() => false);
  // Nachweis für /mcp: genau dieser Aufruf (Person, Unterhaltung, Werkzeug, Argumente) ist erlaubt, einmal (mcp/pending.ts).
  // Ohne ihn führt /mcp ein Werkzeug mit Außenwirkung aus einer Claude-Code-Unterhaltung nicht aus.
  if (ok) grantTicket(userId, conversation, name, a.input ?? {});
  return ok ? answer({ behavior: "allow", updatedInput: a.input ?? {} }) : answer({ behavior: "deny", message: "The user declined. Do not retry; ask the user what to change instead." });
}
