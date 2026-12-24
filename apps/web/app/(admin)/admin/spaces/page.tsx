import { getTranslations } from "next-intl/server";
import { SpacesView } from "@/components/admin/SpacesView";

export async function generateMetadata() {
  const t = await getTranslations("admin");
  return { title: t("spaces.title") };
}

export default function Page() {
  return <SpacesView />;
}