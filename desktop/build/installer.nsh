; Custom "is the app still running?" step for the NSIS installer.
;
; WHY THIS EXISTS
; ---------------
; GitConnector lives in the tray: closing its window HIDES it, it does not quit. The
; stock electron-builder check first asks the app to close politely (taskkill without
; /f, which is just WM_CLOSE) - and our app answers that by hiding, staying alive. The
; stock code then force-kills and re-checks IMMEDIATELY, with no settle time; four
; Electron processes (main, gpu, renderer, utility) do not all disappear within that
; window, so the check still finds the image name and, after one more pass, gives up
; with "Please close GitConnector Desktop manually" - about an app whose tray icon
; Windows has usually tucked away under the "^" chevron, so there is nothing visible to
; close. The user is told to do something they cannot do.
;
; This replaces that step: force-kill, then WAIT and re-check with a real timeout,
; before ever bothering the person installing.

!include "getProcessInfo.nsh"
Var /GLOBAL myPid
Var /GLOBAL tries

; Use electron-builder's atomicRMDir/restoreFiles during updates. In particular, do
; not schedule deletion of old paths at reboot: new files will occupy those paths.
;
; These guards reject known broad roots, not every possible shared/custom folder.
; Normalization covers separators, dot segments, trailing separators and existing
; short (8.3) names. Ordinary custom application subdirectories remain supported.
!macro GC_CHECK_PROTECTED_ROOT PREFIX ROOT
  Push "${ROOT}"
  Call ${PREFIX}GC_NormalizeInstallPath
  Pop $1
  StrCmp $0 $1 gc_path_unsafe
!macroend

