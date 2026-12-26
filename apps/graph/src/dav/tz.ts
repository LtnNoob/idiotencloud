// Zeitzonen: Windows-Namen (Graph) <-> IANA (iCalendar), Wandzeit <-> UTC über Intl, VTIMEZONE aus den
// tatsächlichen Umstellungen (Intl/ICU) abgeleitet – damit stimmen auch Zonen der Südhalbkugel (Sommerzeit über
// den Jahreswechsel), Zonen mit Umstellung um Mitternacht (Santiago) und Zonen ohne Wochentagsregel.
import { BadRequest } from "../errors.js";
import { newComp, prop, val, type Comp } from "./ical.js";

/**
 * Windows-Zeitzone -> IANA, vollständige Liste nach CLDR windowsZones.xml (Gebiet "001").
 * Graph verwendet in dateTimeTimeZone.timeZone, originalStartTimeZone und recurrenceTimeZone diese Namen.
 */
const WIN_TO_IANA: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Aleutian Standard Time": "America/Adak",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Marquesas Standard Time": "Pacific/Marquesas",
  "Alaskan Standard Time": "America/Anchorage",
  "UTC-09": "Etc/GMT+9",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "UTC-08": "Etc/GMT+8",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time (Mexico)": "America/Mazatlan",
  "Mountain Standard Time": "America/Denver",
  "Yukon Standard Time": "America/Whitehorse",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Easter Island Standard Time": "Pacific/Easter",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time (Mexico)": "America/Cancun",
  "Eastern Standard Time": "America/New_York",
  "Haiti Standard Time": "America/Port-au-Prince",
  "Cuba Standard Time": "America/Havana",
  "US Eastern Standard Time": "America/Indiana/Indianapolis",
  "Turks And Caicos Standard Time": "America/Grand_Turk",
  "Paraguay Standard Time": "America/Asuncion",
  "Atlantic Standard Time": "America/Halifax",
  "Venezuela Standard Time": "America/Caracas",
  "Central Brazilian Standard Time": "America/Cuiaba",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "Tocantins Standard Time": "America/Araguaina",
  "E. South America Standard Time": "America/Sao_Paulo",
  "SA Eastern Standard Time": "America/Cayenne",
  "Argentina Standard Time": "America/Argentina/Buenos_Aires",
  "Greenland Standard Time": "America/Nuuk",
  "Montevideo Standard Time": "America/Montevideo",
  "Magallanes Standard Time": "America/Punta_Arenas",
  "Saint Pierre Standard Time": "America/Miquelon",
  "Bahia Standard Time": "America/Bahia",
  "UTC-02": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  UTC: "UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Sao Tome Standard Time": "Africa/Sao_Tome",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "Jordan Standard Time": "Asia/Amman",
  "GTB Standard Time": "Europe/Bucharest",
  "Middle East Standard Time": "Asia/Beirut",
  "Egypt Standard Time": "Africa/Cairo",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Syria Standard Time": "Asia/Damascus",
  "West Bank Standard Time": "Asia/Hebron",
  "South Africa Standard Time": "Africa/Johannesburg",
  "FLE Standard Time": "Europe/Kyiv",
  "Israel Standard Time": "Asia/Jerusalem",
  "South Sudan Standard Time": "Africa/Juba",
  "Kaliningrad Standard Time": "Europe/Kaliningrad",
  "Sudan Standard Time": "Africa/Khartoum",
  "Libya Standard Time": "Africa/Tripoli",
  "Namibia Standard Time": "Africa/Windhoek",
  "Arabic Standard Time": "Asia/Baghdad",
  "Turkey Standard Time": "Europe/Istanbul",
  "Arab Standard Time": "Asia/Riyadh",
  "Belarus Standard Time": "Europe/Minsk",
  "Russian Standard Time": "Europe/Moscow",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Volgograd Standard Time": "Europe/Volgograd",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Astrakhan Standard Time": "Europe/Astrakhan",
  "Azerbaijan Standard Time": "Asia/Baku",
  "Russia Time Zone 3": "Europe/Samara",
  "Mauritius Standard Time": "Indian/Mauritius",
  "Saratov Standard Time": "Europe/Saratov",
  "Georgian Standard Time": "Asia/Tbilisi",
  "Caucasus Standard Time": "Asia/Yerevan",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Ekaterinburg Standard Time": "Asia/Yekaterinburg",
  "Pakistan Standard Time": "Asia/Karachi",
  "Qyzylorda Standard Time": "Asia/Qyzylorda",
  "India Standard Time": "Asia/Kolkata",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu",
  "Central Asia Standard Time": "Asia/Bishkek",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Omsk Standard Time": "Asia/Omsk",
  "Myanmar Standard Time": "Asia/Yangon",
  "SE Asia Standard Time": "Asia/Bangkok",
  "Altai Standard Time": "Asia/Barnaul",
  "W. Mongolia Standard Time": "Asia/Hovd",
  "North Asia Standard Time": "Asia/Krasnoyarsk",
  "N. Central Asia Standard Time": "Asia/Novosibirsk",
  "Tomsk Standard Time": "Asia/Tomsk",
  "China Standard Time": "Asia/Shanghai",
  "North Asia East Standard Time": "Asia/Irkutsk",
  "Singapore Standard Time": "Asia/Singapore",
  "W. Australia Standard Time": "Australia/Perth",
  "Taipei Standard Time": "Asia/Taipei",
  "Ulaanbaatar Standard Time": "Asia/Ulaanbaatar",
  "Aus Central W. Standard Time": "Australia/Eucla",
  "Transbaikal Standard Time": "Asia/Chita",
  "Tokyo Standard Time": "Asia/Tokyo",
  "North Korea Standard Time": "Asia/Pyongyang",
  "Korea Standard Time": "Asia/Seoul",
  "Yakutsk Standard Time": "Asia/Yakutsk",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Tasmania Standard Time": "Australia/Hobart",
  "Vladivostok Standard Time": "Asia/Vladivostok",
  "Lord Howe Standard Time": "Australia/Lord_Howe",
  "Bougainville Standard Time": "Pacific/Bougainville",
  "Russia Time Zone 10": "Asia/Srednekolymsk",
  "Magadan Standard Time": "Asia/Magadan",
  "Norfolk Standard Time": "Pacific/Norfolk",
  "Sakhalin Standard Time": "Asia/Sakhalin",
  "Central Pacific Standard Time": "Pacific/Guadalcanal",
  "Russia Time Zone 11": "Asia/Kamchatka",
  "New Zealand Standard Time": "Pacific/Auckland",
  "UTC+12": "Etc/GMT-12",
  "Fiji Standard Time": "Pacific/Fiji",
  "Chatham Islands Standard Time": "Pacific/Chatham",
  "UTC+13": "Etc/GMT-13",
  "Tonga Standard Time": "Pacific/Tongatapu",
  "Samoa Standard Time": "Pacific/Apia",
  "Line Islands Standard Time": "Pacific/Kiritimati",
};
/** Ältere Windows-Namen, die Exchange/Outlook noch schicken (nur Eingang). */
const WIN_LEGACY: Record<string, string> = {
  "Coordinated Universal Time": "UTC",
  "Mid-Atlantic Standard Time": "Etc/GMT+2",
  "Kamchatka Standard Time": "Asia/Kamchatka",
  "Mexico Standard Time": "America/Mexico_City",
  "Mexico Standard Time 2": "America/Chihuahua",
  "Armenian Standard Time": "Asia/Yerevan",
  "Greenwich Mean Time": "Atlantic/Reykjavik",
  "Central Standard Time (Mexique)": "America/Mexico_City",
};
const WIN_LOWER = new Map(Object.entries({ ...WIN_LEGACY, ...WIN_TO_IANA }).map(([w, i]) => [w.toLowerCase(), i]));

