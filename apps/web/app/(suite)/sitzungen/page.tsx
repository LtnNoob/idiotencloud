import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { SitzungenView } from "@/components/sitzungen/SitzungenView";
import { fernErlaubt } from "@/lib/server/fern";
import { getSession } from "@/lib/server/session";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("sessions") };
}

// Meine Sitzungen: nur für freigeschaltete Personen (die Graph prüft zusätzlich jede Anfrage)
export default async function SitzungenPage() {
  const s = await getSession();
  if (!s) redirect("/api/auth/login");
  if (!fernErlaubt(s)) redirect("/");
  return <SitzungenView />;
}
