; Seramet installer for 64-bit Windows (hybrid Phase 5).
; Built by scripts/build-windows-installer.mjs; see docs/hybrid/phase-5/WINDOWS_INSTALLER.md.
;
; Installs SerametRuntime.exe (the local runtime with its embedded Node.js and SQLite engine),
; Seramet.exe (Seramet in its own window), the database migrations, SerametPrintBridge.exe (the
; existing printer service) and the
; configuration scripts, then registers the runtime to start with Windows and recover by itself.
;
; Opened by hand it asks nothing: it installs this PC as the branch's main PC (hub), or upgrades
; what is there, then opens Seramet. The choices below are for whoever sets up other devices.
;
; Command line (all optional):
;   /S                 silent
;   /ROLE=hub|terminal this PC keeps the branch database (hub) or uses another PC's (terminal)
;   /HUB=host:port     terminal only: the hub's address (otherwise found by discovery)
;   /LAN=1             hub only: accept branch devices over the network (opens the firewall
;                      on the Private profile only)
;   /ENV=production|certification|test   default production
;   An existing installation is always upgraded in place with its settings kept.
; Uninstaller: /S, /REMOVEDATA=1 (delete the branch data; refused while sales are not
; uploaded unless /FORCE=1).

Unicode true
SetCompressor /SOLID lzma
; With SetShellVarContext all, $APPDATA is %ProgramData% (the runtime data lives in %ProgramData%\Seramet\Runtime).
RequestExecutionLevel admin
ManifestDPIAware true

!ifndef VERSION
  !error "Pass -DVERSION=x.y.z"
!endif
!ifndef STAGE
  !error "Pass -DSTAGE=<staged files directory>"
!endif
!ifndef OUTFILE
  !define OUTFILE "Seramet-${VERSION}.exe"
!endif

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "nsDialogs.nsh"

!define PRODUCT "Seramet"
!define PUBLISHER "Seramet"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\SerametRuntime"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${PRODUCT} ${VERSION}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\Seramet\Runtime"
BrandingText "${PRODUCT} ${VERSION}"

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "FileDescription" "${PRODUCT} installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Seramet"

Var Role
Var HubAddress
Var EnableLan
Var Environment
Var Existing
Var StoppedRuntime
Var RemoveData
Var ForceRemove
Var PowerShell
; Uninstall page control
Var KeepBox

!define MUI_ABORTWARNING
!define MUI_ICON "${STAGE}\seramet.ico"
!define MUI_UNICON "${STAGE}\seramet.ico"
; No questions and nothing to click: progress, then the window closes and Seramet opens. A failed
; installation stays open on its details.
AutoCloseWindow true
; No directory page: binaries that run as LOCAL SERVICE and elevated must sit in a folder only
; administrators can write to, so a new installation always goes to Program Files.
!insertmacro MUI_PAGE_INSTFILES
UninstPage custom un.KeepDataPage un.KeepDataPageLeave
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "${PRODUCT} needs 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  SetShellVarContext all
  StrCpy $Role "hub"
  StrCpy $EnableLan "0"
  StrCpy $Environment "production"
  StrCpy $StoppedRuntime "0"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/ROLE=" $1
  ${IfNot} ${Errors}
    ${If} $1 == "terminal"
      StrCpy $Role "terminal"
    ${EndIf}
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/HUB=" $HubAddress
  ClearErrors
  ${GetOptions} $0 "/LAN=" $1
  ${IfNot} ${Errors}
    StrCpy $EnableLan $1
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/ENV=" $1
  ${IfNot} ${Errors}
    ${If} $1 == "certification"
    ${OrIf} $1 == "test"
      StrCpy $Environment $1
    ${EndIf}
  ${EndIf}
  ; An existing installation means upgrade or repair: same folder, settings kept. Otherwise
  ; the default folder under Program Files, whatever /D= asked for.
  ReadRegStr $Existing HKLM "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $Existing != ""
    StrCpy $INSTDIR $Existing
  ${Else}
    StrCpy $INSTDIR "$PROGRAMFILES64\Seramet\Runtime"
  ${EndIf}
  ${DisableX64FSRedirection}
  StrCpy $PowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
FunctionEnd

