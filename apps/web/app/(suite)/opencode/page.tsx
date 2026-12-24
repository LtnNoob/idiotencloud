import { getTranslations } from "next-intl/server";
import { OpenCodeView } from "@/components/opencode/OpenCodeView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("opencode") };
}

export default function OpenCodePage() {
  return <OpenCodeView />;
}
