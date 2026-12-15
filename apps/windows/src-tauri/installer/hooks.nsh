; Tauri's currentUser default overlaps the directory containing pastracker.db.
!define MUI_CUSTOMFUNCTION_GUIINIT PastrackerInstallDir

; The first Tauri page is the welcome page. Keep its title and navigation.
!define MUI_PAGE_CUSTOMFUNCTION_SHOW PastrackerWelcome
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE PastrackerWelcomeLeave
Var StartupCheckbox
Var StartupEnabled
Var StartupWasEnabled
Var StartupErrorText
Var BrowserCheckbox
Var BrowserEnabled
Var BrowserWasEnabled
Var BrowserPreviousDir
Var InstallFinishText

; A development build may own the per-user manifest. Only inherit or
; remove an existing registration when its host belongs to this install.
!macro CheckHostOwner Directory Result
  StrCpy ${Result} 0
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}\BrowserIntegration" ""
  ${If} "${Directory}" != ""
  ${AndIf} $0 == "${Directory}\pastracker-nmhost.exe"
    StrCpy ${Result} 1
  ; Registrations made before the installer supported opt-in have no owner key.
  ${ElseIf} "${Directory}" != ""
  ${AndIf} $0 == ""
  ${AndIf} ${FileExists} "$LOCALAPPDATA\Pastracker\dev.pastracker.nmhost.json"
    System::Call 'kernel32::SetEnvironmentVariableW(w "PASTRACKER_INSTALL_DIR", w "${Directory}")'
    nsExec::ExecToLog `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "\
      $$ErrorActionPreference = 'Stop'; \
      $$file = Join-Path $$env:LOCALAPPDATA 'Pastracker\dev.pastracker.nmhost.json'; \
      $$manifest = Get-Content -LiteralPath $$file -Raw -Encoding UTF8 | ConvertFrom-Json; \
      if ($$manifest.path -isnot [string] -or $$manifest.path -ne (Join-Path $$env:PASTRACKER_INSTALL_DIR 'pastracker-nmhost.exe')) { exit 1 }"`
    Pop $0
    ${If} $0 == 0
      StrCpy ${Result} 1
    ${EndIf}
  ${EndIf}
!macroend

!macro CheckStartupOwner Directory Result
  StrCpy ${Result} 0
  ${If} "${Directory}" != ""
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Pastracker"
    ${If} $0 == '"${Directory}\${MAINBINARYNAME}.exe" --background'
    ${OrIf} $0 == '${Directory}\${MAINBINARYNAME}.exe --background'
      StrCpy ${Result} 1
    ${EndIf}
  ${EndIf}
!macroend

; Define callbacks after Tauri has declared its install directory variables.
!macro NSIS_HOOK_PREFINISHPAGE
  !define MUI_FINISHPAGE_TEXT "$InstallFinishText"
  Function PastrackerInstallDir
    ${If} $CmdLineInstallDir == ""
    ${AndIf} $PreviousInstallDir == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    ${EndIf}
    ; Capture before Tauri's reinstall page can run the old uninstaller.
    ReadRegStr $BrowserPreviousDir HKCU "${MANUPRODUCTKEY}" ""
    !insertmacro CheckHostOwner "$BrowserPreviousDir" $BrowserWasEnabled
    StrCpy $BrowserEnabled $BrowserWasEnabled

    ; Startup launch defaults to enabled on fresh installs; honor explicit opt-out on upgrades.
    StrCpy $StartupEnabled 1
    StrCpy $StartupWasEnabled 0
    ReadRegStr $0 HKCU "${MANUPRODUCTKEY}\Startup" "Enabled"
    ${If} $0 == "0"
      StrCpy $StartupEnabled 0
    ${ElseIf} $0 == "1"
      StrCpy $StartupEnabled 1
      StrCpy $StartupWasEnabled 1
    ${Else}
      !insertmacro CheckStartupOwner "$BrowserPreviousDir" $StartupWasEnabled
    ${EndIf}
  FunctionEnd

  Function PastrackerWelcome
    ShowWindow $mui.WelcomePage.Text ${SW_HIDE}
    ${NSD_CreateLabel} 120u 40u 195u 18u "このユーザー用に Pastracker をインストールします。"
    Pop $0
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"

    ${NSD_CreateCheckbox} 120u 64u 195u 14u "Windows 起動時に自動で起動する"
    Pop $StartupCheckbox
    SetCtlColors $StartupCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${NSD_SetState} $StartupCheckbox $StartupEnabled
    ${NSD_CreateLabel} 132u 80u 183u 24u "PC へのサインイン時にバックグラウンドで常駐し、自動で記録を開始します。"
    Pop $0
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"

    ${NSD_CreateCheckbox} 120u 110u 195u 14u "ブラウザ連携を有効にする"
    Pop $BrowserCheckbox
    SetCtlColors $BrowserCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${NSD_SetState} $BrowserCheckbox $BrowserEnabled
    ${NSD_CreateLabel} 132u 126u 183u 48u "Chrome や Edge の閲覧履歴をこの PC に記録します。初回は過去 24 時間分も取り込みます。$\r$\nインストール後、ブラウザに同梱の拡張機能を追加してください。"
    Pop $0
    SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
  FunctionEnd

  Function PastrackerWelcomeLeave
    ${NSD_GetState} $StartupCheckbox $StartupEnabled
    ${NSD_GetState} $BrowserCheckbox $BrowserEnabled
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

