<#
.SYNOPSIS
  Configures and starts the Seramet runtime after the installer has copied its files.
  Run by the Seramet installer (elevated). Safe to run again: repair and upgrade use it too.

.DESCRIPTION
  - Data, logs, secrets and backups live in %ProgramData%\Seramet\Runtime, readable only by
    LOCAL SERVICE, SYSTEM and Administrators. Secrets are sealed with DPAPI by the runtime.
  - An existing runtime.config.json is never overwritten (upgrades keep the branch's settings).
  - The runtime runs as a Task Scheduler task at system start-up as LOCAL SERVICE and is
    restarted by Windows if it stops (automatic recovery).
  - A hub opens TCP 47823 (devices) and UDP 47824 (discovery) on the Private network profile only.
  See docs/hybrid/phase-5/WINDOWS_INSTALLER.md.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$AppDir,
  [ValidateSet("hub", "terminal")][string]$Role = "hub",
  [string]$HubAddress = "",
  # Empty: the live cloud for a production installation, and no cloud at all otherwise. A test or
  # certification installation may never sync with the live cloud (src/local-runtime/config.ts).
  [string]$CloudBaseUrl = "",
  [ValidateSet("production", "certification", "test")][string]$Environment = "production",
  [switch]$EnableLan,
  [string]$TaskName = "Seramet Local Runtime"
)
$ErrorActionPreference = "Stop"
# A PowerShell 7 module path inherited from the calling process breaks Windows PowerShell's own
# modules (Set-Acl, ScheduledTasks: "type data already present"). Use this host's own path.
$env:PSModulePath = @(
  (Join-Path $env:ProgramFiles "WindowsPowerShell\Modules"),
  (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\Modules")
) -join ";"

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "The Seramet installer must run as an administrator."
}
$exe = Join-Path $AppDir "SerametRuntime.exe"
if (-not (Test-Path $exe)) { throw "SerametRuntime.exe not found in $AppDir" }

$dataDir = Join-Path $env:ProgramData "Seramet\Runtime"
New-Item -ItemType Directory -Force -Path (Join-Path $dataDir "logs") | Out-Null
# A record of every install, repair and upgrade for support (no secrets are printed here).
Start-Transcript -Path (Join-Path $dataDir "logs\install.log") -Append | Out-Null

# A standard user may create folders in %ProgramData%. Whoever created Seramet or Runtime first
# would stay its owner and could grant themselves access again, so Administrators take ownership
# of both, as well as replacing their permissions.
$administrators = New-Object Security.Principal.NTAccount("BUILTIN\Administrators")

# Parent folder ACL: no inheritance; SYSTEM and Administrators full, everyone else may only look.
$parentDir = Split-Path -Parent $dataDir
$parentAcl = New-Object Security.AccessControl.DirectorySecurity
$parentAcl.SetOwner($administrators)
$parentAcl.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]"ContainerInherit,ObjectInherit"
foreach ($rule in @(
    @("NT AUTHORITY\SYSTEM", "FullControl"),
    @("BUILTIN\Administrators", "FullControl"),
    @("NT AUTHORITY\LOCAL SERVICE", "ReadAndExecute"),
    @("BUILTIN\Users", "ReadAndExecute"))) {
  $parentAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($rule[0], $rule[1], $inherit, "None", "Allow")))
}
Set-Acl -Path $parentDir -AclObject $parentAcl

# Data directory ACL: no inheritance; LOCAL SERVICE modify, SYSTEM and Administrators full.
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($administrators)
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @(
    @("NT AUTHORITY\SYSTEM", "FullControl"),
    @("BUILTIN\Administrators", "FullControl"),
    @("NT AUTHORITY\LOCAL SERVICE", "Modify"))) {
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($rule[0], $rule[1], $inherit, "None", "Allow")))
}
Set-Acl -Path $dataDir -AclObject $acl

