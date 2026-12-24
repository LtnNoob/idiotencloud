import type { Metadata, Viewport } from "next";
import { Barlow, Barlow_Condensed } from "next/font/google";
import { cookies } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getTranslations } from "next-intl/server";
import { directionOf } from "@/i18n/locales";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/shell.css";

const barlow = Barlow({ subsets: ["latin", "latin-ext"], weight: ["400", "500", "600", "700"], variable: "--font-barlow", display: "swap" });
const barlowCondensed = Barlow_Condensed({ subsets: ["latin", "latin-ext"], weight: ["500", "600"], variable: "--font-barlow-condensed", display: "swap" });

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("meta");
  return {
    title: { default: t("productName"), template: t("titleTemplate", { page: "%s" }) },
    applicationName: t("productName"),
    icons: { icon: "/icon.svg" },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#4b6a8a" },
    { media: "(prefers-color-scheme: dark)", color: "#14202c" },
  ],
};

const MODES = new Set(["light", "dark", "system"]);
const ACCENTS = new Set(["blue", "indigo", "teal", "green", "orange", "pink"]);

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const store = await cookies();
  const locale = await getLocale();
  const mode = MODES.has(store.get("ic_mode")?.value ?? "") ? store.get("ic_mode")!.value : "light";
  const accent = store.get("ic_accent")?.value;
  return (
    <html
      lang={locale}
      dir={directionOf(locale)}
      data-mode={mode}
      data-accent={accent && ACCENTS.has(accent) ? accent : undefined}
      data-design="classic"
      className={`${barlow.variable} ${barlowCondensed.variable}`}
      suppressHydrationWarning
    >
      <body>
        <NextIntlClientProvider>{children}</NextIntlClientProvider>
      </body>
    </html>
  );
}
