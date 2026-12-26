import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AdminSection } from "@/components/admin/SoonSection";

// Nur Bereiche mit Funktion; die übrigen Entwurfs-Bereiche gibt es erst mit ihrer Anbindung (404)
const SECTIONS = new Set(["health", "security"]);

export async function generateMetadata({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  const t = await getTranslations("admin");
  return { title: SECTIONS.has(section) ? t(`nav.${section}`) : t("title") };
}

export default async function Page({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  // frühere Übersicht = gleiche Ansicht wie Benutzer
  if (section === "home") redirect("/admin");
  if (!SECTIONS.has(section)) notFound();
  return <AdminSection section={section} />;
}