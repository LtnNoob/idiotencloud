// Zeitzone des Benutzers: mailboxSettings.timeZone kann ein Windows-Name sein ("W. Europe Standard Time").
const WINDOWS: Record<string, string> = {
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "E. Europe Standard Time": "Europe/Chisinau",
  "FLE Standard Time": "Europe/Kiev",
  "GTB Standard Time": "Europe/Bucharest",
  "Russian Standard Time": "Europe/Moscow",
  "Turkey Standard Time": "Europe/Istanbul",
  "Israel Standard Time": "Asia/Jerusalem",
  "Arab Standard Time": "Asia/Riyadh",
  "Arabian Standard Time": "Asia/Dubai",
  "India Standard Time": "Asia/Kolkata",
  "China Standard Time": "Asia/Shanghai",
  "Tokyo Standard Time": "Asia/Tokyo",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles",
  UTC: "UTC",
  "Coordinated Universal Time": "UTC",
};

export const DEFAULT_TIMEZONE = "Europe/Berlin";

export function toIanaZone(tz: string | undefined | null): string | undefined {
  if (!tz) return undefined;
  const mapped = WINDOWS[tz] ?? tz;
  try {
    new Intl.DateTimeFormat("en", { timeZone: mapped });
    return mapped;
  } catch {
    return undefined;
  }
}