Section "Seramet" SecRuntime
  SectionIn RO
  SetRegView 64
  ; Upgrade or repair: stop the running service first and take a verified backup of a hub's data.
  ${If} ${FileExists} "$INSTDIR\SerametRuntime.exe"
    DetailPrint "Closing the running Seramet"
    nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\remove-runtime.ps1" -AppDir "$INSTDIR" -KeepTask'
    Pop $0
    StrCpy $StoppedRuntime "1"
    ${If} ${FileExists} "$APPDATA\Seramet\Runtime\runtime.config.json"
      DetailPrint "Backing up the branch data before upgrading"
      nsExec::ExecToLog '"$INSTDIR\SerametRuntime.exe" backup --config "$APPDATA\Seramet\Runtime\runtime.config.json"'
      Pop $0
      ; A terminal has no database and reports success; a hub whose backup fails is not upgraded.
      ${If} $0 != "0"
        MessageBox MB_ICONSTOP "The branch data could not be backed up, so nothing was changed. Seramet will be restarted." /SD IDOK
        nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\configure-runtime.ps1" -AppDir "$INSTDIR"'
        Pop $1
        SetErrorLevel 2
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; The Seramet window and the printer service run from this folder in each signed-in user's session and lock their files.
  ; This version's script is used, because the installed version may not have one.
  InitPluginsDir
  File "/oname=$PLUGINSDIR\print-bridge.ps1" "${STAGE}\print-bridge.ps1"
  ${If} ${FileExists} "$INSTDIR\SerametPrintBridge.exe"
    DetailPrint "Closing the Seramet window and printer service"
    nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\print-bridge.ps1" -Action Stop -AppDir "$INSTDIR" -StateFile "$PLUGINSDIR\print-bridge-users.txt"'
    Pop $0
  ${EndIf}

  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*.*"
  Call StartPrintBridge
  Call InstallWebView

  StrCpy $1 ""
  ${If} $EnableLan == "1"
    StrCpy $1 "-EnableLan"
  ${EndIf}
  StrCpy $2 ""
  ${If} $HubAddress != ""
    StrCpy $2 '-HubAddress "$HubAddress"'
  ${EndIf}
  DetailPrint "Setting up Seramet"
  nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\configure-runtime.ps1" -AppDir "$INSTDIR" -Role $Role -Environment $Environment $1 $2'
  Pop $0
  ${If} $0 != "0"
    MessageBox MB_ICONSTOP "Seramet could not be set up (code $0). See the details above." /SD IDOK
    ; An upgrade stopped the runtime above: start its task again rather than leave the branch without it.
    ${If} $StoppedRuntime == "1"
      DetailPrint "Restarting Seramet"
      nsExec::ExecToLog `"$PowerShell" -NoProfile -ExecutionPolicy Bypass -Command "Start-ScheduledTask -TaskName 'Seramet Local Runtime'"`
      Pop $1
    ${EndIf}
    SetErrorLevel 2
    Abort
  ${EndIf}

  ; The existing printer service starts at each staff member's sign-in, from this folder.
  ${If} ${FileExists} "$INSTDIR\SerametPrintBridge.exe"
    WriteRegStr HKLM "${RUN_KEY}" "SerametPrintBridge" '"$INSTDIR\SerametPrintBridge.exe" --service'
  ${EndIf}

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ; The name alone: Windows shows the version (DisplayVersion) beside it.
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\seramet.ico"
  WriteRegStr HKLM "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "NoModify" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" "EstimatedSize" "$0"
  ; Redraw the desktop, or a web link this version replaced can still show beside the app.
  System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, p 0, p 0)'
SectionEnd

; Starts the printer service again for the users it was closed for; does nothing otherwise.
Function StartPrintBridge
  ${If} ${FileExists} "$PLUGINSDIR\print-bridge-users.txt"
    DetailPrint "Starting the printer service again"
    nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\print-bridge.ps1" -Action Start -AppDir "$INSTDIR" -StateFile "$PLUGINSDIR\print-bridge-users.txt"'
    Pop $0
  ${EndIf}
FunctionEnd

; Seramet.exe draws its window with Microsoft Edge WebView2. Windows 11 and updated Windows 10 have
; it; other PCs get it from Microsoft here. Without it Seramet still opens, in the browser.
Function InstallWebView
  SetRegView 32
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  SetRegView 64
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    DetailPrint "Installing Microsoft Edge WebView2"
    nsExec::ExecToLog '"$INSTDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install'
    Pop $0
  ${EndIf}
