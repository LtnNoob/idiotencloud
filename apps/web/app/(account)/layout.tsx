import { redirect } from "next/navigation";
import { AccountShell } from "@/components/settings/AccountShell";
import { ShellProvider } from "@/components/shell/ShellContext";
import { SwrProvider } from "@/components/SwrProvider";
import { ToastProvider } from "@/components/ui/overlay";
import { availableLocales } from "@/i18n/locales";
import { serverConfig } from "@/lib/server/config";
import { isAdmin } from "@/lib/server/admin";
import { fernErlaubt } from "@/lib/server/fern";
import { getSession } from "@/lib/server/session";

export const dynamic = "force-dynamic";

// Kontoseiten (Entwurf Settings): eigene Kopfzeile "Zurück zur Suite", ohne App-Leiste.
export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  const s = await getSession();
  if (!s) redirect("/api/auth/login");
  const user = { name: s.user.name, email: s.user.email, username: s.user.username, admin: isAdmin(s), sessions: fernErlaubt(s) };
  return (
    <SwrProvider>
      <ShellProvider user={user} locales={availableLocales()}>
        <ToastProvider>
          <AccountShell accountUrl={`${serverConfig.issuer}/account`}>{children}</AccountShell>
        </ToastProvider>
      </ShellProvider>
    </SwrProvider>
  );
}
