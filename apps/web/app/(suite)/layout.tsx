import { redirect } from "next/navigation";
import { Suspense } from "react";
import { Shell } from "@/components/shell/Shell";
import { ShellProvider } from "@/components/shell/ShellContext";
import { ToastProvider } from "@/components/ui/overlay";
import { SwrProvider } from "@/components/SwrProvider";
import { availableLocales } from "@/i18n/locales";
import { isAdmin } from "@/lib/server/admin";
import { fernErlaubt } from "@/lib/server/fern";
import { getSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export default async function SuiteLayout({ children }: { children: React.ReactNode }) {
  const s = await getSession();
  if (!s) redirect("/api/auth/login");
  const user = { name: s.user.name, email: s.user.email, username: s.user.username, admin: isAdmin(s), sessions: fernErlaubt(s) };
  return (
    <SwrProvider>
      <ShellProvider user={user} locales={availableLocales()}>
        <ToastProvider>
          <Suspense>
            <Shell>{children}</Shell>
          </Suspense>
        </ToastProvider>
      </ShellProvider>
    </SwrProvider>
  );
}
