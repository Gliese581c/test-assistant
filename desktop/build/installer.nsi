Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!define APP_NAME "用户操作模拟台"
!define APP_EXE "用户操作模拟台.exe"
; Release versions are injected by scripts/build-electron.ps1 (/DAPP_VERSION /DAPP_VERSION_4).
!ifndef APP_VERSION
  !error "APP_VERSION must be supplied by scripts/build-electron.ps1"
!endif
!ifndef APP_VERSION_4
  !error "APP_VERSION_4 must be supplied by scripts/build-electron.ps1"
!endif
!define APP_PUBLISHER "Test Assistant"
!define APP_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\UserOperationAssistant"
Name "${APP_NAME}"
OutFile "..\release\TestAssistant-Setup-${APP_VERSION}.exe"
InstallDir "$LOCALAPPDATA\Programs\UserOperationAssistant"
InstallDirRegKey HKCU "${APP_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
BrandingText "${APP_NAME}"
VIProductVersion "${APP_VERSION_4}"
VIAddVersionKey /LANG=2052 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "用户操作模拟台安装程序"
VIAddVersionKey /LANG=2052 "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION_4}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Test Assistant"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "启动 用户操作模拟台"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Section "安装"
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "..\release\win-unpacked\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\用户操作模拟台.lnk" "$INSTDIR\${APP_EXE}"
  CreateDirectory "$SMPROGRAMS\用户操作模拟台"
  CreateShortcut "$SMPROGRAMS\用户操作模拟台\用户操作模拟台.lnk" "$INSTDIR\${APP_EXE}"
  CreateShortcut "$SMPROGRAMS\用户操作模拟台\卸载用户操作模拟台.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${APP_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${APP_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${APP_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${APP_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${APP_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${APP_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${APP_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${APP_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${APP_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${APP_KEY}" "EstimatedSize" "$0"
SectionEnd
Section "Uninstall"
  Delete "$DESKTOP\用户操作模拟台.lnk"
  Delete "$SMPROGRAMS\用户操作模拟台\用户操作模拟台.lnk"
  Delete "$SMPROGRAMS\用户操作模拟台\卸载用户操作模拟台.lnk"
  RMDir "$SMPROGRAMS\用户操作模拟台"
  DeleteRegKey HKCU "${APP_KEY}"
  RMDir /r "$INSTDIR"
SectionEnd
