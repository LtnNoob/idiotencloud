import { getTranslations } from "next-intl/server";
import { SettingsView } from "@/components/settings/SettingsView";

export async function generateMetadata() {
  const t = await getTranslations("settings");
  return { title: t("title") };
}

export default function SettingsPage() {
  return <SettingsView />;
}
