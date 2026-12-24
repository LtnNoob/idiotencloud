# VORLAGE (nicht automatisch ausgeführt) – Windows-Aufgabenplanung für den IdiotenCloud-Begleiter.
# Startet den Begleiter bei der Anmeldung als die angemeldete Person (kein Administrator, kein Dienstkonto),
# damit claude ihren lokalen Login benutzt; bei Absturz Neustart nach einer Minute.
# Ausführen in einer normalen PowerShell der Person, nachdem gekoppelt wurde:
#   powershell -ExecutionPolicy Bypass -File .\aufgabe-einrichten.ps1 -Ordner "$env:USERPROFILE\idiotencloud-begleiter"
# Entfernen: Unregister-ScheduledTask -TaskName "IdiotenCloud-Begleiter" -Confirm:$false
param(
  [string]$Ordner = "$env:USERPROFILE\idiotencloud-begleiter",
  [string]$Node = (Get-Command node.exe -ErrorAction Stop).Source
)
$skript = Join-Path $Ordner "begleiter.mjs"
if (-not (Test-Path $skript)) { throw "begleiter.mjs nicht gefunden: $skript" }
$log = Join-Path $env:LOCALAPPDATA "IdiotenCloud\begleiter.log"
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
# Ausgabe in eine Protokolldatei (greppbar "begleiter …"); cmd nur für die Umleitung, Argumente sind feste Pfade
$aktion = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"`"$Node`" `"$skript`" lauf >> `"$log`" 2>&1`"" -WorkingDirectory $Ordner
$ausloeser = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$einst = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$person = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName "IdiotenCloud-Begleiter" -Action $aktion -Trigger $ausloeser -Settings $einst -Principal $person -Description "IdiotenCloud-Begleiter (Meine Sitzungen, laeuft mit Claude Code)" -Force | Out-Null
Start-ScheduledTask -TaskName "IdiotenCloud-Begleiter"
Write-Host "Aufgabe eingerichtet und gestartet. Protokoll: $log"