$config = Join-Path $dataDir "runtime.config.json"
if (-not (Test-Path $config)) {
  $liveCloud = "https://pos.seramet.co.ke"
  $settings = [ordered]@{
    role = $Role
    environment = $Environment
    port = 47821
    allowedOrigins = @($(if ($CloudBaseUrl) { $CloudBaseUrl } else { $liveCloud }))
    dataDirectory = $dataDir
  }
  if ($CloudBaseUrl) {
    $settings.cloudBaseUrl = $CloudBaseUrl
  } elseif ($Environment -eq "production") {
    $settings.cloudBaseUrl = $liveCloud
  }
  if ($Role -eq "hub") {
    $settings.lan = [ordered]@{ enabled = [bool]$EnableLan; port = 47823; discovery = @{ enabled = $true; port = 47824 } }
  } elseif ($HubAddress) {
    $settings.terminal = @{ hubAddress = $HubAddress }
  }
  # UTF-8 without a byte order mark (the runtime also accepts one).
  [IO.File]::WriteAllText($config, ($settings | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  Write-Host "Wrote $config ($Role)."
} else {
  Write-Host "Kept the existing configuration $config."
}

# Runs the runtime's command line and returns its exit code. Windows PowerShell 5.1 turns a
# native program's stderr into errors when output is redirected (as the installer does), so
# errors are judged by the exit code alone here.
function Invoke-Runtime([string[]]$Arguments) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $exe @Arguments 2>&1 | ForEach-Object { "$_" } | Out-Host
    return $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
}

# Integrity of what was just installed.
$code = Invoke-Runtime @("verify-install", "--config", $config)
if ($code -ne 0) { throw "The installed files do not match this release (verify-install exit $code)." }

$action = New-ScheduledTaskAction -Execute $exe -Argument "run --config `"$config`"" -WorkingDirectory $AppDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$servicePrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\LOCAL SERVICE" -LogonType ServiceAccount -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $servicePrincipal -Settings $taskSettings -Force | Out-Null

# Branch network rules for a hub (Private profile only; never Public).
$configured = Get-Content -Raw $config | ConvertFrom-Json
foreach ($name in @("Seramet hub devices (TCP)", "Seramet hub discovery (UDP)")) {
  Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule
}
if ($configured.role -ne "terminal" -and $configured.lan -and $configured.lan.enabled) {
  New-NetFirewallRule -DisplayName "Seramet hub devices (TCP)" -Direction Inbound -Protocol TCP -LocalPort $configured.lan.port -Program $exe -Profile Private -Action Allow | Out-Null
  New-NetFirewallRule -DisplayName "Seramet hub discovery (UDP)" -Direction Inbound -Protocol UDP -LocalPort $configured.lan.discovery.port -Program $exe -Profile Private -Action Allow | Out-Null
}

# Seramet.exe shows Seramet in its own window. Tell it which address to open, and put it on the
# desktop and in the Start menu, replacing the web links of versions before 0.5.4. A missing icon
# never fails an install.
$appUrl = @($configured.allowedOrigins)[0]
if ($appUrl) {
  New-Item -Path "HKLM:\Software\Seramet" -Force | Out-Null
  Set-ItemProperty -Path "HKLM:\Software\Seramet" -Name "AppUrl" -Value $appUrl
}
$app = Join-Path $AppDir "Seramet.exe"
foreach ($folder in @("CommonDesktopDirectory", "CommonPrograms")) {
  $directory = [Environment]::GetFolderPath($folder)
  try {
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $directory "Seramet.lnk"))
    $shortcut.TargetPath = $app
    $shortcut.WorkingDirectory = $AppDir
    $shortcut.Description = "Seramet"
    $shortcut.Save()
    Remove-Item -Force (Join-Path $directory "Seramet.url") -ErrorAction SilentlyContinue
  } catch {
    Write-Warning "Could not create the Seramet icon ($folder): $($_.Exception.Message)"
  }
}

Start-ScheduledTask -TaskName $TaskName
$deadline = (Get-Date).AddSeconds(45)
do {
  Start-Sleep -Seconds 2
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:47821/local/v1/health" -TimeoutSec 5
    Write-Host "Seramet runtime is running ($($configured.role))."
    Stop-Transcript | Out-Null
    exit 0
  } catch {
    try {
      $status = Invoke-RestMethod -Uri "http://127.0.0.1:47821/local/v1/terminal/status" -TimeoutSec 5
      Write-Host "Seramet terminal is running."
      Stop-Transcript | Out-Null
      exit 0
    } catch { }
  }
} while ((Get-Date) -lt $deadline)
Write-Warning "The task is registered but the runtime has not answered yet. See $dataDir\logs."
Stop-Transcript | Out-Null
exit 0
