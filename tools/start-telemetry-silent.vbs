Option Explicit
Dim fso, shell, scriptDir, recorderPath, logDir, file, node, command, rc, reason
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
recorderPath = fso.BuildPath(scriptDir, "telemetry-recorder.mjs")
logDir = shell.Environment("PROCESS")("GEMINI_OVO_TELEMETRY_DIR")
If Len(logDir) = 0 Then logDir = fso.BuildPath(fso.GetParentFolderName(scriptDir), "logs\telemetry")
node = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(node) Then node = "node.exe"

' PCL starts this launcher without waiting. A second start is handled by the recorder lock.
On Error Resume Next
If Not fso.FolderExists(fso.GetParentFolderName(logDir)) Then fso.CreateFolder fso.GetParentFolderName(logDir)
If Not fso.FolderExists(logDir) Then fso.CreateFolder logDir
Err.Clear
command = """" & node & """ """ & recorderPath & """ --quiet --watch"
rc = shell.Run(command, 0, True)
If Err.Number <> 0 Then
    reason = "launcher_error " & Err.Number
ElseIf rc <> 0 Then
    reason = "node_exit " & rc
Else
    WScript.Quit 0
End If
Set file = fso.OpenTextFile(fso.BuildPath(logDir, "recorder-error.log"), 8, True)
file.WriteLine Year(Now) & "-" & Month(Now) & "-" & Day(Now) & " " & Time & " " & reason
file.Close
WScript.Quit 1
