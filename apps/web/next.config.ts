import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // eigenständiger Server nur fürs Container-Abbild (Dockerfile setzt NEXT_OUTPUT); auf dem Entwicklungsserver weiter "next start"
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  // Sicherheits-Header; die CSP mit Nonce setzt proxy.ts je Anfrage
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          // wirkt nur über HTTPS; der Entwicklungsserver (http) ist davon nicht betroffen
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
        ],
      },
    ];
  },
};

export default withNextIntl(config);
