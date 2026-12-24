import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { CloudPcView } from "@/components/cloudpc/CloudPcView";
import { KASM_URL } from "@/lib/apps";
import { getSession } from "@/lib/server/session";
import { tunnelErlaubt } from "@/lib/server/tunnel";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("cloudpc") };
}

// Cloud-PC: für freigeschaltete Personen der Tunnel aus dem Browser (apps/tunnel); alle anderen bekommen wie bisher
// den Hinweis auf Kasm im Heimnetz. Die Graph prüft jede Anfrage selbst, der Pförtner jedes Gerät.
export default async function CloudPcPage() {
  const s = await getSession();
  if (!s) redirect("/api/auth/login");
  return <CloudPcView erlaubt={tunnelErlaubt(s)} kasmUrl={KASM_URL} />;
}
