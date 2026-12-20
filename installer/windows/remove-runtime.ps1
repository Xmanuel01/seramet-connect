<#
.SYNOPSIS
  Stops and removes the Seramet runtime task and firewall rules. Run by the uninstaller.

.DESCRIPTION
  Keeps %ProgramData%\Seramet\Runtime (database, backups, logs, secrets) unless -RemoveData.
  With -RemoveData it first asks the runtime whether this PC holds sales that have not reached
  the cloud; if it does, nothing is deleted (exit 3) unless -Force is also given.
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

if ($RemoveData -and (Test-Path $dataDir)) {
  if ((Test-Path $exe) -and (Test-Path $config) -and -not $Force) {
    # Exit code only: PowerShell 5.1 would turn the program's stderr into errors here.
    $ErrorActionPreference = "Continue"
    & $exe uninstall-check --config $config 2>&1 | ForEach-Object { "$_" } | Out-Host
    $code = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($code -eq 3) {
      Write-Warning "This PC holds sales that have not reached the cloud yet. The data was kept."
      exit 3
    }
  }
  Remove-Item -Recurse -Force $dataDir
  Write-Host "Removed $dataDir."
} else {
  Write-Host "Kept $dataDir."
}
exit 0
