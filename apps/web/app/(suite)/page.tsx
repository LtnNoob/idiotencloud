import { getTranslations } from "next-intl/server";
import { HomeView } from "@/components/home/HomeView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("home") };
}

export default function HomePage() {
  return <HomeView />;
}
