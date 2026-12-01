@echo off
setlocal
rem AnyAudio MCP launcher: never hardcode a node path.
rem   1) ANYAUDIO_NODE environment variable
rem   2) node.exe on PATH
rem   3) the node bundled with the Codex app (app\resources\cua_node\bin\node.exe)
set "NODE_EXE=%ANYAUDIO_NODE%"
if defined NODE_EXE if exist "%NODE_EXE%" goto run
set "NODE_EXE="

where node >nul 2>nul
if not errorlevel 1 goto use_path

rem The app directory carries the version number, so work it out at start-up
rem instead of remembering one. cua_node sits next to codex.exe.
if not defined CODEX_CLI_PATH goto try_package
for %%P in ("%CODEX_CLI_PATH%") do if exist "%%~dpPcua_node\bin\node.exe" set "NODE_EXE=%%~dpPcua_node\bin\node.exe"
if defined NODE_EXE goto run

:try_package
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" goto not_found
for /f "delims=" %%I in ('%PS% -NoProfile -NonInteractive -Command "(Get-AppxPackage -Name OpenAI.Codex).InstallLocation"') do if exist "%%~I\app\resources\cua_node\bin\node.exe" set "NODE_EXE=%%~I\app\resources\cua_node\bin\node.exe"
if defined NODE_EXE goto run
goto not_found

:use_path
set "NODE_EXE=node"
goto run

:not_found
echo [anyaudio] Node.js runtime not found. Set ANYAUDIO_NODE to a node.exe path. 1>&2
exit /b 1

:run
"%NODE_EXE%" "%~dp0runtime\codex\mcp\server.mjs"
