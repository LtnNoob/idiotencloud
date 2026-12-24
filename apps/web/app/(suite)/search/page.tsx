import { getTranslations } from "next-intl/server";
import { SearchView } from "@/components/search/SearchView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("search") };
}

export default function SearchPage() {
  return <SearchView />;
}
