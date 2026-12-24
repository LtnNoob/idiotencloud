import { redirect } from "next/navigation";

// Websites sind nur nach Entwurf gebaut (components/sites), ohne Anbindung: nicht anzeigen (apps.ts soon)
export default function SitesPage() {
  redirect("/");
}