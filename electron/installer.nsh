; Custom NSIS hooks for Yishitang desktop installer & uninstaller.
;
; Releases v0.2.0-v0.2.2 (and Next.js 16 cacheComponents at runtime) write
; .next\server\route-cache\APP_PAGE\<64-char-hash>\... files whose paths reach
; ~275-285 characters under $INSTDIR and $PLUGINSDIR\old-install, exceeding
; Windows MAX_PATH (260). That causes old-uninstaller.exe's un.atomicRMDir
; Rename step to fail and display the misleading "appCannotBeClosed" prompt.
;
; Calling `cmd.exe /C rmdir /S /Q "\\?\..."` directly (without `if exist`,
; which does not recognize the \\?\ prefix in cmd.exe) removes any legacy or
; runtime-generated route-cache before uninstallOldVersion runs.

!macro CLEAN_LEGACY_ROUTE_CACHE TARGET_DIR
  StrCmp "${TARGET_DIR}" "" +5 0
    nsExec::Exec `"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\${TARGET_DIR}\resources\next-standalone\.next\server\route-cache"`
    Pop $0
    nsExec::Exec `"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\${TARGET_DIR}\resources\app\node_modules"`
    Pop $0
!macroend

!macro customInit
  !insertmacro CLEAN_LEGACY_ROUTE_CACHE "$INSTDIR"
  !insertmacro CLEAN_LEGACY_ROUTE_CACHE "$LOCALAPPDATA\Programs\Yishitang"
!macroend

!macro customUnInit
  !insertmacro CLEAN_LEGACY_ROUTE_CACHE "$INSTDIR"
!macroend
