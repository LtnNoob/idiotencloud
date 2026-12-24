import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { CalendarView } from "@/components/calendar/CalendarView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("calendar") };
}

export default function CalendarPage() {
  return (
    <Suspense>
      <CalendarView />
    </Suspense>
  );
}
