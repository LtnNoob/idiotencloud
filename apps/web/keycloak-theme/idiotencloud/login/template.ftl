<#-- IdiotenCloud: Seitenrahmen aller Login-Seiten (links Markenspalte, rechts Karte, darunter Sprache/Links). -->
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false showAnotherWayIfPresent=true displayWide=false others...>
<#assign lang = (locale.currentLanguageTag)!"de">
<#assign rtl = ["ar", "he", "fa", "ur"]?seq_contains(lang?split("-")[0])>
<!DOCTYPE html>
<html lang="${lang}" dir="${rtl?then('rtl', 'ltr')}" class="${properties.kcHtmlClass!}">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
  <meta name="robots" content="noindex, nofollow">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${msg("icPageTitle")}</title>
  <link rel="icon" href="${url.resourcesPath}/img/favicon.svg" type="image/svg+xml">
  <#if properties.styles?has_content>
    <#list properties.styles?split(' ') as style>
  <link href="${url.resourcesPath}/${style}" rel="stylesheet">
    </#list>
  </#if>
  <#if properties.scripts?has_content>
    <#list properties.scripts?split(' ') as script>
  <script src="${url.resourcesPath}/${script}" defer></script>
    </#list>
  </#if>
</head>
<body class="${properties.kcBodyClass!} ${bodyClass}">
<div class="ic-page">
  <section class="ic-brand" aria-label="${msg('icProductName')}">
    <div class="ic-logo">
      <span class="ic-logo-tile" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="5" r="2"/><circle cx="12" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="12" cy="19" r="2"/><circle cx="19" cy="19" r="2"/></svg>
      </span>
      <span class="ic-logo-name">${msg("icProductName")}</span>
    </div>
    <div class="ic-claim">
      <h1>${msg("icHeadline")}</h1>
      <p>${msg("icSubline")}</p>
    </div>
    <ul class="ic-apps">
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M2 6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zm20 1-10 6L2 7"/></svg></span>${msg("icAppMail")}</li>
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/></svg></span>${msg("icAppFiles")}</li>
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/></svg></span>${msg("icAppOffice")}</li>
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>${msg("icAppChat")}</li>
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M9 11l3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg></span>${msg("icAppTasks")}</li>
      <li><span aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m4 17 6-6-6-6M12 19h8"/></svg></span>${msg("icAppOpenCode")}</li>
    </ul>
    <p class="ic-brand-foot">${msg("icFooter")}</p>
  </section>

  <main class="ic-main">
    <div class="ic-card">
      <div class="ic-card-head">
        <h2 id="kc-page-title"><#nested "header"></h2>
        <#if !(auth?has_content && auth.showUsername() && !auth.showResetCredentials())>
          <#nested "subtitle">
        </#if>
      </div>

      <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
        <div class="ic-attempted">
          <span class="ic-attempted-name">${auth.attemptedUsername}</span>
          <a href="${url.loginRestartFlowUrl}">${msg("restartLoginTooltip")}</a>
        </div>
      </#if>

      <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
        <div class="${properties.kcAlertClass!} ic-alert-${message.type}" role="${(message.type == 'error')?then('alert', 'status')}">
          <span class="${properties.kcAlertTitleClass!}">${kcSanitize(message.summary)?no_esc}</span>
        </div>
      </#if>

      <#nested "form">

      <#if auth?has_content && auth.showTryAnotherWayLink() && showAnotherWayIfPresent>
        <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post" class="ic-another">
          <input type="hidden" name="tryAnotherWay" value="on">
          <button type="submit" class="ic-linkbtn">${msg("doTryAnotherWay")}</button>
        </form>
      </#if>

      <#nested "socialProviders">

      <#if displayInfo>
        <div class="ic-info"><#nested "info"></div>
      </#if>
    </div>

    <div class="ic-footer">
      <#if realm.internationalizationEnabled && locale.supported?size gt 1>
        <label class="ic-lang">${msg("icLanguage")}
          <select id="ic-locale" aria-label="${msg('icLanguage')}">
            <#list locale.supported as l>
              <option value="${l.url}" <#if l.languageTag == lang>selected</#if>>${l.label}</option>
            </#list>
          </select>
        </label>
      </#if>
      <#if properties.icPrivacyUrl?has_content><a href="${properties.icPrivacyUrl}">${msg("icPrivacy")}</a></#if>
      <#if properties.icHelpUrl?has_content><a href="${properties.icHelpUrl}">${msg("icHelp")}</a></#if>
      <span>${msg("icIdentity")}</span>
    </div>
  </main>
</div>
</body>
</html>
</#macro>