!macro GC_PATH_GUARD_FUNCTIONS PREFIX
Function ${PREFIX}GC_NormalizeInstallPath
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $1 ""
  StrCpy $2 0
  gc_normalize_slashes:
    StrCpy $3 $0 1 $2
    StrCmp $3 "" gc_normalize_absolute
    StrCmp $3 "*" gc_normalize_invalid
    StrCmp $3 "?" gc_normalize_invalid
    StrCmp $3 '$\"' gc_normalize_invalid
    StrCmp $3 "<" gc_normalize_invalid
    StrCmp $3 ">" gc_normalize_invalid
    StrCmp $3 "|" gc_normalize_invalid
    ${if} $3 == ":"
    ${andIf} $2 != 1
      Goto gc_normalize_invalid
    ${endif}
    System::Call 'kernel32::GetStringTypeW(i 1, w r3, i 1, *i .r4) i.r5'
    IntCmp $5 0 gc_normalize_invalid
    IntOp $4 $4 & 0x20
    IntCmp $4 0 0 gc_normalize_invalid gc_normalize_invalid
    StrCmp $3 "/" 0 +2
      StrCpy $3 "\"
    StrCpy $1 "$1$3"
    IntOp $2 $2 + 1
    Goto gc_normalize_slashes
  gc_normalize_absolute:
    StrCpy $0 $1
    ; Only ordinary absolute drive/UNC paths; never relative or device namespaces.
    StrCpy $1 $0 4
    StrCmp $1 "\\?\" gc_normalize_invalid
    StrCmp $1 "\\.\" gc_normalize_invalid
    StrCpy $1 $0 2
    StrCmp $1 "\\" gc_normalize_full
    System::Call 'shlwapi::PathGetDriveNumberW(w r0) i.r1'
    IntCmp $1 -1 gc_normalize_invalid gc_normalize_invalid
    StrCpy $1 $0 1 2
    StrCmp $1 "\" 0 gc_normalize_invalid
  gc_normalize_full:
    ; NSIS GetFullPathName can fail for not-yet-created subdirectories. Win32's
    ; lexical canonicalizer handles them without requiring files to exist.
    System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r1, p 0) i.r2'
    IntCmp $2 0 gc_normalize_invalid gc_normalize_invalid
    IntCmp $2 ${NSIS_MAX_STRLEN} gc_normalize_invalid 0 gc_normalize_invalid
    StrCpy $0 $1
    ; Avoid filesystem access for UNC share roots and bare server paths.
    System::Call 'shlwapi::PathIsRootW(w r0) i.r1'
    IntCmp $1 0 0 gc_normalize_done gc_normalize_done
    System::Call 'shlwapi::PathIsUNCServerW(w r0) i.r1'
    IntCmp $1 0 0 gc_normalize_done gc_normalize_done
    System::Call 'shlwapi::PathIsUNCServerShareW(w r0) i.r1'
    IntCmp $1 0 0 gc_normalize_done gc_normalize_done
    ; Resolve existing directories by handle, including junctions such as
    ; Users\All Users -> ProgramData. No write access and no inherited handle.
    System::Call 'kernel32::CreateFileW(w r0, i 0, i 7, p 0, i 3, i 0x02000000, p 0) p.r3'
    ${if} $3 != -1
      System::Call 'kernel32::GetFinalPathNameByHandleW(p r3, w .r1, i ${NSIS_MAX_STRLEN}, i 0) i.r2'
      System::Call 'kernel32::CloseHandle(p r3)'
      IntCmp $2 0 gc_normalize_invalid gc_normalize_invalid
      IntCmp $2 ${NSIS_MAX_STRLEN} gc_normalize_invalid 0 gc_normalize_invalid
      StrCpy $0 $1
      StrCpy $1 $0 8
      ${if} $1 == "\\?\UNC\"
        StrCpy $0 $0 "" 8
        StrCpy $0 "\\$0"
      ${else}
        StrCpy $1 $0 4
        StrCmp $1 "\\?\" 0 gc_normalize_invalid
        StrCpy $0 $0 "" 4
      ${endif}
    ${endif}
    System::Call 'kernel32::GetLongPathNameW(w r0, w .r1, i ${NSIS_MAX_STRLEN}) i.r2'
    IntCmp $2 0 gc_normalize_trim gc_normalize_invalid
    IntCmp $2 ${NSIS_MAX_STRLEN} gc_normalize_invalid 0 gc_normalize_invalid
    StrCpy $0 $1
  gc_normalize_trim:
    System::Call 'shlwapi::PathIsRootW(w r0) i.r1'
    IntCmp $1 0 0 gc_normalize_done gc_normalize_done
    StrCpy $1 $0 1 -1
    StrCmp $1 "\" 0 gc_normalize_done
    StrCpy $0 $0 -1
    Goto gc_normalize_trim
  gc_normalize_invalid:
    StrCpy $0 ""
  gc_normalize_done:
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Exch $0
FunctionEnd

Function ${PREFIX}GC_IsSafeInstallPath
  Exch $0
  Push $1
  Push $2
  Push $3
  ; Builder sets the context from installMode; before un.onInit it is current.
  ; Do not use IfShellVarContextAll: builder's supported NSIS fork predates it.
  StrCpy $3 $installMode
  Push $0
  Call ${PREFIX}GC_NormalizeInstallPath
  Pop $0
  StrCmp $0 "" gc_path_unsafe
  System::Call 'shlwapi::PathIsRootW(w r0) i.r1'
  IntCmp $1 0 0 gc_path_unsafe gc_path_unsafe
  System::Call 'shlwapi::PathIsUNCServerW(w r0) i.r1'
  IntCmp $1 0 0 gc_path_unsafe gc_path_unsafe
  System::Call 'shlwapi::PathIsUNCServerShareW(w r0) i.r1'
  IntCmp $1 0 0 gc_path_unsafe gc_path_unsafe
  SetShellVarContext current
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROFILE"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROFILE\.."
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROFILE\AppData"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$DESKTOP"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$DOCUMENTS"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$APPDATA"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$LOCALAPPDATA"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$LOCALAPPDATA\Programs"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$TEMP"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$WINDIR"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$SYSDIR"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$WINDIR\System32"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$WINDIR\SysWOW64"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$WINDIR\Sysnative"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROGRAMFILES"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROGRAMFILES32"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$PROGRAMFILES64"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$COMMONFILES"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$COMMONFILES32"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$COMMONFILES64"
  SetShellVarContext all
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$DESKTOP"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$DOCUMENTS"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$APPDATA"
  !insertmacro GC_CHECK_PROTECTED_ROOT "${PREFIX}" "$LOCALAPPDATA"
  StrCpy $0 1
  Goto gc_path_done
  gc_path_unsafe:
    StrCpy $0 0
  gc_path_done:
    StrCmp $3 all 0 +3
      SetShellVarContext all
      Goto +2
    SetShellVarContext current
    Pop $3
    Pop $2
    Pop $1
    Exch $0
