<#
.SYNOPSIS
  Registers the Seramet local runtime to start at Windows start-up, before anyone signs in.

.DESCRIPTION
  Development and test distribution for hybrid Phase 3 (the signed installer and automatic
  updates belong to a later phase). Node.exe is not a native Windows service, so the runtime is
  registered as a Task Scheduler task that runs at system start-up as the built-in, low-privilege
  LOCAL SERVICE account and is restarted by Windows if it stops. Data, logs, secrets and backups
  live in %ProgramData%\Seramet\Runtime, readable only by LOCAL SERVICE, SYSTEM and
  Administrators. Secrets are sealed with DPAPI for the LOCAL SERVICE account.

  NOT VERIFIED on Windows by the Phase 3 build (written and reviewed on Linux). Run it on a test
  till first; see docs/hybrid/phase-3/WINDOWS_SERVICE.md.

.PARAMETER NodePath
  node.exe to run (Node 22.16 or later, x64). Defaults to node.exe beside this script.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-service.ps1
#>
[CmdletBinding()]
param(
  [string]$NodePath = (Join-Path $PSScriptRoot "node.exe"),
  [string]$TaskName = "Seramet Local Runtime"
)
$ErrorActionPreference = "Stop"

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Run this script from an elevated (Administrator) PowerShell."
}
if (-not [Environment]::Is64BitOperatingSystem) { throw "Seramet's local runtime needs 64-bit Windows." }
if (-not (Test-Path $NodePath)) { throw "node.exe not found at $NodePath" }
$nodeVersion = (& $NodePath --version).TrimStart("v")
if ([version]$nodeVersion -lt [version]"22.16.0") { throw "Node $nodeVersion is too old; 22.16 or later is required." }

$appDir = Join-Path $env:ProgramFiles "Seramet\Runtime"
$dataDir = Join-Path $env:ProgramData "Seramet\Runtime"
New-Item -ItemType Directory -Force -Path $appDir, $dataDir | Out-Null

# Program files: copy the bundle, migrations and node.exe; read-only for the service account.
Copy-Item -Force (Join-Path $PSScriptRoot "seramet-runtime.mjs") $appDir
Copy-Item -Force -Recurse (Join-Path $PSScriptRoot "migrations") $appDir
Copy-Item -Force (Join-Path $PSScriptRoot "BUILD.json") $appDir -ErrorAction SilentlyContinue
if ((Resolve-Path $NodePath).Path -ne (Join-Path $appDir "node.exe")) { Copy-Item -Force $NodePath (Join-Path $appDir "node.exe") }

$config = Join-Path $dataDir "runtime.config.json"
if (-not (Test-Path $config)) {
  Copy-Item (Join-Path $PSScriptRoot "runtime.config.example.json") $config
}

# Data directory ACL: no inheritance; LOCAL SERVICE modify, SYSTEM and Administrators full.
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]"ContainerInherit,ObjectInherit"
foreach ($rule in @(
    @("NT AUTHORITY\SYSTEM", "FullControl"),
    @("BUILTIN\Administrators", "FullControl"),
    @("NT AUTHORITY\LOCAL SERVICE", "Modify"))) {
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($rule[0], $rule[1], $inherit, "None", "Allow")))
}
Set-Acl -Path $dataDir -AclObject $acl

$node = Join-Path $appDir "node.exe"
$bundle = Join-Path $appDir "seramet-runtime.mjs"
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$bundle`" run --config `"$config`"" -WorkingDirectory $appDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$servicePrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\LOCAL SERVICE" -LogonType ServiceAccount -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $servicePrincipal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Start-Sleep -Seconds 3
try {
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:47821/local/v1/health" -TimeoutSec 5
  Write-Host "Seramet local runtime $($health.version) is running. Installation: $($health.installation)."
} catch {
  Write-Warning "The task is registered but the runtime did not answer yet. Check $dataDir\logs\runtime.log."
}
