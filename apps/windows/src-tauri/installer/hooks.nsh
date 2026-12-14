; Tauri's currentUser default overlaps the directory containing pastracker.db.
!define MUI_CUSTOMFUNCTION_GUIINIT PastrackerInstallDir

; Define the callback after Tauri has declared its install directory variables.
!macro NSIS_HOOK_PREFINISHPAGE
  Function PastrackerInstallDir
    ${If} $CmdLineInstallDir == ""
    ${AndIf} $PreviousInstallDir == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    ${EndIf}
  FunctionEnd
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Silent installations skip GUI initialization.
  ${If} ${Silent}
    Call PastrackerInstallDir
    SetOutPath "$INSTDIR"
  ${EndIf}
  !insertmacro CheckIfAppIsRunning "$INSTDIR\pastracker-nmhost.exe" "${PRODUCTNAME}"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\pastracker-nmhost.exe" "${PRODUCTNAME}"
!macroend

!macro RemoveHostRegistration Browser
  !define HostKey "Software\${Browser}\NativeMessagingHosts\dev.pastracker.nmhost"
  ReadRegStr $1 HKCU "${HostKey}" ""
  ${If} $1 == "$LOCALAPPDATA\Pastracker\dev.pastracker.nmhost.json"
    DeleteRegValue HKCU "${HostKey}" ""
    DeleteRegKey /ifempty HKCU "${HostKey}"
  ${EndIf}
  !undef HostKey
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; A development build can own the same task or manifest. Only remove
  ; registrations pointing at this installation. Pass paths as data.
  ${If} $UpdateMode <> 1
    System::Call 'kernel32::SetEnvironmentVariableW(w "PASTRACKER_INSTALL_DIR", w "$INSTDIR")'
    nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "\
      $$task = Get-ScheduledTask -TaskPath '\Pastracker\' -TaskName 'WindowsAgent' -ErrorAction SilentlyContinue; \
      if ($$task -and $$task.Actions.Count -eq 1 -and $$task.Actions[0].Execute -eq (Join-Path $$env:PASTRACKER_INSTALL_DIR '${MAINBINARYNAME}.exe')) { \
        $$task | Unregister-ScheduledTask -Confirm:$$false -ErrorAction Stop \
      }"`
    Pop $0
    ${If} $0 != 0
      DetailPrint "Pastracker の自動起動を解除できませんでした ($0)。"
    ${EndIf}

    ${If} ${FileExists} "$LOCALAPPDATA\Pastracker\dev.pastracker.nmhost.json"
      nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "\
        $$ErrorActionPreference = 'Stop'; \
        $$file = Join-Path $$env:LOCALAPPDATA 'Pastracker\dev.pastracker.nmhost.json'; \
        $$manifest = Get-Content -LiteralPath $$file -Raw -Encoding UTF8 | ConvertFrom-Json; \
        if ($$manifest.path -isnot [string] -or $$manifest.path -ne (Join-Path $$env:PASTRACKER_INSTALL_DIR 'pastracker-nmhost.exe')) { exit 1 }"`
      Pop $0
      ${If} $0 == 0
        !insertmacro RemoveHostRegistration "Google\Chrome"
        !insertmacro RemoveHostRegistration "Microsoft\Edge"
        !insertmacro RemoveHostRegistration "BraveSoftware\Brave-Browser"
        !insertmacro RemoveHostRegistration "Vivaldi"
        Delete "$LOCALAPPDATA\Pastracker\dev.pastracker.nmhost.json"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
