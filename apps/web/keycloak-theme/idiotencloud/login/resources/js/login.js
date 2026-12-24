// Sprachauswahl in der Fusszeile: Wechsel lädt die Seite in der gewählten Sprache (Keycloak-Locale-URL).
document.addEventListener("DOMContentLoaded", function () {
  var sel = document.getElementById("ic-locale");
  if (sel) sel.addEventListener("change", function () { if (sel.value) window.location.href = sel.value; });
});
