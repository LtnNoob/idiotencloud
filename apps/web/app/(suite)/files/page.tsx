import { getTranslations } from "next-intl/server";
import { FilesView } from "@/components/files/FilesView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("files") };
}

export default function FilesPage() {
  return <FilesView />;
}
