import { redirect } from "next/navigation";
import { Suspense } from "react";
import { AdminShell } from "@/components/admin/AdminShell";
import { ShellProvider } from "@/components/shell/ShellContext";
import { SwrProvider } from "@/components/SwrProvider";
import { ToastProvider } from "@/components/ui/overlay";
import { availableLocales } from "@/i18n/locales";
import { isAdmin } from "@/lib/server/admin";
import { fernErlaubt } from "@/lib/server/fern";
import { getSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// Admin Center (Entwurf Admin/AdminAddUser/AdminSpaces): dunkle Kopfzeile, eigene Navigation, ohne App-Leiste.
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const s = await getSession();
  if (!s) redirect("/api/auth/login");
  // nur Mitglieder einer Admin-Gruppe (wie die Graph); alle anderen landen auf der Startseite
  if (!isAdmin(s)) redirect("/");
  const user = { name: s.user.name, email: s.user.email, username: s.user.username, admin: true, sessions: fernErlaubt(s) };
  return (
    <SwrProvider>
      <ShellProvider user={user} locales={availableLocales()}>
        <ToastProvider>
          <Suspense>
            <AdminShell>{children}</AdminShell>
          </Suspense>
        </ToastProvider>
      </ShellProvider>
    </SwrProvider>
  );
}
