// vCard 3/4 <-> Graph contact
import { randomUUID } from "node:crypto";
import type { DavObject } from "./backend.js";
import { escapeText, newComp, parse, prop, props, removeProps, serialize, setProp, setText, splitEscaped, textVal, val, type Comp, type Prop } from "./ical.js";
import { objectId } from "./ids.js";
import { parseIcalTime } from "./recurrence.js";
import { icalUtc } from "./tz.js";

export interface PhysicalAddress { street?: string; city?: string; state?: string; postalCode?: string; countryOrRegion?: string }
export interface ContactInput {
  givenName?: string | null; surname?: string | null; middleName?: string | null; displayName?: string | null;
  nickName?: string | null; title?: string | null;
  emailAddresses?: { name?: string; address?: string }[];
  businessPhones?: string[]; homePhones?: string[]; mobilePhone?: string | null;
  companyName?: string | null; department?: string | null; jobTitle?: string | null;
  birthday?: string | null; personalNotes?: string | null; categories?: string[];
  homeAddress?: PhysicalAddress; businessAddress?: PhysicalAddress; otherAddress?: PhysicalAddress;
  businessHomePage?: string | null;
}

const types = (p: Prop) => (p.params.TYPE ?? "").toUpperCase().split(",").map((s) => s.trim());
const telVal = (p: Prop) => p.value.replace(/^tel:/i, "");

function addrOut(p?: Prop): PhysicalAddress {
  if (!p) return {};
  const [, , street, city, state, postalCode, countryOrRegion] = splitEscaped(p.value, ";");
  const o: PhysicalAddress = {};
  if (street) o.street = street;
  if (city) o.city = city;
  if (state) o.state = state;
  if (postalCode) o.postalCode = postalCode;
  if (countryOrRegion) o.countryOrRegion = countryOrRegion;
  return o;
}

