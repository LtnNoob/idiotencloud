import { getTranslations } from "next-intl/server";
import { MailApp } from "@/components/mail/MailApp";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("mail") };
}

export default function MailPage() {
  return <MailApp />;
}