/**
 * IANA -> Windows: die 001-Zuordnung umgekehrt, dazu die Gebietszuordnungen aus CLDR für die häufigen Zonen.
 * Unbekannte Zonen bekommen den Windows-Namen einer Zone mit gleichen Umstellungen (bestWindowsFor).
 */
const IANA_TO_WIN: Record<string, string> = {
  "Etc/UTC": "UTC", "Etc/GMT": "UTC", GMT: "UTC", "Etc/Universal": "UTC", "Etc/Zulu": "UTC", UCT: "UTC", "Etc/UCT": "UTC",
  "Europe/Kiev": "FLE Standard Time", "Asia/Calcutta": "India Standard Time", "Asia/Katmandu": "Nepal Standard Time",
  "Asia/Rangoon": "Myanmar Standard Time", "America/Godthab": "Greenland Standard Time", "America/Indianapolis": "US Eastern Standard Time",
  "America/Buenos_Aires": "Argentina Standard Time",
};
const WIN_REGIONS: Record<string, string[]> = {
  "W. Europe Standard Time": ["Europe/Amsterdam", "Europe/Andorra", "Europe/Gibraltar", "Europe/Luxembourg", "Europe/Malta", "Europe/Monaco", "Europe/Oslo", "Europe/Rome", "Europe/San_Marino", "Europe/Stockholm", "Europe/Vaduz", "Europe/Vatican", "Europe/Vienna", "Europe/Zurich", "Europe/Busingen", "Arctic/Longyearbyen"],
  "Romance Standard Time": ["Europe/Brussels", "Europe/Copenhagen", "Europe/Madrid", "Africa/Ceuta"],
  "Central Europe Standard Time": ["Europe/Belgrade", "Europe/Bratislava", "Europe/Ljubljana", "Europe/Podgorica", "Europe/Prague", "Europe/Tirane"],
  "Central European Standard Time": ["Europe/Sarajevo", "Europe/Skopje", "Europe/Zagreb"],
  "GMT Standard Time": ["Europe/Dublin", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Jersey", "Europe/Lisbon", "Atlantic/Canary", "Atlantic/Faroe", "Atlantic/Madeira"],
  "FLE Standard Time": ["Europe/Helsinki", "Europe/Mariehamn", "Europe/Riga", "Europe/Sofia", "Europe/Tallinn", "Europe/Vilnius", "Europe/Uzhgorod", "Europe/Zaporozhye"],
  "GTB Standard Time": ["Europe/Athens", "Asia/Nicosia", "Asia/Famagusta"],
  "Greenwich Standard Time": ["Africa/Abidjan", "Africa/Accra", "Africa/Bamako", "Africa/Banjul", "Africa/Bissau", "Africa/Conakry", "Africa/Dakar", "Africa/Freetown", "Africa/Lome", "Africa/Monrovia", "Africa/Nouakchott", "Africa/Ouagadougou", "Atlantic/St_Helena"],
  "W. Central Africa Standard Time": ["Africa/Algiers", "Africa/Bangui", "Africa/Brazzaville", "Africa/Douala", "Africa/Kinshasa", "Africa/Libreville", "Africa/Luanda", "Africa/Malabo", "Africa/Ndjamena", "Africa/Niamey", "Africa/Porto-Novo", "Africa/Tunis"],
  "South Africa Standard Time": ["Africa/Blantyre", "Africa/Bujumbura", "Africa/Gaborone", "Africa/Harare", "Africa/Kigali", "Africa/Lubumbashi", "Africa/Lusaka", "Africa/Maputo", "Africa/Maseru", "Africa/Mbabane"],
  "E. Africa Standard Time": ["Africa/Addis_Ababa", "Africa/Asmera", "Africa/Dar_es_Salaam", "Africa/Djibouti", "Africa/Kampala", "Africa/Mogadishu", "Indian/Antananarivo", "Indian/Comoro", "Indian/Mayotte"],
  "Arab Standard Time": ["Asia/Aden", "Asia/Bahrain", "Asia/Kuwait", "Asia/Qatar"],
  "Arabian Standard Time": ["Asia/Muscat", "Etc/GMT-4"],
  "Eastern Standard Time": ["America/Detroit", "America/Indiana/Petersburg", "America/Indiana/Vincennes", "America/Indiana/Winamac", "America/Kentucky/Monticello", "America/Louisville", "America/Kentucky/Louisville", "America/Nassau", "America/Toronto", "America/Montreal", "America/Nipigon", "America/Thunder_Bay", "America/Iqaluit", "EST5EDT"],
  "Central Standard Time": ["America/Winnipeg", "America/Rainy_River", "America/Rankin_Inlet", "America/Resolute", "America/Matamoros", "America/Indiana/Knox", "America/Indiana/Tell_City", "America/Menominee", "America/North_Dakota/Beulah", "America/North_Dakota/Center", "America/North_Dakota/New_Salem", "CST6CDT"],
  "Mountain Standard Time": ["America/Edmonton", "America/Cambridge_Bay", "America/Inuvik", "America/Yellowknife", "America/Ojinaga", "America/Boise", "MST7MDT"],
  "Pacific Standard Time": ["America/Vancouver", "PST8PDT"],
  "US Mountain Standard Time": ["America/Creston", "America/Dawson_Creek", "America/Fort_Nelson", "America/Hermosillo", "Etc/GMT+7"],
  "Alaskan Standard Time": ["America/Juneau", "America/Metlakatla", "America/Nome", "America/Sitka", "America/Yakutat"],
  "Hawaiian Standard Time": ["Pacific/Rarotonga", "Pacific/Tahiti", "Pacific/Johnston", "Etc/GMT+10"],
  "Atlantic Standard Time": ["America/Glace_Bay", "America/Goose_Bay", "America/Moncton", "America/Thule", "Atlantic/Bermuda"],
  "SA Western Standard Time": ["America/Anguilla", "America/Antigua", "America/Aruba", "America/Barbados", "America/Blanc-Sablon", "America/Boa_Vista", "America/Curacao", "America/Dominica", "America/Grenada", "America/Guadeloupe", "America/Guyana", "America/Kralendijk", "America/Lower_Princes", "America/Manaus", "America/Marigot", "America/Martinique", "America/Montserrat", "America/Port_of_Spain", "America/Porto_Velho", "America/Puerto_Rico", "America/Santo_Domingo", "America/St_Barthelemy", "America/St_Kitts", "America/St_Lucia", "America/St_Thomas", "America/St_Vincent", "America/Tortola", "Etc/GMT+4"],
  "SA Pacific Standard Time": ["America/Cayman", "America/Coral_Harbour", "America/Eirunepe", "America/Guayaquil", "America/Jamaica", "America/Lima", "America/Panama", "America/Rio_Branco", "Etc/GMT+5"],
  "SA Eastern Standard Time": ["America/Belem", "America/Fortaleza", "America/Maceio", "America/Paramaribo", "America/Recife", "America/Santarem", "Antarctica/Rothera", "Atlantic/Stanley", "Etc/GMT+3"],
  "Argentina Standard Time": ["America/Argentina/La_Rioja", "America/Argentina/Rio_Gallegos", "America/Argentina/Salta", "America/Argentina/San_Juan", "America/Argentina/San_Luis", "America/Argentina/Tucuman", "America/Argentina/Ushuaia", "America/Catamarca", "America/Cordoba", "America/Jujuy", "America/Mendoza"],
  "Central America Standard Time": ["America/Belize", "America/Costa_Rica", "America/El_Salvador", "America/Managua", "America/Tegucigalpa", "Pacific/Galapagos", "Etc/GMT+6"],
  "Central Standard Time (Mexico)": ["America/Bahia_Banderas", "America/Merida", "America/Monterrey", "America/Chihuahua"],
  "Mountain Standard Time (Mexico)": ["America/Mazatlan"],
  "Pacific Standard Time (Mexico)": ["America/Santa_Isabel", "America/Ensenada"],
  "E. South America Standard Time": [],
  "Pacific SA Standard Time": [],
  "Russian Standard Time": ["Europe/Kirov", "Europe/Simferopol"],
  "Turkey Standard Time": [],
  "Israel Standard Time": [],
  "Egypt Standard Time": [],
  "Iran Standard Time": [],
  "India Standard Time": [],
  "China Standard Time": ["Asia/Hong_Kong", "Asia/Macau"],
  "Singapore Standard Time": ["Asia/Brunei", "Asia/Kuala_Lumpur", "Asia/Kuching", "Asia/Makassar", "Asia/Manila", "Etc/GMT-8"],
  "SE Asia Standard Time": ["Asia/Jakarta", "Asia/Phnom_Penh", "Asia/Pontianak", "Asia/Saigon", "Asia/Ho_Chi_Minh", "Asia/Vientiane", "Indian/Christmas", "Antarctica/Davis", "Etc/GMT-7"],
  "Tokyo Standard Time": ["Asia/Dili", "Asia/Jayapura", "Pacific/Palau", "Etc/GMT-9"],
  "Korea Standard Time": [],
  "West Asia Standard Time": ["Asia/Aqtau", "Asia/Aqtobe", "Asia/Atyrau", "Asia/Oral", "Asia/Dushanbe", "Asia/Ashgabat", "Asia/Samarkand", "Indian/Kerguelen", "Indian/Maldives", "Antarctica/Mawson", "Etc/GMT-5"],
  "Central Asia Standard Time": ["Asia/Urumqi", "Antarctica/Vostok", "Indian/Chagos", "Etc/GMT-6"],
  "E. Australia Standard Time": ["Australia/Lindeman"],
  "AUS Eastern Standard Time": ["Australia/Melbourne", "Australia/Canberra", "Australia/ACT", "Australia/NSW", "Australia/Victoria"],
  "Tasmania Standard Time": ["Australia/Currie", "Antarctica/Macquarie"],
  "Cen. Australia Standard Time": ["Australia/Broken_Hill"],
  "New Zealand Standard Time": ["Antarctica/McMurdo", "Antarctica/South_Pole", "NZ"],
  "West Pacific Standard Time": ["Antarctica/DumontDUrville", "Pacific/Guam", "Pacific/Saipan", "Pacific/Truk", "Etc/GMT-10"],
  "Central Pacific Standard Time": ["Antarctica/Casey", "Pacific/Efate", "Pacific/Kosrae", "Pacific/Noumea", "Pacific/Ponape", "Etc/GMT-11"],
  "UTC+12": ["Pacific/Funafuti", "Pacific/Kwajalein", "Pacific/Majuro", "Pacific/Nauru", "Pacific/Tarawa", "Pacific/Wake", "Pacific/Wallis"],
  "UTC+13": ["Pacific/Enderbury", "Pacific/Fakaofo", "Pacific/Kanton"],
  "UTC-11": ["Pacific/Midway", "Pacific/Niue", "Pacific/Pago_Pago"],
  "UTC-09": ["Pacific/Gambier"],
  "UTC-08": ["Pacific/Pitcairn"],
  "UTC-02": ["America/Noronha", "Atlantic/South_Georgia"],
  "Azores Standard Time": ["America/Scoresbysund"],
  "Cape Verde Standard Time": ["Etc/GMT+1"],
  "Arabic Standard Time": [],
  "Middle East Standard Time": [],
  "Jordan Standard Time": [],
  "Syria Standard Time": [],
  "West Bank Standard Time": ["Asia/Gaza"],
  "Morocco Standard Time": ["Africa/El_Aaiun"],
  "Greenland Standard Time": [],
  "Yakutsk Standard Time": ["Asia/Khandyga"],
  "Vladivostok Standard Time": ["Asia/Ust-Nera"],
  "Magadan Standard Time": [],
  "North Asia Standard Time": ["Asia/Novokuznetsk"],
  "Ekaterinburg Standard Time": [],
  "Russia Time Zone 11": ["Asia/Anadyr"],
  "Georgian Standard Time": [],
  "Pakistan Standard Time": [],
  "Bangladesh Standard Time": ["Asia/Thimphu"],
  "Myanmar Standard Time": ["Indian/Cocos"],
  "Ulaanbaatar Standard Time": ["Asia/Choibalsan"],
  "Mauritius Standard Time": ["Indian/Mahe", "Indian/Reunion"],
  "Canada Central Standard Time": ["America/Swift_Current"],
  "Newfoundland Standard Time": [],
  "Venezuela Standard Time": [],
  "Paraguay Standard Time": [],
  "Fiji Standard Time": [],
  "Samoa Standard Time": [],
  "Tonga Standard Time": [],
  "Dateline Standard Time": [],
  "Line Islands Standard Time": ["Etc/GMT-14"],
  "Belarus Standard Time": [],
  "Kaliningrad Standard Time": [],
  "Libya Standard Time": [],
  "Namibia Standard Time": [],
  "Sudan Standard Time": [],
  "Afghanistan Standard Time": [],
  "Nepal Standard Time": [],
  "Sri Lanka Standard Time": [],
  "Taipei Standard Time": [],
  "W. Australia Standard Time": ["Antarctica/Casey"],
  "AUS Central Standard Time": [],
  "Lord Howe Standard Time": [],
  "Norfolk Standard Time": [],
  "Chatham Islands Standard Time": [],
  "Marquesas Standard Time": [],
  "Easter Island Standard Time": [],
  "Haiti Standard Time": [],
  "Cuba Standard Time": [],
  "Turks And Caicos Standard Time": [],
  "Montevideo Standard Time": [],
  "Magallanes Standard Time": [],
  "Saint Pierre Standard Time": [],
  "Bahia Standard Time": [],
  "Tocantins Standard Time": [],
  "Central Brazilian Standard Time": ["America/Campo_Grande"],
  "Aleutian Standard Time": [],
  "Yukon Standard Time": ["America/Dawson"],
  "Eastern Standard Time (Mexico)": [],
  "US Eastern Standard Time": ["America/Indiana/Marengo", "America/Indiana/Vevay"],
};
for (const [w, i] of Object.entries(WIN_TO_IANA)) IANA_TO_WIN[i] ??= w;
for (const [w, list] of Object.entries(WIN_REGIONS)) for (const i of list) IANA_TO_WIN[i] ??= w;

const validCache = new Map<string, boolean>();
function validIana(tz: string) {
  let v = validCache.get(tz);
  if (v === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      v = true;
    } catch {
      v = false;
    }
    validCache.set(tz, v);
  }
  return v;
}

