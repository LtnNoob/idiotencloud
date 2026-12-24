import { getTranslations } from "next-intl/server";
import { OfficeView } from "@/components/office/OfficeView";

export async function generateMetadata() {
  const t = await getTranslations("office");
  return { title: t("title") };
}

export default async function OfficePage({ params }: { params: Promise<{ driveId: string; itemId: string }> }) {
  const { driveId, itemId } = await params;
  return <OfficeView driveId={decodeURIComponent(driveId)} itemId={decodeURIComponent(itemId)} />;
}
