Option Explicit
' Hidden launcher for the local Keel server. Task Scheduler runs this at user logon.
' It starts scripts\keel-service.mjs with no console window and waits for it.
Dim shell, fso, nodeExe, supervisor
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
nodeExe = "C:\Users\c\AppData\Roaming\fnm\node-versions\v26.13.1\installation\node.exe"
supervisor = "D:\keel\scripts\keel-service.mjs"
If Not fso.FileExists(nodeExe) Or Not fso.FileExists(supervisor) Then WScript.Quit 1
shell.CurrentDirectory = "D:\keel"
shell.Run """" & nodeExe & """ """ & supervisor & """", 0, True
