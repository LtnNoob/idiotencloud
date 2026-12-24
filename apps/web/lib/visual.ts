// Gemeinsame Darstellungshilfen: Initialen, Avatar-Farben, Dateityp-Kacheln.

const AVATAR = ["--tile-note", "--tile-mail", "--tile-sheet", "--tile-slide", "--tile-slate", "--tile-teal", "--tile-amber", "--tile-doc"];

export function initials(name: string | null | undefined, fallback = "?"): string {
  const n = (name ?? "").replace(/<.*>/, "").replace(/["']/g, "").trim();
  if (!n) return fallback;
  const base = n.includes("@") ? n.split("@")[0].replace(/[._-]+/g, " ") : n;
  const parts = base.split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1][0] : (parts[0]?.[1] ?? "");
  return (first + last).toUpperCase() || fallback;
}

export function avatarColor(key: string | null | undefined): string {
  let h = 0;
  for (const ch of key ?? "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(var(${AVATAR[h % AVATAR.length]}))`;
}

export type FileKind = "folder" | "document" | "spreadsheet" | "presentation" | "drawing" | "pdf" | "image" | "video" | "audio" | "archive" | "code" | "text" | "note" | "file";

const EXT: Record<string, FileKind> = {
  doc: "document", docx: "document", odt: "document", rtf: "document", dotx: "document", ott: "document",
  xls: "spreadsheet", xlsx: "spreadsheet", ods: "spreadsheet", csv: "spreadsheet", ots: "spreadsheet",
  ppt: "presentation", pptx: "presentation", odp: "presentation", otp: "presentation",
  odg: "drawing", svg: "image",
  pdf: "pdf",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", heic: "image", bmp: "image",
  mp4: "video", mov: "video", webm: "video", mkv: "video",
  mp3: "audio", wav: "audio", ogg: "audio", flac: "audio", m4a: "audio",
  zip: "archive", gz: "archive", tar: "archive", "7z": "archive", rar: "archive",
  md: "note",
  txt: "text", log: "text",
  yaml: "code", yml: "code", json: "code", js: "code", ts: "code", tsx: "code", py: "code", sh: "code", xml: "code", html: "code", css: "code", toml: "code", ini: "code",
};

export const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");

export function fileKind(name: string, isFolder = false): FileKind {
  if (isFolder) return "folder";
  return EXT[extOf(name)] ?? "file";
}

/** Buchstabe und Farbe der Dateikachel wie im Entwurf (W/C/P …). */
export function fileTile(name: string, isFolder = false): { letter: string; color: string; kind: FileKind } {
  const kind = fileKind(name, isFolder);
  const map: Partial<Record<FileKind, [string, string]>> = {
    folder: ["", "--tile-folder"],
    document: ["W", "--tile-doc"],
    spreadsheet: ["C", "--tile-sheet"],
    presentation: ["P", "--tile-slide"],
    drawing: ["D", "--tile-slide"],
    pdf: ["PDF", "--tile-pdf"],
    note: ["N", "--tile-note"],
    image: ["", "--tile-teal"],
    video: ["", "--tile-note"],
    audio: ["", "--tile-note"],
    archive: ["", "--tile-file"],
  };
  const [letter, color] = map[kind] ?? [(extOf(name)[0] ?? name[0] ?? "?").toUpperCase(), "--tile-file"];
  return { letter, color: `hsl(var(${color}))`, kind };
}

/** Office-Dateien, die in Euro-Office öffnen. */
export const isOfficeFile = (name: string) => ["document", "spreadsheet", "presentation", "drawing"].includes(fileKind(name));