FunctionEnd

Function ${PREFIX}GC_GuardInstallPath
  Exch $0
  Push $1
  Push $0
  Call ${PREFIX}GC_IsSafeInstallPath
  Pop $1
  ${if} $1 != 1
    ; 1049 is LANG_RUSSIAN. A default English message covers other installer locales.
    ${if} $LANGUAGE == 1049
      MessageBox MB_OK|MB_ICONSTOP 'Небезопасная папка установки: $0$\r$\nВыберите отдельную подпапку для GitConnector, а не корень диска, системную или общую пользовательскую папку. Установка/удаление остановлены, файлы не удалялись.' /SD IDOK
    ${else}
      MessageBox MB_OK|MB_ICONSTOP 'Unsafe installation folder: $0$\r$\nChoose a dedicated GitConnector subfolder, not a drive root, system folder or main user folder. Installation/uninstallation stopped before removing files.' /SD IDOK
    ${endif}
    SetErrorLevel 2
    Quit
  ${endif}
  Pop $1
  Pop $0
FunctionEnd
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    !insertmacro GC_PATH_GUARD_FUNCTIONS "un."
  !else
    !insertmacro GC_PATH_GUARD_FUNCTIONS ""
  !endif
!macroend

!macro GC_GUARD_OLD_INSTALL ROOT_KEY
  ; A safe /D target must not mask an unsafe previous version's uninstall target.
  Push $0
  ReadRegStr $0 ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${if} $0 == ""
      ReadRegStr $0 ${ROOT_KEY} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${endif}
  !endif
  ${if} $0 != ""
    Push $1
    ReadRegStr $1 ${ROOT_KEY} "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${if} $1 == ""
      ; Same fallback as builder's uninstallOldVersion, using its own parser.
      Push $0
      Call GetInQuotes
      Call GetFileParent
      Pop $1
    ${endif}
    Push $1
    Call GC_GuardInstallPath
    Pop $1
  ${endif}
  Pop $0
!macroend

!macro GC_GUARD_INSTALL_TARGETS
  Push $INSTDIR
  Call GC_GuardInstallPath
  !insertmacro GC_GUARD_OLD_INSTALL SHELL_CONTEXT
  ${if} $installMode == "all"
    !insertmacro GC_GUARD_OLD_INSTALL HKEY_CURRENT_USER
  ${endif}
!macroend

!macro customInit
  ; oneClick initMultiUser has already applied the registry and /D overrides.
  !insertmacro GC_GUARD_INSTALL_TARGETS
!macroend

!macro customUnInit
  Push $INSTDIR
  Call un.GC_GuardInstallPath
!macroend

!macro customUnInstall
  ; Recheck immediately before the stock atomic move/delete, also in assisted mode.
  Push $INSTDIR
  Call un.GC_GuardInstallPath
!macroend

!macro GC_FIND_PROCESS RESULT LABEL
  ; The upstream PowerShell query puts INSTDIR inside a single-quoted literal.
  ; Escape it without rejecting valid names such as O'Connor, then restore it.
  Push $0
  Push $1
  Push $2
  Push $3
  Push $INSTDIR
  StrCpy $0 $INSTDIR
  ; Build in an ordinary register: INSTDIR normalizes intermediate path strings.
  StrCpy $3 ""
  StrCpy $1 0
  gc_find_escape_${LABEL}:
    StrCpy $2 $0 1 $1
    StrCmp $2 "" gc_find_query_${LABEL}
    StrCmp $2 "'" 0 +2
      StrCpy $3 "$3'"
    StrCpy $3 "$3$2"
    IntOp $1 $1 + 1
    Goto gc_find_escape_${LABEL}
  gc_find_query_${LABEL}:
    StrCpy $INSTDIR $3
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" ${RESULT}
    Pop $INSTDIR
    Pop $3
    Pop $2
    Pop $1
    Pop $0
