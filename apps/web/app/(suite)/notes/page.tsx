import { getTranslations } from "next-intl/server";
import { NotesView } from "@/components/notes/NotesView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("notes") };
}

export default function NotesPage() {
  return <NotesView />;
}