/** Graph-/Windows-Name oder IANA -> IANA. */
export function toIana(tz: string | undefined | null): string {
  if (tz === undefined || tz === null || tz === "") return "UTC";
  // Der Wert kommt aus fremdem JSON: eine Zahl oder ein Objekt ist eine falsche Eingabe (400), kein Absturz (500) –
  // und Namen wie "constructor" dürfen nicht die geerbten Eigenschaften der Tabellen treffen.
  if (typeof tz !== "string") throw BadRequest("cal.unknownTimeZone", { tz: String(tz).slice(0, 60) });
  const t = tz.trim();
  const eigen = (m: Record<string, string>) => (Object.hasOwn(m, t) ? m[t] : undefined);
  const w = eigen(WIN_TO_IANA) ?? eigen(WIN_LEGACY) ?? WIN_LOWER.get(t.toLowerCase());
  if (w) return w;
  if (/^(Etc\/)?(UTC|GMT|UCT|Zulu|Universal)$/i.test(t)) return "UTC";
  if (validIana(t)) return t;
  throw BadRequest("cal.unknownTimeZone", { tz });
}

/** IANA -> Windows-Name (Graph); unbekannte Zonen über gleiche Umstellungen, sonst unverändert. */
export function toWindows(iana: string): string {
  if (iana === "UTC") return "UTC";
  return IANA_TO_WIN[iana] ?? bestWindowsFor(iana) ?? iana;
}

