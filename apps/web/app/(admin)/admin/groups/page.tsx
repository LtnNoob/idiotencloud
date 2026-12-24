import { getTranslations } from "next-intl/server";
import { GroupsView } from "@/components/admin/GroupsView";

export async function generateMetadata() {
  const t = await getTranslations("admin");
  return { title: t("groupsTitle") };
}

export default function Page() {
  return <GroupsView />;
}