export function graphContact(card: Comp, ctx: { path: string; obj: DavObject; folderId: string }) {
  const n = splitEscaped(val(card, "N") ?? "", ";");
  const org = splitEscaped(val(card, "ORG") ?? "", ";");
  const tels = props(card, "TEL");
  const adrs = props(card, "ADR");
  const bday = val(card, "BDAY");
  let birthday: string | null = null;
  if (bday) {
    const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(bday);
    if (m) birthday = `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
  }
  const rev = val(card, "REV");
  let revIso: string | null = null;
  if (rev) try { revIso = new Date(parseIcalTime(rev.replace(/[-:]/g, "").replace(/\.\d+/, "")).ms).toISOString().replace(/\.\d{3}Z$/, "Z"); } catch { revIso = null; }
  const etag = ctx.obj.etag.replace(/^W\//, "").replace(/"/g, "");
  return {
    "@odata.etag": `W/"${etag}"`,
    id: objectId(ctx.path, ctx.obj.name),
    createdDateTime: revIso,
    lastModifiedDateTime: revIso,
    changeKey: etag,
    categories: props(card, "CATEGORIES").flatMap((p) => splitEscaped(p.value, ",")).filter(Boolean),
    parentFolderId: ctx.folderId,
    birthday,
    fileAs: "",
    displayName: textVal(card, "FN") ?? "",
    givenName: n[1] || null,
    initials: null,
    middleName: n[2] || null,
    nickName: textVal(card, "NICKNAME") ?? null,
    surname: n[0] || null,
    title: n[3] || null,
    generation: n[4] || null,
    emailAddresses: props(card, "EMAIL").map((p) => ({ name: textVal(card, "FN") ?? p.value, address: p.value })),
    imAddresses: [] as string[],
    jobTitle: textVal(card, "TITLE") ?? null,
    companyName: org[0] || null,
    department: org[1] || null,
    officeLocation: null,
    profession: textVal(card, "ROLE") ?? null,
    businessHomePage: val(card, "URL") ?? null,
    assistantName: null,
    manager: null,
    homePhones: tels.filter((p) => types(p).includes("HOME") && !types(p).includes("CELL")).map(telVal),
    mobilePhone: tels.find((p) => types(p).includes("CELL"))?.value.replace(/^tel:/i, "") ?? null,
    businessPhones: tels.filter((p) => types(p).includes("WORK") && !types(p).includes("CELL")).map(telVal),
    spouseName: null,
    personalNotes: textVal(card, "NOTE") ?? "",
    children: [] as string[],
    homeAddress: addrOut(adrs.find((p) => types(p).includes("HOME"))),
    businessAddress: addrOut(adrs.find((p) => types(p).includes("WORK"))),
    otherAddress: addrOut(adrs.find((p) => !types(p).includes("HOME") && !types(p).includes("WORK"))),
  };
}
export type GraphContact = ReturnType<typeof graphContact>;

export function parseCard(data: string): Comp {
  return parse(data);
}

const esc = (s: string | null | undefined) => escapeText(s ?? "");
function setAdr(card: Comp, type: string, a: PhysicalAddress | undefined) {
  if (a === undefined) return;
  card.props = card.props.filter((p) => !(p.name === "ADR" && types(p).includes(type)));
  if (Object.values(a).some(Boolean)) card.props.push({ name: "ADR", params: { TYPE: type }, value: ["", "", esc(a.street), esc(a.city), esc(a.state), esc(a.postalCode), esc(a.countryOrRegion)].join(";") });
}
function setTels(card: Comp, type: string, nums: string[] | undefined, exclusiveCell = false) {
  if (nums === undefined) return;
  card.props = card.props.filter((p) => !(p.name === "TEL" && (exclusiveCell ? types(p).includes("CELL") : types(p).includes(type) && !types(p).includes("CELL"))));
  for (const n of nums) if (n) card.props.push({ name: "TEL", params: { TYPE: type }, value: n });
}

export function applyContactInput(card: Comp, b: ContactInput) {
  if ("givenName" in b || "surname" in b || "middleName" in b || "title" in b) {
    const n = splitEscaped(val(card, "N") ?? "", ";");
    while (n.length < 5) n.push("");
    if ("surname" in b) n[0] = b.surname ?? "";
    if ("givenName" in b) n[1] = b.givenName ?? "";
    if ("middleName" in b) n[2] = b.middleName ?? "";
    if ("title" in b) n[3] = b.title ?? "";
    setProp(card, "N", n.map(esc).join(";"));
  }
  if ("displayName" in b) setText(card, "FN", b.displayName ?? "");
  if (!val(card, "FN")) {
    const n = splitEscaped(val(card, "N") ?? "", ";");
    setText(card, "FN", [n[1], n[0]].filter(Boolean).join(" ") || b.emailAddresses?.[0]?.address || "");
  }
  if ("nickName" in b) setText(card, "NICKNAME", b.nickName);
  if (b.emailAddresses) {
    removeProps(card, "EMAIL");
    for (const e of b.emailAddresses) if (e.address) card.props.push({ name: "EMAIL", params: { TYPE: "INTERNET" }, value: e.address });
  }
  setTels(card, "WORK", b.businessPhones);
  setTels(card, "HOME", b.homePhones);
  if ("mobilePhone" in b) setTels(card, "CELL", b.mobilePhone ? [b.mobilePhone] : [], true);
  if ("companyName" in b || "department" in b) {
    const org = splitEscaped(val(card, "ORG") ?? "", ";");
    if ("companyName" in b) org[0] = b.companyName ?? "";
    if ("department" in b) org[1] = b.department ?? "";
    setProp(card, "ORG", org.some(Boolean) ? org.map((x) => esc(x)).join(";").replace(/;+$/, "") : undefined);
  }
  if ("jobTitle" in b) setText(card, "TITLE", b.jobTitle);
  if ("birthday" in b) setProp(card, "BDAY", b.birthday ? b.birthday.slice(0, 10) : undefined);
  if ("personalNotes" in b) setText(card, "NOTE", b.personalNotes);
  if ("businessHomePage" in b) setProp(card, "URL", b.businessHomePage);
  if (b.categories) setProp(card, "CATEGORIES", b.categories.map(esc).join(",") || undefined);
  setAdr(card, "HOME", b.homeAddress);
  setAdr(card, "WORK", b.businessAddress);
  setProp(card, "REV", icalUtc(Date.now()));
}

// --- Kontaktfoto (vCard PHOTO): v3 "PHOTO;ENCODING=b;TYPE=JPEG:<base64>", v4 "PHOTO:data:image/jpeg;base64,<base64>"
export interface Photo { type: string; data: Buffer }

export function photoOf(card: Comp): Photo | undefined {
  const p = prop(card, "PHOTO");
  if (!p) return undefined;
  const v = p.value.trim();
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(v);
  if (m) return { type: m[1] || "image/jpeg", data: m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "binary") };
  const enc = (p.params.ENCODING ?? "").toUpperCase();
  if (enc === "B" || enc === "BASE64") {
    const t = (p.params.TYPE ?? "JPEG").split(",")[0].toLowerCase();
    return { type: t.includes("/") ? t : `image/${t === "jpg" ? "jpeg" : t}`, data: Buffer.from(v.replace(/\s+/g, ""), "base64") };
  }
  return undefined; // URI-Verweis (VALUE=uri) – liegt nicht im Kontakt
}

export function setPhoto(card: Comp, photo: Photo | undefined) {
  removeProps(card, "PHOTO");
  if (!photo) return;
  const b64 = photo.data.toString("base64");
  if ((val(card, "VERSION") ?? "3.0").startsWith("4")) card.props.push({ name: "PHOTO", params: {}, value: `data:${photo.type};base64,${b64}` });
  else card.props.push({ name: "PHOTO", params: { ENCODING: "b", TYPE: photo.type.replace(/^image\//, "").toUpperCase() }, value: b64 });
  setProp(card, "REV", icalUtc(Date.now()));
}

/** Breite/Höhe aus JPEG/PNG-Kopf (für profilePhoto). */
export function imageSize(b: Buffer): { width: number; height: number } | undefined {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return undefined;
}

export function newContact(b: ContactInput): { card: Comp; uid: string } {
  const uid = randomUUID();
  const card = newComp("VCARD", [
    { name: "VERSION", params: {}, value: "3.0" },
    { name: "PRODID", params: {}, value: "-//IdiotenCloud//Graph//DE" },
    { name: "UID", params: {}, value: uid },
  ]);
  applyContactInput(card, b);
  if (!prop(card, "N")) setProp(card, "N", ";;;;");
  return { card, uid };
}

export const serializeCard = serialize;