/** Alle Windows-Namen (für Tests und /outlook/supportedTimeZones). */
export const windowsZones = () => Object.keys(WIN_TO_IANA);

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number }

export function utcToWall(ms: number, tz: string): Wall {
  if (tz === "UTC") {
    const d = new Date(ms);
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
  }
  const parts: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return { y: parts.year, mo: parts.month, d: parts.day, h: parts.hour % 24, mi: parts.minute, s: parts.second };
}

const wallMs = (w: Wall) => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);

export function offsetMs(ms: number, tz: string) {
  if (tz === "UTC") return 0;
  const s = Math.floor(ms / 1000) * 1000;
  return wallMs(utcToWall(s, tz)) - s;
}

/**
 * Wandzeit in tz -> UTC nach RFC 5545 §3.3.5: doppelt vorkommende Zeiten (Ende der Sommerzeit) meinen das erste
 * Vorkommen, ausgefallene Zeiten (Beginn der Sommerzeit) werden mit dem Versatz vor der Lücke gelesen
 * (02:30 am Umstellungstag in Berlin = 03:30 Sommerzeit).
 */
export function wallToUtc(w: Wall, tz: string): number {
  const guess = wallMs(w);
  if (tz === "UTC") return guess;
  const before = offsetMs(guess - 86400000, tz);
  const after = offsetMs(guess + 86400000, tz);
  const cands = new Set([guess - before, guess - after, guess - offsetMs(guess, tz)]);
  const valid = [...cands].filter((t) => wallMs(utcToWall(t, tz)) === Math.floor(guess / 1000) * 1000);
  if (valid.length) return Math.min(...valid);
  return guess - before;
}

