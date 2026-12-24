import { getTranslations } from "next-intl/server";
import { FreigabenView } from "@/components/freigaben/FreigabenView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("approvals") };
}

// Freigaben: Aufträge angeschlossener MCP-Clients (Connector), die erst nach Bestätigung der Person ausgeführt werden
export default function FreigabenPage() {
  return <FreigabenView />;
}