!macroend

!macro customCheckAppRunning
  ; This hook runs before installSection invokes the old version's uninstaller.
  ; On uninstall it also runs before any process termination or append-open probe.
  !ifdef BUILD_UNINSTALLER
    Push $INSTDIR
    Call un.GC_GuardInstallPath
  !else
    !insertmacro GC_GUARD_INSTALL_TARGETS
  !endif
  ; electron-builder 26's FIND_PROCESS needs this state. CHECK_APP_RUNNING only
  ; initializes it for its default handler, so a custom handler must do so itself.
  !insertmacro IS_POWERSHELL_AVAILABLE
  ${GetProcessInfo} 0 $myPid $1 $2 $3 $4
  ; $3 is our own image name when the installer IS the app (the updater relaunch path).
  ${if} $3 != "${APP_EXECUTABLE_FILENAME}"

    !insertmacro GC_FIND_PROCESS $R0 initial
    ${if} $R0 == 0
      ; A tray app has no window worth asking about, so do not pretend to ask: an
      ; in-app update already agreed to this, and a manual install implies it too.
      DetailPrint `Closing "${PRODUCT_NAME}"...`

      ; Polite first - it lets the app run its own shutdown (workers, tray, git).
      !ifdef INSTALL_MODE_PER_ALL_USERS
        nsExec::Exec `"$SYSDIR\taskkill.exe" /im "${APP_EXECUTABLE_FILENAME}"`
      !else
        nsExec::Exec `"$CmdPath" /c ""$SYSDIR\taskkill.exe" /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%""`
      !endif
      Sleep 500

      StrCpy $tries 0
      gc_wait:
        !insertmacro GC_FIND_PROCESS $R0 wait
        ${if} $R0 != 0
          Goto gc_gone
        ${endif}

        ; Still there: take it down, then give Windows time to reap every helper
        ; process. Re-checking straight after the kill is what made the stock version
        ; declare failure on an app that was already on its way out.
        !ifdef INSTALL_MODE_PER_ALL_USERS
          nsExec::Exec `"$SYSDIR\taskkill.exe" /f /im "${APP_EXECUTABLE_FILENAME}"`
        !else
          nsExec::Exec `"$CmdPath" /c ""$SYSDIR\taskkill.exe" /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%""`
        !endif
        Sleep 800

        IntOp $tries $tries + 1
        ${if} $tries < 12          ; ~10 seconds of trying before involving the user
          Goto gc_wait
        ${endif}

        ; Genuinely stuck - usually the app is running elevated and this installer is
        ; not, which no amount of retrying will fix.
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY gc_retry
        Quit
        gc_retry:
          StrCpy $tries 0
          Goto gc_wait

      gc_gone:
      ; The process being gone is not the same as its files being free. Windows keeps the
      ; image mapped for a moment after exit, and an antivirus scanning a freshly closed
      ; 75 MB binary holds it longer still - which is what produced "could not delete the
      ; old application files ... : 2" on one install and not the next.
      ;
      ; A fixed sleep is a guess about someone else's timing. This asks the actual
      ; question instead: can the file we are about to replace be opened for writing? A
      ; locked one cannot, so we wait until it can, or until it is clearly not going to be.
      StrCpy $tries 0
      gc_unlock:
        ClearErrors
        FileOpen $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" a
        ${ifNot} ${Errors}
          FileClose $R1
          Goto gc_free
        ${endif}
        ; Not there at all is also free - a first install, or a cleaned directory.
        ${ifNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          Goto gc_free
        ${endif}
        Sleep 400
        IntOp $tries $tries + 1
        ${if} $tries < 25          ; ~10 seconds; past that, retrying is not the answer
          Goto gc_unlock
        ${endif}
      gc_free:
    ${endif}
  ${endif}
!macroend
