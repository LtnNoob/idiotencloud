// Web-App-Manifest (/manifest.webmanifest): nötig, damit die IdiotenCloud auf dem iPhone zum Home-Bildschirm
// hinzugefügt werden kann – erst dann erlaubt iOS Meldungen per Web Push.
import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "IdiotenCloud",
    short_name: "IdiotenCloud",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
  };
}
