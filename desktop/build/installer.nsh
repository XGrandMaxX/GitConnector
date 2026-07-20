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

!macro customCheckAppRunning
  ${GetProcessInfo} 0 $myPid $1 $2 $3 $4
  ; $3 is our own image name when the installer IS the app (the updater relaunch path).
  ${if} $3 != "${APP_EXECUTABLE_FILENAME}"

    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 == 0
      ; A tray app has no window worth asking about, so do not pretend to ask: an
      ; in-app update already agreed to this, and a manual install implies it too.
      DetailPrint `Closing "${PRODUCT_NAME}"...`

      ; Polite first - it lets the app run its own shutdown (workers, tray, git).
      !ifdef INSTALL_MODE_PER_ALL_USERS
        nsExec::Exec `taskkill /im "${APP_EXECUTABLE_FILENAME}"`
      !else
        nsExec::Exec `%SYSTEMROOT%\System32\cmd.exe /c taskkill /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
      !endif
      Sleep 500

      StrCpy $tries 0
      gc_wait:
        !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
        ${if} $R0 != 0
          Goto gc_gone
        ${endif}

        ; Still there: take it down, then give Windows time to reap every helper
        ; process. Re-checking straight after the kill is what made the stock version
        ; declare failure on an app that was already on its way out.
        !ifdef INSTALL_MODE_PER_ALL_USERS
          nsExec::Exec `taskkill /f /im "${APP_EXECUTABLE_FILENAME}"`
        !else
          nsExec::Exec `%SYSTEMROOT%\System32\cmd.exe /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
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
