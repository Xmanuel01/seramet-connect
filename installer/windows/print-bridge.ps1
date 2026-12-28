<#
.SYNOPSIS
  Closes the Seramet window and printer service so their files can be replaced, and starts the
  printer service again.

.DESCRIPTION
  SerametPrintBridge.exe runs from the installation folder in each signed-in user's session, which
  locks its file. Stop closes only the copies running from -AppDir and notes who was running them
  in -StateFile. Start runs it again for those users, without the installer's administrator rights.
  Print jobs wait in the service's own queue meanwhile.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet("Stop", "Start")][string]$Action,
  [Parameter(Mandatory = $true)][string]$AppDir,
  [string]$StateFile = ""
)
$ErrorActionPreference = "Stop"
# As in configure-runtime.ps1: use Windows PowerShell's own modules.
$env:PSModulePath = @(
  (Join-Path $env:ProgramFiles "WindowsPowerShell\Modules"),
  (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\Modules")
) -join ";"
$exe = Join-Path $AppDir "SerametPrintBridge.exe"

if ($Action -eq "Stop") {
  # The Seramet window: asked to close first, so the page can finish saving.
  foreach ($window in @(Get-CimInstance Win32_Process -Filter "Name='Seramet.exe'" |
      Where-Object { $_.ExecutablePath -eq (Join-Path $AppDir "Seramet.exe") })) {
    $process = Get-Process -Id $window.ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    if (-not ($process.CloseMainWindow() -and $process.WaitForExit(10000))) {
      Stop-Process -Id $window.ProcessId -Force -ErrorAction SilentlyContinue
      Wait-Process -Id $window.ProcessId -Timeout 15 -ErrorAction SilentlyContinue
    }
  }
  $running = @(Get-CimInstance Win32_Process -Filter "Name='SerametPrintBridge.exe'" |
    Where-Object { $_.ExecutablePath -eq $exe })
  $owners = @()
  foreach ($process in $running) {
    $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwner
    if ($owner.User) { $owners += "$($owner.Domain)\$($owner.User)" }
  }
  if ($StateFile -and $owners) { $owners | Sort-Object -Unique | Set-Content -Path $StateFile -Encoding UTF8 }
  foreach ($process in $running) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    Wait-Process -Id $process.ProcessId -Timeout 15 -ErrorAction SilentlyContinue
  }
  Write-Host "Closed the printer service ($($running.Count))."
  exit 0
}

if (-not ($StateFile -and (Test-Path $StateFile))) { exit 0 }
$failed = $false
foreach ($user in @(Get-Content -Path $StateFile -Encoding UTF8 | Where-Object { $_ })) {
  $task = "Seramet Printer Service Restart"
  try {
    $run = New-ScheduledTaskAction -Execute $exe -Argument "--service" -WorkingDirectory $AppDir
    $as = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -Priority 5
    Register-ScheduledTask -TaskName $task -Action $run -Principal $as -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $task
    Start-Sleep -Seconds 3
    Write-Host "Started the printer service again."
  } catch {
    $failed = $true
    Write-Warning "The printer service starts again at the next sign-in: $($_.Exception.Message)"
  } finally {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  }
}
Remove-Item -Force $StateFile -ErrorAction SilentlyContinue
if ($failed) { exit 1 }
exit 0