FunctionEnd

; Opens Seramet once it is installed. Explorer starts it, so it runs as the person at the PC and not
; as the administrator the installer runs as.
Function .onInstSuccess
  ${IfNot} ${Silent}
    Exec '"$WINDIR\explorer.exe" "$INSTDIR\Seramet.exe"'
  ${EndIf}
FunctionEnd

; An upgrade that stops half way must not leave the branch without printing or its hub.
Function .onInstFailed
  Call StartPrintBridge
  ${If} $StoppedRuntime == "1"
    nsExec::ExecToLog `"$PowerShell" -NoProfile -ExecutionPolicy Bypass -Command "Start-ScheduledTask -TaskName 'Seramet Local Runtime'"`
    Pop $0
  ${EndIf}
FunctionEnd

Function un.onInit
  SetRegView 64
  SetShellVarContext all
  StrCpy $RemoveData "0"
  StrCpy $ForceRemove "0"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/REMOVEDATA=" $1
  ${IfNot} ${Errors}
    StrCpy $RemoveData $1
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/FORCE=" $1
  ${IfNot} ${Errors}
    StrCpy $ForceRemove $1
  ${EndIf}
  ${DisableX64FSRedirection}
  StrCpy $PowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
FunctionEnd

Function un.KeepDataPage
  !insertmacro MUI_HEADER_TEXT "Branch data" "Choose what happens to this PC's Seramet data."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateCheckBox} 0 0 100% 12u "Keep the branch data, backups and logs on this PC (recommended)"
  Pop $KeepBox
  ${NSD_Check} $KeepBox
  ${NSD_CreateLabel} 0 20u 100% 36u "Removing the data also removes any sale that has not reached the cloud yet. Seramet refuses to remove it while such sales exist."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function un.KeepDataPageLeave
  ${NSD_GetState} $KeepBox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $RemoveData "0"
  ${Else}
    StrCpy $RemoveData "1"
  ${EndIf}
FunctionEnd

Section "Uninstall"
  SetRegView 64
  StrCpy $1 ""
  ${If} $RemoveData == "1"
    StrCpy $1 "-RemoveData"
    ${If} $ForceRemove == "1"
      StrCpy $1 "-RemoveData -Force"
    ${EndIf}
  ${EndIf}
  nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\print-bridge.ps1" -Action Stop -AppDir "$INSTDIR"'
  Pop $0
  nsExec::ExecToLog '"$PowerShell" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\remove-runtime.ps1" -AppDir "$INSTDIR" $1'
  Pop $0
  ${If} $0 == "3"
    MessageBox MB_ICONEXCLAMATION "This PC holds sales that have not reached the cloud yet, so its data was kept in $APPDATA\Seramet\Runtime." /SD IDOK
  ${ElseIf} $0 == "4"
    MessageBox MB_ICONEXCLAMATION "Seramet could not confirm that every sale reached the cloud, so the data was kept in $APPDATA\Seramet\Runtime." /SD IDOK
  ${EndIf}
  DeleteRegValue HKLM "${RUN_KEY}" "SerametPrintBridge"
  ; Only what the install section put here (the staged files of scripts/build-windows-installer.mjs
  ; and the uninstaller), never the whole folder: anything else in it is not ours to delete.
  Delete "$INSTDIR\SerametRuntime.exe"
  Delete "$INSTDIR\SerametPrintBridge.exe"
  Delete "$INSTDIR\Seramet.exe"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Core.dll"
  Delete "$INSTDIR\Microsoft.Web.WebView2.WinForms.dll"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\WebView2-LICENSE.txt"
  Delete "$INSTDIR\MicrosoftEdgeWebview2Setup.exe"
  Delete "$INSTDIR\configure-runtime.ps1"
  Delete "$INSTDIR\remove-runtime.ps1"
  Delete "$INSTDIR\print-bridge.ps1"
  Delete "$INSTDIR\runtime.config.example.json"
  Delete "$INSTDIR\seramet.ico"
  Delete "$INSTDIR\BUILD.json"
  Delete "$INSTDIR\migrations\*.sql"
  RMDir "$INSTDIR\migrations"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  RMDir "$PROGRAMFILES64\Seramet"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
SectionEnd
