<#-- IdiotenCloud: zweiter Faktor (Einmalcode aus der Authenticator-App) im gleichen Rahmen -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp'); section>
  <#if section = "header">
    ${msg("icOtpTitle")}
  <#elseif section = "subtitle">
    <p class="ic-subtitle">${msg("icOtpSubtitle")}</p>
  <#elseif section = "form">
    <form id="kc-otp-login-form" class="ic-form" action="${url.loginAction}" method="post">
      <#if otpLogin.userOtpCredentials?size gt 1>
        <fieldset class="ic-otp-choice">
          <legend>${msg("icOtpDevice")}</legend>
          <#list otpLogin.userOtpCredentials as otpCredential>
            <label class="ic-otp-item">
              <input type="radio" name="selectedCredentialId" value="${otpCredential.id}" <#if otpCredential.id == otpLogin.selectedCredentialId>checked</#if>>
              <span>${otpCredential.userLabel}</span>
            </label>
          </#list>
        </fieldset>
      </#if>

      <div class="ic-field">
        <label for="otp">${msg("loginOtpOneTime")}</label>
        <input id="otp" name="otp" type="text" class="ic-input ic-input-code" autocomplete="one-time-code"
               inputmode="numeric" pattern="[0-9]*" maxlength="8" autofocus
               aria-invalid="<#if messagesPerField.existsError('totp')>true<#else>false</#if>"
               <#if messagesPerField.existsError('totp')>aria-describedby="input-error-otp-code"</#if>>
        <#if messagesPerField.existsError('totp')>
          <span id="input-error-otp-code" class="ic-field-error" aria-live="polite">${kcSanitize(messagesPerField.get('totp'))?no_esc}</span>
        </#if>
        <span class="ic-hint">${msg("icOtpHelp")}</span>
      </div>

      <button id="kc-login" name="login" type="submit" class="ic-btn ic-btn-primary ic-btn-lg ic-btn-block">${msg("icOtpSubmit")}</button>
    </form>
  </#if>
</@layout.registrationLayout>
