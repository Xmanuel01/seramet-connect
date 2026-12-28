<#
.SYNOPSIS
  CI only: looks at the Seramet window as a person would. Prints its title and the names of what is
  in it as JSON, saves a picture of the screen (with a small copy in the log), and clicks a button
  with the mouse when -Press names one.
#>
param([Parameter(Mandatory = $true)][string]$Picture, [string]$Press = "", [int]$Seconds = 40)
$ErrorActionPreference = "Stop"
$env:PSModulePath = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\Modules"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
$root = [Windows.Automation.AutomationElement]::RootElement
$scope = [Windows.Automation.TreeScope]
$deadline = (Get-Date).AddSeconds($Seconds)
$window = $null
while (-not $window -and (Get-Date) -lt $deadline) {
  foreach ($process in @(Get-Process -Name Seramet -ErrorAction SilentlyContinue)) {
    $mine = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ProcessIdProperty, $process.Id)
    $window = $root.FindFirst($scope::Children, $mine)
    if ($window) { break }
  }
  if (-not $window) { Start-Sleep -Milliseconds 500 }
}
$names = @()
if ($window) {
  Start-Sleep -Seconds 1
  $names = @($window.FindAll($scope::Descendants, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Picture) | Out-Null
try {
  $screen = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap = New-Object Drawing.Bitmap($screen.Width, $screen.Height)
  [Drawing.Graphics]::FromImage($bitmap).CopyFromScreen($screen.Location, [Drawing.Point]::Empty, $screen.Size)
  $bitmap.Save($Picture)
  $small = New-Object Drawing.Bitmap($bitmap, 900, [int](900 * $screen.Height / $screen.Width))
  $stream = New-Object IO.MemoryStream
  $small.Save($stream, [Drawing.Imaging.ImageFormat]::Jpeg)
  Write-Output "PICTURE $(Split-Path -Leaf $Picture) $([Convert]::ToBase64String($stream.ToArray()))"
} catch { [Console]::Error.WriteLine("No picture: $($_.Exception.Message)") }
$pressed = $false
if ($window -and $Press) {
  $named = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $Press)
  $button = $window.FindFirst($scope::Descendants, $named)
  if ($button) {
    Add-Type -Namespace Smoke -Name Mouse -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr window);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, System.UIntPtr extra);
"@
    $place = $button.Current.BoundingRectangle
    [Smoke.Mouse]::SetForegroundWindow([IntPtr]$window.Current.NativeWindowHandle) | Out-Null
    [Smoke.Mouse]::SetCursorPos([int]($place.X + $place.Width / 2), [int]($place.Y + $place.Height / 2)) | Out-Null
    Start-Sleep -Milliseconds 300
    [Smoke.Mouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [Smoke.Mouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    $pressed = $true
  }
}
$title = ""
if ($window) { $title = $window.Current.Name }
@{ open = [bool]$window; title = $title; names = $names; pressed = $pressed } | ConvertTo-Json -Compress
