import { test } from "node:test";
import assert from "node:assert/strict";
import { collisions, namePart, personalAddress, roleLocalPart, transliterate } from "../lifecycle/naming.js";
import { guidFromBytes, guidToFilterValue, isExpired, escFilter, dnUnder } from "../lifecycle/ad.js";

const D = "wolke.example";
const addr = (g?: string, s?: string) => {
  const r = personalAddress(g, s, D);
  return r.ok ? r.address : `FEHLER: ${r.grund}`;
};

test("Namensregel: vorname.nachname, Umlaute und ß umgeschrieben", () => {
  assert.equal(addr("Alex", "Nordmann"), "alex.nordmann@wolke.example");
  assert.equal(addr("Chris", "Beispiel"), "chris.beispiel@wolke.example");
  assert.equal(addr("Jürgen", "Groß"), "juergen.gross@wolke.example");
  assert.equal(addr("Ärmin", "Öztürk"), "aermin.oeztuerk@wolke.example");
  assert.equal(addr("ÜLLA", "STRAẞE"), "uella.strasse@wolke.example");
});

test("Namensregel: Akzente und nordische Buchstaben sinnvoll", () => {
  assert.equal(addr("José", "Muñoz"), "jose.munoz@wolke.example");
  assert.equal(addr("François", "Lefèvre"), "francois.lefevre@wolke.example");
  assert.equal(addr("Søren", "Kierkegård"), "soeren.kierkegaard@wolke.example");
  assert.equal(addr("Łukasz", "Żółć"), "lukasz.zolc@wolke.example");
  assert.equal(addr("Dušan", "Čech"), "dusan.cech@wolke.example");
  assert.equal(transliterate("Æble Œuvre"), "aeble oeuvre");
});

test("Namensregel: nur ein Name → name@", () => {
  assert.equal(addr("Cher", undefined), "cher@wolke.example");
  assert.equal(addr(undefined, "Prince"), "prince@wolke.example");
  assert.equal(addr("  ", "Madonna"), "madonna@wolke.example");
});

test("Namensregel: Bindestrich-Namen, Doppelnamen, Zusätze, Apostroph", () => {
  assert.equal(addr("Hans-Peter", "Müller-Lüdenscheidt"), "hans-peter.mueller-luedenscheidt@wolke.example");
  assert.equal(addr("Anna Maria", "von der Heide"), "anna-maria.von-der-heide@wolke.example");
  assert.equal(addr("Sinéad", "O'Connor"), "sinead.oconnor@wolke.example");
  assert.equal(addr("J. R.", "Ewing"), "j-r.ewing@wolke.example");
  assert.equal(addr("Anne -", "- Berg"), "anne.berg@wolke.example");
});

test("Namensregel: kein Name oder nicht umschreibbar → Meldung statt Ratespiel", () => {
  assert.match(addr(undefined, undefined), /kein verwertbarer/);
  assert.match(addr("Иван", "Петров"), /ohne Umschrift/);
  const r = namePart("Ἀλέξανδρος");
  assert.equal(r.ok, false);
});

test("Kollisionen werden erkannt (nie durchnummerieren)", () => {
  const c = collisions([
    { key: "a", address: "max.muster@wolke.example" },
    { key: "b", address: "Max.Muster@wolke.example" },
    { key: "c", address: "eva.muster@wolke.example" },
  ]);
  assert.deepEqual([...c.entries()], [["max.muster@wolke.example", ["a", "b"]]]);
  // Müller und Mueller ergeben dieselbe Adresse
  assert.equal(addr("Max", "Müller"), addr("Max", "Mueller"));
});

test("Rollen-Gruppen GR-FP-<lokalteil>", () => {
  assert.equal(roleLocalPart("GR-FP-info"), "info");
  assert.equal(roleLocalPart("gr-fp-Beispielteam"), "beispielteam");
  assert.equal(roleLocalPart("GR-Mail-Nutzer"), undefined);
});

test("objectGUID: Byte-Reihenfolge wie AD (Beispielwert)", () => {
  const b = Buffer.from("443322116655884799aabbccddeeff00", "hex");
  assert.equal(guidFromBytes(b), "11223344-5566-4788-99aa-bbccddeeff00");
  assert.equal(guidToFilterValue("11223344-5566-4788-99aa-bbccddeeff00"), "\\44\\33\\22\\11\\66\\55\\88\\47\\99\\aa\\bb\\cc\\dd\\ee\\ff\\00");
});

test("AD-Hilfen: accountExpires, Filter-Maskierung, DN unterhalb", () => {
  assert.equal(isExpired("0"), false);
  assert.equal(isExpired("9223372036854775807"), false);
  assert.equal(isExpired("130000000000000000"), true); // 2012
  assert.equal(isExpired(String((BigInt(Date.now() + 86400000) + 11644473600000n) * 10000n)), false);
  assert.equal(escFilter("a*(b)\\"), "a\\2a\\28b\\29\\5c");
  assert.equal(dnUnder("CN=x,OU=Benutzer,OU=Firma,DC=wolke,DC=int", "ou=benutzer, ou=firma,dc=wolke,dc=int"), true);
  assert.equal(dnUnder("CN=x,OU=Admins,OU=Firma,DC=wolke,DC=int", "OU=Benutzer,OU=Firma,DC=wolke,DC=int"), false);
});
