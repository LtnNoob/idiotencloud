import { getTranslations } from "next-intl/server";
import { AddUserView } from "@/components/admin/AddUserView";

export async function generateMetadata() {
  const t = await getTranslations("admin");
  return { title: t("add.title") };
}

export default function Page() {
  return <AddUserView />;
}