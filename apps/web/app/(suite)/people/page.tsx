import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { PeopleView } from "@/components/people/PeopleView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("people") };
}

export default function PeoplePage() {
  return (
    <Suspense>
      <PeopleView />
    </Suspense>
  );
}
