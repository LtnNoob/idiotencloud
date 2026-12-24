import { getTranslations } from "next-intl/server";
import { ICONS } from "@/lib/apps";

export async function generateMetadata() {
  const t = await getTranslations("account");
  return { title: t("signedOutTitle") };
}

export default async function SignedOut({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const t = await getTranslations();
  const { error } = await searchParams;
  return (
    <main style={{ minHeight: "100dvh", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div className="ic-card ic-card-pad" style={{ width: "100%", maxWidth: 420, display: "flex", flexDirection: "column", gap: 14, alignItems: "flex-start" }}>
        <span className="ic-apptile" style={{ background: "hsl(var(--primary-strong))" }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={ICONS.home} /></svg>
        </span>
        <h1 className="ic-h1">{error ? t("account.signInFailed") : t("account.signedOutTitle")}</h1>
        <p style={{ color: "hsl(var(--muted-foreground))" }}>
          {error ? t("account.signInFailedText", { code: error }) : t("account.signedOutText")}
        </p>
        <a className="ic-btn ic-btn-primary ic-btn-lg" href="/api/auth/login?prompt=login">{t("account.signInAgain")}</a>
      </div>
    </main>
  );
}
