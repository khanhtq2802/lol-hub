; Closes and removes the apps of the hub and its "Start with Windows" entry, except when an update
; reinstalls the hub. The hub itself is already closed at this point.
!macro customUnInit
	${ifNot} ${isUpdated}
		ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --uninstall-apps'
	${endIf}
!macroend

!macro customUnInstall
	${ifNot} ${isUpdated}
		DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "LOL Hub"
		RMDir /r "$LOCALAPPDATA\lol-hub"
		; the copy of the setup that electron-builder keeps
		RMDir /r "$LOCALAPPDATA\lol-hub-updater"
	${endIf}
!macroend
