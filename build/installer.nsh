; What Sindri adds to electron-builder's installer (it includes this file by name).
;
; Electron writes a Start menu shortcut of its own, for Windows' notices, into
; the folder of the user who runs Sindri (src/main/installed-copy.js). The
; uninstaller of an all-users install removes the all-users entry only, and left
; this one behind, opening nothing. Installed for one user, the two are the same
; file and the uninstaller removes it itself. An update keeps it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${if} $installMode == "all"
      SetShellVarContext current
      Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
      SetShellVarContext all
    ${endif}
  ${endif}
!macroend
