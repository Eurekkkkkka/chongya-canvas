; 安装包版本信息，由 build.rs 生成
!include "${__FILEDIR__}\version-info.nsh"
; 软件改过名。安装新名字时清掉旧名字的安装，快捷方式也换成新的。项目数据不在安装目录里，不受影响
!ifndef OLD_NAME
  !define OLD_NAME "课程画布"
!endif
!define OLD_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${OLD_NAME}"
Var OldDir
Var OldDesk
Var OldMenu

!macro NSIS_HOOK_PREINSTALL
  StrCpy $OldDir ""
  StrCpy $OldDesk 0
  StrCpy $OldMenu 0
  ReadRegStr $OldDir HKCU "${OLD_KEY}" "InstallLocation"
  ${If} $OldDir != ""
    ; 注册表里带引号
    StrCpy $0 $OldDir 1
    ${If} $0 == '"'
      StrCpy $OldDir $OldDir "" 1
      StrCpy $OldDir $OldDir -1
    ${EndIf}
    ${If} ${FileExists} "$DESKTOP\${OLD_NAME}.lnk"
      StrCpy $OldDesk 1
    ${EndIf}
    ${If} ${FileExists} "$SMPROGRAMS\${OLD_NAME}.lnk"
      StrCpy $OldMenu 1
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 新的已经装好才动旧的，而且必须真是我们的目录
  ${If} $OldDir != ""
  ${AndIf} $OldDir != $INSTDIR
  ${AndIf} ${FileExists} "$OldDir\course-canvas.exe"
  ${AndIf} ${FileExists} "$OldDir\uninstall.exe"
    ExecWait '"$OldDir\uninstall.exe" /S _?=$OldDir' $0
    Delete "$OldDir\uninstall.exe"
    RMDir "$OldDir"
    Delete "$DESKTOP\${OLD_NAME}.lnk"
    Delete "$SMPROGRAMS\${OLD_NAME}.lnk"
    ${If} $OldDesk = 1
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
    ${If} $OldMenu = 1
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
  ${EndIf}
!macroend
