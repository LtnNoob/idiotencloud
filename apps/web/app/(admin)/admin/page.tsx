import { getTranslations } from "next-intl/server";
import { UsersView } from "@/components/admin/UsersView";

export async function generateMetadata() {
  const t = await getTranslations("admin");
  return { title: t("usersTitle") };
}

export default function Page() {
  return <UsersView />;
}