// App-Verzeichnis der Suite: App-Leiste, App-Starter, Titel in der Suite-Leiste.
// Symbole sind die Pfade aus dem Workspace-Entwurf (24er-Raster, Strich).
export type AppId =
  | "home" | "mail" | "calendar" | "chat" | "meet" | "files" | "sites" | "tasks" | "opencode" | "admin"
  | "people" | "notes" | "search" | "settings" | "document" | "spreadsheet" | "presentation" | "sessions" | "cloudpc" | "approvals";

export interface AppDef {
  id: AppId;
  href: string;
  icon: string;
  /** CSS-Farbe der Kachel im App-Starter */
  tile: string;
  rail?: boolean;
  launcher?: boolean;
  /** nach Entwurf gebaut, Anbindung folgt: nirgends angezeigt, Seite leitet zur Startseite */
  soon?: boolean;
  /** Ziel liegt ausserhalb der Suite: öffnet in einem neuen Tab */
  external?: boolean;
}

/** Kasm Workspaces (Cloud-PC); nur im Heimnetz bzw. per VPN erreichbar */
export const KASM_URL = "https://kasm.wolke.internal/";

export const ICONS = {
  home: "m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 22V12h6v10",
  mail: "M2 6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zm20 1-10 6L2 7",
  calendar: "M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM16 2v4M8 2v4M3 10h18",
  chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  meet: "m22 8-6 4 6 4V8zM4 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z",
  files: "M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
  sites: "M3 21h18M5 21V7l7-4 7 4v14M9 21v-6h6v6M9 10h.01M15 10h.01",
  tasks: "M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11",
  opencode: "m4 17 6-6-6-6M12 19h8",
  admin: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  people: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  notes: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h8M8 9h2",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  document: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5",
  spreadsheet: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM3 9h18M3 15h18M9 3v18",
  presentation: "M2 4h20M4 4v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V4M12 17v4M8 21h8",
  sessions: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8 21h8M12 17v4M7 8l3 2-3 2M12 12h4",
  /** Freigaben: Schild mit Haken */
  approvals: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4",
  cloudpc: "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8 21h8M12 17v4M8 7h3v3H8zM13 7h3v3h-3zM8 12h3M13 12h3",
} as const;

const T = {
  blue: "hsl(var(--tile-doc))",
  steel: "hsl(var(--tile-mail))",
  green: "hsl(var(--tile-sheet))",
  clay: "hsl(var(--tile-slide))",
  purple: "hsl(var(--tile-note))",
  teal: "hsl(var(--tile-teal))",
  amber: "hsl(var(--tile-amber))",
  slate: "hsl(var(--tile-slate))",
  code: "hsl(var(--tile-code))",
};

export const APPS: AppDef[] = [
  { id: "home", href: "/", icon: ICONS.home, tile: T.steel, rail: true },
  { id: "mail", href: "/mail", icon: ICONS.mail, tile: T.steel, rail: true, launcher: true },
  { id: "calendar", href: "/calendar", icon: ICONS.calendar, tile: T.blue, rail: true, launcher: true },
  { id: "files", href: "/files", icon: ICONS.files, tile: T.teal, rail: false, launcher: true },
  { id: "document", href: "/files?new=document", icon: ICONS.document, tile: T.blue, launcher: true },
  { id: "spreadsheet", href: "/files?new=spreadsheet", icon: ICONS.spreadsheet, tile: T.green, launcher: true },
  { id: "presentation", href: "/files?new=presentation", icon: ICONS.presentation, tile: T.clay, launcher: true },
  { id: "chat", href: "/chat", icon: ICONS.chat, tile: T.purple, rail: true, launcher: true, soon: true },
  { id: "meet", href: "/chat?view=meet", icon: ICONS.meet, tile: T.purple, launcher: true, soon: true },
  { id: "tasks", href: "/tasks", icon: ICONS.tasks, tile: T.amber, launcher: true },
  { id: "sites", href: "/sites", icon: ICONS.sites, tile: T.amber, launcher: true, soon: true },
  { id: "opencode", href: "/opencode", icon: ICONS.opencode, tile: T.code, launcher: true },
  /** Meine Sitzungen: eigene Claude-Code-Sitzungen über den Begleiter, nur für freigeschaltete Personen */
  { id: "sessions", href: "/sitzungen", icon: ICONS.sessions, tile: T.code, launcher: true },
  /** Cloud-PC: Kasm (Windows-PC Zielrechner und Linux-Desktops), Anmeldung per SSO; was jemand sieht, regeln die Kasm-Gruppen */
  /** Seit dem Tunnel (apps/tunnel) eine eigene Seite: für freigeschaltete Personen der Tunnel aus dem Browser, sonst der Hinweis auf Kasm */
  { id: "cloudpc", href: "/cloudpc", icon: ICONS.cloudpc, tile: T.slate, launcher: true },
  /** Freigaben: was angeschlossene MCP-Clients (Connector) im eigenen Namen senden wollen, bestätigt die Person hier */
  { id: "approvals", href: "/freigaben", icon: ICONS.approvals, tile: T.slate, launcher: true },
  { id: "admin", href: "/admin", icon: ICONS.admin, tile: T.slate, launcher: true },
  { id: "people", href: "/people", icon: ICONS.people, tile: T.steel, launcher: true },
  { id: "notes", href: "/notes", icon: ICONS.notes, tile: T.purple, launcher: true },
  { id: "search", href: "/search", icon: ICONS.search, tile: T.steel },
  { id: "settings", href: "/settings", icon: ICONS.settings, tile: T.slate },
];

/** Reihenfolge der App-Leiste wie im Entwurf */
export const RAIL: AppId[] = ["home", "mail", "calendar", "chat", "files", "sites", "tasks", "opencode", "sessions", "admin"];
/** Reihenfolge im App-Starter wie im Entwurf (+ Personen, Notizen) */
export const LAUNCHER: AppId[] = ["mail", "calendar", "files", "document", "spreadsheet", "presentation", "chat", "meet", "tasks", "sites", "opencode", "sessions", "cloudpc", "approvals", "admin", "people", "notes"];

export const app = (id: AppId) => APPS.find((a) => a.id === id)!;

/**
 * Für die Person sichtbar: nur Apps mit Funktion (keine "soon"-Entwürfe), Admin Center nur für Admins,
 * Meine Sitzungen nur für freigeschaltete Personen (FERN_SITZUNGEN_BENUTZER, lib/server/fern.ts).
 */
export const visibleFor = (user: { admin?: boolean; sessions?: boolean }) => (id: AppId) =>
  !app(id).soon && (id !== "admin" || !!user.admin) && (id !== "sessions" || !!user.sessions);

/** App zu einem Pfad (für Titel und aktiven Eintrag in der Leiste). */
export function appForPath(pathname: string): AppId {
  const seg = pathname.split("/")[1] ?? "";
  if (!seg) return "home";
  if (seg === "office") return "files";
  const hit = APPS.find((a) => a.href === `/${seg}`);
  return hit?.id ?? "home";
}

/** Der aktive Eintrag in der App-Leiste (Personen/Notizen gehören zu keinem eigenen Eintrag). */
export function railFor(id: AppId): AppId | undefined {
  if (RAIL.includes(id)) return id;
  // Personen haben im Entwurf keinen eigenen Eintrag in der App-Leiste: nichts markieren
  if (id === "notes" || id === "document" || id === "spreadsheet" || id === "presentation") return "files";
  return undefined;
}
