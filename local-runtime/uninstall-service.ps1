<#
.SYNOPSIS
  Stops and unregisters the Seramet local runtime task. Keeps the data directory (database,
  backups, logs) unless -RemoveData is given; removing it deletes any transaction that has not
  reached the cloud. NOT VERIFIED on Windows by the Phase 3 build.
#>
[CmdletBinding()]
param([string]$TaskName = "Seramet Local Runtime", [switch]$RemoveData)
$ErrorActionPreference = "Stop"
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Remove-Item -Recurse -Force (Join-Path $env:ProgramFiles "Seramet\Runtime") -ErrorAction SilentlyContinue
if ($RemoveData) {
  Write-Warning "Removing the runtime database, backups and logs."
  Remove-Item -Recurse -Force (Join-Path $env:ProgramData "Seramet\Runtime")
}
Write-Host "Seramet local runtime removed."