const p2 = (n: number) => String(n).padStart(2, "0");
const p4 = (n: number) => String(n).padStart(4, "0");

/** Graph-Darstellung "2026-11-02T10:00:00.0000000" */
export function wallToGraph(w: Wall) {
  return `${p4(w.y)}-${p2(w.mo)}-${p2(w.d)}T${p2(w.h)}:${p2(w.mi)}:${p2(w.s)}.0000000`;
}
export function wallDate(w: Wall) {
  return `${p4(w.y)}-${p2(w.mo)}-${p2(w.d)}`;
}
export function icalWall(w: Wall, dateOnly = false) {
  const d = `${p4(w.y)}${p2(w.mo)}${p2(w.d)}`;
  return dateOnly ? d : `${d}T${p2(w.h)}${p2(w.mi)}${p2(w.s)}`;
}
export function icalUtc(ms: number) {
  return icalWall(utcToWall(ms, "UTC")) + "Z";
}

/** Liest "2026-11-02T10:00:00(.fff)" (ohne Versatz) als Wandzeit. */
export function parseWall(s: string): Wall {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s.trim());
  if (!m) throw BadRequest("request.invalidDateTime", { value: s });
  return { y: +m[1], mo: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) };
}

/** Graph dateTimeTimeZone -> UTC-ms */
export function graphToUtc(dt: { dateTime?: string; timeZone?: string } | undefined): number {
  if (!dt?.dateTime) throw BadRequest("request.missing", { name: "dateTime" });
  if (typeof dt.dateTime !== "string") throw BadRequest("request.invalidDateTime", { value: String(dt.dateTime) });
  const ms = /(Z|[+-]\d{2}:?\d{2})$/.test(dt.dateTime) ? Date.parse(dt.dateTime) : wallToUtc(parseWall(dt.dateTime), toIana(dt.timeZone));
  // ungültige Angaben (NaN) nie weiterreichen: Vergleiche damit sind immer falsch und hebeln Bereichsprüfungen aus
  if (!Number.isFinite(ms)) throw BadRequest("request.invalidDateTime", { value: dt.dateTime });
  return ms;
}

