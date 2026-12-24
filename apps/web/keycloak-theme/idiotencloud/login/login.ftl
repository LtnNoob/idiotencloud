<#-- IdiotenCloud: Anmeldung (Benutzername/E-Mail + Passwort) nach Login.dc.html -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password') displayInfo=realm.password && realm.registrationAllowed && !registrationDisabled??; section>
  <#if section = "header">
    ${msg("icSignInTitle")}
  <#elseif section = "subtitle">
    <p class="ic-subtitle">${msg("icSignInSubtitle")}</p>
  <#elseif section = "form">
    <#if realm.password>
      <form id="kc-form-login" class="ic-form" action="${url.loginAction}" method="post" novalidate>
        <#if !usernameHidden??>
          <div class="ic-field">
            <label for="username">
              <#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if>
            </label>
            <input id="username" name="username" type="text" class="ic-input" value="${(login.username!'')}"
                   autocomplete="username" autocapitalize="none" spellcheck="false" autofocus
                   aria-invalid="<#if messagesPerField.existsError('username','password')>true<#else>false</#if>"
                   <#if messagesPerField.existsError('username','password')>aria-describedby="input-error"</#if>>
          </div>
        </#if>

        <div class="ic-field">
          <span class="ic-field-row">
            <label for="password">${msg("password")}</label>
            <#if realm.resetPasswordAllowed>
              <a href="${url.loginResetCredentialsUrl}">${msg("doForgotPassword")}</a>
            </#if>
          </span>
          <input id="password" name="password" type="password" class="ic-input" autocomplete="current-password"
                 <#if usernameHidden??>autofocus</#if>
                 aria-invalid="<#if messagesPerField.existsError('username','password')>true<#else>false</#if>"
                 <#if messagesPerField.existsError('username','password')>aria-describedby="input-error"</#if>>
          <#if messagesPerField.existsError('username','password')>
            <span id="input-error" class="ic-field-error" aria-live="polite">${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}</span>
          </#if>
        </div>

        <#if realm.rememberMe && !usernameHidden??>
          <label class="ic-check">
            <input id="rememberMe" name="rememberMe" type="checkbox" <#if login.rememberMe??>checked</#if>>
            ${msg("icRememberMe")}
          </label>
        </#if>

        <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if>>
        <button id="kc-login" name="login" type="submit" class="ic-btn ic-btn-primary ic-btn-lg ic-btn-block">${msg("doLogIn")}</button>
      </form>
    </#if>
  <#elseif section = "socialProviders">
    <#if realm.password && social?? && social.providers?has_content>
      <div class="ic-or"><span>${msg("icOr")}</span></div>
      <ul class="ic-social">
        <#list social.providers as p>
          <li>
            <a id="social-${p.alias}" class="ic-btn ic-btn-secondary ic-btn-lg ic-btn-block" href="${p.loginUrl}">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 18v3h4v-2h2v-2h2l1.4-1.4A6.5 6.5 0 1 0 7.4 11.4z"/><circle cx="16.5" cy="7.5" r="1.5"/></svg>
              ${msg("icSignInWith", p.displayName!p.alias)}
            </a>
          </li>
        </#list>
      </ul>
    </#if>
    <p class="ic-note">${msg("icOtpHint")}</p>
  <#elseif section = "info">
    <#if realm.password && realm.registrationAllowed && !registrationDisabled??>
      <span>${msg("noAccount")} <a href="${url.registrationUrl}">${msg("doRegister")}</a></span>
    </#if>
  </#if>
</@layout.registrationLayout>
