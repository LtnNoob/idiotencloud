import { getTranslations } from "next-intl/server";
import { OpenCodeSettingsView } from "@/components/opencode/OpenCodeSettingsView";

export async function generateMetadata() {
  const t = await getTranslations("opencode.settings");
  return { title: t("title") };
}

export default function OpenCodeSettingsPage() {
  return <OpenCodeSettingsView />;
}