/** Abfrage-Parameter (startDateTime=...) -> UTC-ms; ohne Versatz = UTC. */
export function parseInstant(s: string | undefined, name: string): number {
  if (!s) throw BadRequest("request.missingParameter", { name });
  const t = /(Z|[+-]\d{2}:?\d{2})$/.test(s.trim()) ? Date.parse(s) : wallToUtc(parseWall(s), "UTC");
  if (Number.isNaN(t)) throw BadRequest("request.invalidParameter", { name });
  return t;
}

/** Prefer: outlook.timezone="W. Europe Standard Time" -> {label, iana} */
export function preferredTz(header: string | string[] | undefined): { label: string; iana: string; applied: boolean } {
  const h = Array.isArray(header) ? header.join(",") : header ?? "";
  const m = /outlook\.timezone\s*=\s*"?([^",;]+)"?/i.exec(h);
  if (!m) return { label: "UTC", iana: "UTC", applied: false };
  return { label: m[1].trim(), iana: toIana(m[1]), applied: true };
}

export function toGraphDt(ms: number, tz: { label: string; iana: string }) {
  return { dateTime: wallToGraph(utcToWall(ms, tz.iana)), timeZone: tz.label };
}

// --- Umstellungen aus Intl (ICU) ermitteln
export interface Transition { at: number; from: number; to: number }
const transCache = new Map<string, Transition[]>();

/** Alle Versatzwechsel einer Zone im Kalenderjahr y (UTC), minutengenau. */
export function transitions(tz: string, y: number): Transition[] {
  const key = `${tz}\0${y}`;
  const hit = transCache.get(key);
  if (hit) return hit;
  const out: Transition[] = [];
  if (tz !== "UTC") {
    const end = Date.UTC(y + 1, 0, 1);
    let t = Date.UTC(y, 0, 1);
    let off = offsetMs(t, tz);
    while (t < end) {
      const n = Math.min(t + 86400000, end);
      const o2 = offsetMs(n, tz);
      if (o2 !== off) {
        let lo = t, hi = n;
        while (hi - lo > 60000) {
          const mid = lo + Math.max(60000, Math.floor((hi - lo) / 120000) * 60000);
          if (offsetMs(mid, tz) === off) lo = mid;
          else hi = mid;
        }
        out.push({ at: hi, from: off, to: offsetMs(hi, tz) });
        off = o2;
      }
      t = n;
    }
  }
  transCache.set(key, out);
  return out;
}

function fmtOffset(ms: number) {
  const m = Math.round(ms / 60000), a = Math.abs(m);
  return `${m < 0 ? "-" : "+"}${p2(Math.floor(a / 60))}${p2(a % 60)}`;
}
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
/** Tag im Monat für "n-ter Wochentag" (n<0: vom Monatsende). */
function nthWeekday(y: number, mo: number, wd: number, n: number) {
  if (n > 0) {
    const first = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay();
    const d = 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
    return d <= daysIn(y, mo) ? d : undefined;
  }
  const dim = daysIn(y, mo);
  const last = new Date(Date.UTC(y, mo - 1, dim)).getUTCDay();
  return dim - ((last - wd + 7) % 7) + (n + 1) * 7;
}

/** Lokale Wandzeit des Wechsels, gelesen im alten Versatz (so steht DTSTART im VTIMEZONE). */
const localOf = (t: Transition) => utcToWall(t.at + t.from, "UTC");

interface Rule { mo: number; wd: number; n: number; h: number; mi: number }
function ruleCandidates(t: Transition): Rule[] {
  const w = localOf(t);
  const wd = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  const nth = Math.ceil(w.d / 7);
  const out: Rule[] = [];
  if (w.d + 7 > daysIn(w.y, w.mo)) out.push({ mo: w.mo, wd, n: -1, h: w.h, mi: w.mi });
  if (nth <= 4) out.push({ mo: w.mo, wd, n: nth, h: w.h, mi: w.mi });
  return out;
}
function ruleFits(r: Rule, t: Transition) {
  const w = localOf(t);
  return w.mo === r.mo && w.h === r.h && w.mi === r.mi && w.d === nthWeekday(w.y, r.mo, r.wd, r.n);
}

