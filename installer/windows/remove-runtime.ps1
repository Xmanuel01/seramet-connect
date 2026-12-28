<#
.SYNOPSIS
  Stops and removes the Seramet runtime task and firewall rules. Run by the uninstaller.

.DESCRIPTION
  Keeps %ProgramData%\Seramet\Runtime (database, backups, logs, secrets) unless -RemoveData.
  With -RemoveData it first asks the runtime whether this PC holds sales that have not reached
  the cloud; if it does, nothing is deleted (exit 3) unless -Force is also given. If the check
  cannot run or does not answer cleanly, nothing is deleted either (exit 4) unless -Force.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$AppDir,
  [switch]$RemoveData,
  [switch]$Force,
  [switch]$KeepTask,
  [string]$TaskName = "Seramet Local Runtime"
)
$ErrorActionPreference = "Stop"
# A PowerShell 7 module path inherited from the calling process breaks Windows PowerShell's own
# modules (Set-Acl, ScheduledTasks: "type data already present"). Use this host's own path.
$env:PSModulePath = @(
  (Join-Path $env:ProgramFiles "WindowsPowerShell\Modules"),
  (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\Modules")
) -join ";"
$dataDir = Join-Path $env:ProgramData "Seramet\Runtime"
$config = Join-Path $dataDir "runtime.config.json"
$exe = Join-Path $AppDir "SerametRuntime.exe"

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  # Give the runtime time to finish writes and release its lock.
  Start-Sleep -Seconds 3
  if (-not $KeepTask) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
}
Get-Process -Name "SerametRuntime" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if ($KeepTask) { exit 0 }
foreach ($name in @("Seramet hub devices (TCP)", "Seramet hub discovery (UDP)")) {
  Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
}
foreach ($folder in @("CommonDesktopDirectory", "CommonPrograms")) {
  foreach ($name in @("Seramet.lnk", "Seramet.url")) {
    $icon = Join-Path ([Environment]::GetFolderPath($folder)) $name
    if (Test-Path $icon) { Remove-Item -Force $icon -ErrorAction SilentlyContinue }
  }
}
Remove-Item -Path "HKLM:\Software\Seramet" -Recurse -Force -ErrorAction SilentlyContinue
# "Open when I sign in" and the first-start answers of everyone signed in to this PC now.
foreach ($person in @(Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.Name -match "S-1-5-21-[\d-]+$" })) {
  Remove-ItemProperty -Path "Registry::$($person.Name)\Software\Microsoft\Windows\CurrentVersion\Run" -Name "Seramet" -ErrorAction SilentlyContinue
  Remove-Item -Path "Registry::$($person.Name)\Software\Seramet\App" -Recurse -Force -ErrorAction SilentlyContinue
}

if ($RemoveData -and (Test-Path $dataDir)) {
  if (-not $Force) {
    # A hub's unsent sales exist nowhere else, so delete only on a clean "nothing pending".
    if (-not ((Test-Path $exe) -and (Test-Path $config))) {
      Write-Warning "Could not check for sales that have not reached the cloud. The data was kept."
      exit 4
    }
    # Exit code only: PowerShell 5.1 would turn the program's stderr into errors here.
    $ErrorActionPreference = "Continue"
    & $exe uninstall-check --config $config 2>&1 | ForEach-Object { "$_" } | Out-Host
    $code = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($code -eq 3) {
      Write-Warning "This PC holds sales that have not reached the cloud yet. The data was kept."
      exit 3
    }
    if ($code -ne 0) {
      Write-Warning "The check for unsent sales failed (code $code). The data was kept."
      exit 4
    }
  }
  Remove-Item -Recurse -Force $dataDir
  Write-Host "Removed $dataDir."
} else {
  Write-Host "Kept $dataDir."
}
exit 0
