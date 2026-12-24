import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import { TasksView } from "@/components/tasks/TasksView";

export async function generateMetadata() {
  const t = await getTranslations("apps");
  return { title: t("tasks") };
}

export default function TasksPage() {
  return (
    <Suspense>
      <TasksView />
    </Suspense>
  );
}