/**
 * VTIMEZONE für eine IANA-Zone. Regelform (RRULE ab 1970), wenn die Umstellungen um aroundYear (−2 … +6 Jahre)
 * genau zwei feste Wochentagsregeln befolgen; sonst Einzeltermine (RDATE) für aroundYear −2 … +12.
 */
export function vtimezone(tz: string, aroundYear = new Date().getUTCFullYear()): Comp | undefined {
  if (tz === "UTC") return undefined;
  const c = newComp("VTIMEZONE", [{ name: "TZID", params: {}, value: tz }]);
  const years: number[] = [];
  for (let y = aroundYear - 2; y <= aroundYear + 6; y++) years.push(y);
  const per = years.map((y) => transitions(tz, y));
  const startOff = offsetMs(Date.UTC(aroundYear - 2, 0, 1), tz);
  if (per.every((p) => p.length === 0)) {
    c.comps.push(newComp("STANDARD", [
      { name: "DTSTART", params: {}, value: "19700101T000000" },
      { name: "TZOFFSETFROM", params: {}, value: fmtOffset(startOff) },
      { name: "TZOFFSETTO", params: {}, value: fmtOffset(startOff) },
    ]));
    return c;
  }
  // Regelform: jedes Jahr genau ein Wechsel nach oben (Sommerzeit) und einer nach unten, gleiche Versätze
  if (per.every((p) => p.length === 2)) {
    const first = per[0];
    const up = first.find((t) => t.to > t.from), down = first.find((t) => t.to < t.from);
    const same = up && down && per.every((p) => p.some((t) => t.from === up.from && t.to === up.to) && p.some((t) => t.from === down.from && t.to === down.to));
    if (same) {
      const pick = (dir: Transition) => ruleCandidates(dir).find((r) => per.every((p) => p.filter((t) => t.to === dir.to && t.from === dir.from).every((t) => ruleFits(r, t))));
      const ru = pick(up), rd = pick(down);
      if (ru && rd) {
        const obs = (name: string, t: Transition, r: Rule) => {
          // DTSTART im Jahr 1970 auf dem ersten Regeltermin (RFC 5545: DTSTART muss der Regel genügen)
          const d = nthWeekday(1970, r.mo, r.wd, r.n)!;
          return newComp(name, [
            { name: "TZOFFSETFROM", params: {}, value: fmtOffset(t.from) },
            { name: "TZOFFSETTO", params: {}, value: fmtOffset(t.to) },
            { name: "DTSTART", params: {}, value: `1970${p2(r.mo)}${p2(d)}T${p2(r.h)}${p2(r.mi)}00` },
            { name: "RRULE", params: {}, value: `FREQ=YEARLY;BYMONTH=${r.mo};BYDAY=${r.n}${WD[r.wd]}` },
          ]);
        };
        c.comps.push(obs("DAYLIGHT", up, ru), obs("STANDARD", down, rd));
        return c;
      }
    }
  }
  // Einzeltermine: Ausgangsversatz ab 1970, danach jeder Wechsel (gleiche Paare zusammengefasst über RDATE)
  const all: Transition[] = [];
  for (let y = aroundYear - 2; y <= aroundYear + 12; y++) all.push(...transitions(tz, y));
  const minOff = Math.min(startOff, ...all.map((t) => t.to));
  c.comps.push(newComp(startOff > minOff ? "DAYLIGHT" : "STANDARD", [
    { name: "TZOFFSETFROM", params: {}, value: fmtOffset(startOff) },
    { name: "TZOFFSETTO", params: {}, value: fmtOffset(startOff) },
    { name: "DTSTART", params: {}, value: "19700101T000000" },
  ]));
  const groups = new Map<string, Transition[]>();
  for (const t of all) {
    const k = `${t.from}/${t.to}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  for (const list of groups.values()) {
    const t0 = list[0];
    const props = [
      { name: "TZOFFSETFROM", params: {}, value: fmtOffset(t0.from) },
      { name: "TZOFFSETTO", params: {}, value: fmtOffset(t0.to) },
      { name: "DTSTART", params: {}, value: icalWall(localOf(t0)) },
    ];
    if (list.length > 1) props.push({ name: "RDATE", params: {}, value: list.slice(1).map((t) => icalWall(localOf(t))).join(",") });
    c.comps.push(newComp(t0.to > minOff ? "DAYLIGHT" : "STANDARD", props));
  }
  return c;
}

// --- Unbekannte Zonen zuordnen (gleiches Verhalten = gleiche Versätze und Umstellungen)
function signature(tz: string, y: number): string {
  return `${offsetMs(Date.UTC(y, 0, 1), tz)}|` + transitions(tz, y).map((t) => `${t.at}:${t.to}`).join(",");
}
const winSig = new Map<string, string>();
function bestWindowsFor(iana: string): string | undefined {
  if (!validIana(iana)) return undefined;
  const y = new Date().getUTCFullYear();
  const sig = signature(iana, y) + "#" + signature(iana, y + 1);
  let found: string | undefined;
  const region = iana.split("/")[0];
  for (const [w, i] of Object.entries(WIN_TO_IANA)) {
    let s = winSig.get(w);
    if (s === undefined) { s = signature(i, y) + "#" + signature(i, y + 1); winSig.set(w, s); }
    if (s !== sig) continue;
    if (i.split("/")[0] === region) { found = w; break; }
    found ??= w;
  }
  if (found) IANA_TO_WIN[iana] = found;
  return found;
}

/** Übergänge einer fremden VTIMEZONE-Definition im Jahr y (UTC), aus ihren STANDARD/DAYLIGHT-Teilen. */
function vtzTransitions(vtz: Comp, y: number, expandRule: (rrule: string, startWallMs: number, from: number, to: number) => number[]): Transition[] {
  const out: Transition[] = [];
  const offs = (s: string | undefined) => {
    const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec((s ?? "").trim());
    return m ? (m[1] === "-" ? -1 : 1) * ((+m[2] * 60 + +m[3]) * 60 + +(m[4] ?? 0)) * 1000 : undefined;
  };
  for (const ob of vtz.comps.filter((x) => x.name === "STANDARD" || x.name === "DAYLIGHT")) {
    const from = offs(val(ob, "TZOFFSETFROM")), to = offs(val(ob, "TZOFFSETTO"));
    const ds = val(ob, "DTSTART");
    if (from === undefined || to === undefined || !ds) continue;
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(ds);
    if (!m) continue;
    const startWall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const lo = Date.UTC(y, 0, 1), hi = Date.UTC(y + 1, 0, 1);
    const walls: number[] = [];
    const rr = val(ob, "RRULE");
    if (rr) walls.push(...expandRule(rr, startWall, lo - 86400000, hi + 86400000));
    else walls.push(startWall);
    for (const p of ob.props.filter((x) => x.name === "RDATE")) {
      for (const v of p.value.split(",")) {
        const r = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(v);
        if (r) walls.push(Date.UTC(+r[1], +r[2] - 1, +r[3], +r[4], +r[5], +r[6]));
      }
    }
    for (const w of walls) {
      const at = w - from;
      if (at >= lo && at < hi && from !== to) out.push({ at, from, to });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

const aliasCache = new Map<string, string | null>();
/**
 * Ordnet einer unbekannten TZID (z. B. Outlook "(UTC+01:00) Amsterdam, Berlin, …" oder "Customized Time Zone")
 * anhand ihrer VTIMEZONE-Definition eine IANA-Zone mit gleichem Verhalten zu; Städtenamen in der TZID
 * entscheiden bei Gleichstand. expandRule löst die RRULE der Definition auf (aus recurrence.ts übergeben).
 */
export function ianaForVtimezone(vtz: Comp, expandRule: (rrule: string, startWallMs: number, from: number, to: number) => number[]): string | undefined {
  const tzid = val(vtz, "TZID") ?? "";
  const key = tzid + "\0" + vtz.comps.map((x) => x.props.map((p) => `${p.name}:${p.value}`).join(";")).join("|");
  const hit = aliasCache.get(key);
  if (hit !== undefined) return hit ?? undefined;
  const y = new Date().getUTCFullYear();
  const own = [y, y + 1].map((yy) => vtzTransitions(vtz, yy, expandRule));
  const firstOb = vtz.comps.find((x) => x.name === "STANDARD") ?? vtz.comps[0];
  const fixed = firstOb && prop(firstOb, "TZOFFSETTO")?.value;
  const sigOf = (tr: Transition[][]) => tr.map((t) => t.map((x) => `${x.at}:${x.to}`).join(",")).join("#");
  const want = sigOf(own);
  const wantFixed = fixed ? (() => { const m = /^([+-])(\d{2})(\d{2})/.exec(fixed); return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60000 : 0; })() : 0;
  // eigener Versatz zu einem Zeitpunkt (für die schnelle Vorauswahl über 1. Januar / 1. Juli)
  const flat = [...vtzTransitions(vtz, y - 1, expandRule), ...own.flat()];
  const ownAt = (t: number) => {
    let o: number | undefined;
    for (const x of flat) if (x.at <= t) o = x.to;
    return o ?? flat.find((x) => x.at > t)?.from ?? wantFixed;
  };
  const jan = Date.UTC(y, 0, 1), jul = Date.UTC(y, 6, 1);
  const oJan = ownAt(jan), oJul = ownAt(jul);
  const candidates: string[] = [];
  const zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? Object.values(WIN_TO_IANA);
  for (const z of new Set([...Object.values(WIN_TO_IANA), ...zones])) {
    if (z === "UTC" || !validIana(z)) continue;
    if (offsetMs(jan, z) !== oJan || offsetMs(jul, z) !== oJul) continue;
    const tr = [y, y + 1].map((yy) => transitions(z, yy));
    if (sigOf(tr) !== want) continue;
    candidates.push(z);
  }
  const words = tzid.toLowerCase();
  const city = candidates.find((z) => words.includes(z.split("/").pop()!.replace(/_/g, " ").toLowerCase()));
  const win = candidates.find((z) => Object.values(WIN_TO_IANA).includes(z));
  const res = city ?? win ?? candidates[0];
  aliasCache.set(key, res ?? null);
  return res;
}