!macro RemoveBrowserIntegration Directory
  !insertmacro CheckHostOwner "${Directory}" $2
  ${If} $2 == 1
    !insertmacro RemoveHostRegistration "Google\Chrome"
    !insertmacro RemoveHostRegistration "Microsoft\Edge"
    !insertmacro RemoveHostRegistration "BraveSoftware\Brave-Browser"
    !insertmacro RemoveHostRegistration "Vivaldi"
    Delete "$LOCALAPPDATA\Pastracker\dev.pastracker.nmhost.json"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}\BrowserIntegration" ""
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}\BrowserIntegration"
  ${EndIf}
!macroend

!macro RemoveStartupRegistration Directory
  ${If} "${Directory}" != ""
    ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Pastracker"
    ${If} $1 == '"${Directory}\${MAINBINARYNAME}.exe" --background'
    ${OrIf} $1 == '${Directory}\${MAINBINARYNAME}.exe --background'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Pastracker"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "Pastracker"
    ${EndIf}
    ReadRegStr $2 HKCU "${MANUPRODUCTKEY}\Startup" ""
    ${If} $2 == "${Directory}\${MAINBINARYNAME}.exe"
      DeleteRegValue HKCU "${MANUPRODUCTKEY}\Startup" ""
      DeleteRegValue HKCU "${MANUPRODUCTKEY}\Startup" "Enabled"
      DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}\Startup"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  StrCpy $InstallFinishText "$(MUI_TEXT_FINISH_INFO_TEXT)"
  StrCpy $StartupErrorText ""

  ${If} $StartupEnabled == 1
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --set-startup=on' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      StrCpy $StartupErrorText "スタートアップ起動を登録できませんでした。Pastracker の設定から有効にしてください。"
      DetailPrint "$StartupErrorText"
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        SetErrorLevel 1
      ${EndIf}
    ${EndIf}
  ${Else}
    ${If} $BrowserPreviousDir != ""
    ${AndIf} $BrowserPreviousDir != $INSTDIR
      !insertmacro RemoveStartupRegistration "$BrowserPreviousDir"
    ${EndIf}
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --set-startup=off' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      DetailPrint "スタートアップ設定を保存できませんでした ($0)。"
    ${EndIf}
  ${EndIf}

  ${If} $BrowserEnabled == 1
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --register-browser' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      StrCpy $InstallFinishText "ブラウザ連携を登録できませんでした。Pastracker の設定からブラウザ連携を有効にしてください。"
      DetailPrint "$InstallFinishText"
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        SetErrorLevel 1
      ${EndIf}
    ${Else}
      StrCpy $InstallFinishText "ブラウザ連携を有効にしました。$\r$\n拡張機能のフォルダーの場所は、Pastracker の設定からコピーできます。"
    ${EndIf}
  ${ElseIf} $BrowserWasEnabled == 1
    !insertmacro RemoveBrowserIntegration "$BrowserPreviousDir"
  ${EndIf}

  ${If} $StartupErrorText != ""
    StrCpy $InstallFinishText "$StartupErrorText$\r$\n$\r$\n$InstallFinishText"
  ${EndIf}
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

    !insertmacro RemoveStartupRegistration "$INSTDIR"
    !insertmacro RemoveBrowserIntegration "$INSTDIR"
  ${EndIf}
!macroend
