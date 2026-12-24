// Beispielinhalte für die Vorschau "Chat & Besprechungen" (Anbindung folgt; Backend noch nicht entschieden).
// Personennamen stammen aus dem Entwurf; alle Texte kommen aus dem Sprachkatalog (Namensraum "chat").

export type Presence = "available" | "busy" | "away";

export const TEAM = { initials: "IT", tile: "--tile-teal" };

export const CHANNELS = [
  { key: "general", active: false, live: false },
  { key: "graphGateway", active: true, live: true },
  { key: "mailCutover", active: false, live: false },
  { key: "onCall", active: false, live: false },
] as const;

/** minutesAgo: relative Zeit, daraus formatiert die Ansicht Uhrzeit bzw. Wochentag über Intl */
export const CHATS = [
  { key: "jana", name: "Jana Keller", tile: "--tile-note", presence: "available" as Presence, minutesAgo: 25, unread: true },
  { key: "tobias", name: "Tobias Brandt", tile: "--tile-sheet", presence: "busy" as Presence, minutesAgo: 67, unread: false },
  { key: "lena", name: "Lena Wolf", tile: "--tile-slide", presence: "away" as Presence, minutesAgo: 60 * 50, unread: false },
  { key: "monitoring", name: "Monitoring Bot", tile: "--tile-file", presence: "available" as Presence, minutesAgo: 60 * 52, unread: false },
];

export interface SamplePost {
  key: "post1" | "post2" | "post3";
  name: string;
  tile: string;
  minutesAgo: number;
  file?: string;
  reaction?: { kind: "plusOne" | "done"; count: number };
  replies?: { count: number; names: string[] };
}

export const POSTS: SamplePost[] = [
  { key: "post1", name: "Jana Keller", tile: "--tile-note", minutesAgo: 230, reaction: { kind: "plusOne", count: 3 }, replies: { count: 4, names: ["Tobias", "Alex"] } },
  { key: "post2", name: "Tobias Brandt", tile: "--tile-sheet", minutesAgo: 25, file: "Cutover-Runbook.odt" },
  { key: "post3", name: "Alex Nordmann", tile: "--tile-slate", minutesAgo: 8, reaction: { kind: "done", count: 2 } },
];
