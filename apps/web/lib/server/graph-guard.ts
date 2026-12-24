// Schranken der BFF-Durchreiche (/api/graph/…): welche Pfade der Graph erreichbar sind und was sich einbetten lässt.
import "server-only";

/**
 * Nur die öffentliche API der Graph (/v1.0/…) und /readyz (Zustandskarte im Admin Center). Alles andere der Graph
 * (/internal, /mcp, /companion, /tunnel, /openapi.json …) ist über die Durchreiche nicht erreichbar; Segmente, die den
 * Pfad verlassen könnten (".", "..", leer, Backslash, Steuerzeichen), werden abgelehnt.
 */
export function allowedPath(path: string[]): boolean {
  if (!path.length || path.some((p) => p === "" || p === "." || p === ".." || /[\\\u0000-\u001f\u007f]/.test(p))) return false;
  if (path.length === 1 && path[0] === "readyz") return true;
  return path[0] === "v1.0" && path.length > 1;
}

/** Wege, die die Oberfläche als Bild/Medium/Download einbindet (Anhänge, Fotos, Dateiinhalte, Vorschaubilder, Sitzungsbilder). */
const MEDIA_PATH = /\/(attachments\/[^/]+\/\$value|photo\/\$value|photos\/[^/]+\/\$value|content|thumbnails\/.+|images\/[^/]+)$/;

/**
 * Lädt der Browser die Adresse nicht per fetch, sondern als Bild, Stil, Schrift, Rahmen oder Seite (Sec-Fetch-Dest),
 * dann nur für Medien-Wege. Sonst könnte fremdes HTML (z. B. eine Mail mit <img src="/api/graph/v1.0/…">) beliebige
 * GET-Anfragen im Namen der angemeldeten Person auslösen. Browser ohne diesen Kopf sind nicht betroffen (alt).
 */
export function allowedDestination(req: Request, path: string[]): boolean {
  const dest = req.headers.get("sec-fetch-dest");
  if (!dest || dest === "empty") return true;
  return MEDIA_PATH.test(`/${path.join("/")}`);
}
