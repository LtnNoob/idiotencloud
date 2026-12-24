import { redirect } from "next/navigation";

// Chat/Besprechungen sind nur nach Entwurf gebaut (components/chat), ohne Anbindung: nicht anzeigen (apps.ts soon)
export default function ChatPage() {
  redirect("/");
}