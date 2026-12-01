@echo off
setlocal
rem AnyAudio MCP launcher: never hardcode a node path.
rem   1) ANYAUDIO_NODE environment variable
rem   2) node.exe on PATH
rem   3) the node bundled with WorkBuddy (~/.workbuddy/binaries/node/versions/*)
set "NODE_EXE=%ANYAUDIO_NODE%"
if not "%NODE_EXE%"=="" if exist "%NODE_EXE%" goto run

where node >nul 2>nul
if not errorlevel 1 (
  set "NODE_EXE=node"
  goto run
)

for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do (
  if exist "%%D\node.exe" set "NODE_EXE=%%D\node.exe"
)
if not "%NODE_EXE%"=="" if exist "%NODE_EXE%" goto run

echo [anyaudio] Node.js runtime not found. Set ANYAUDIO_NODE to a node.exe path. 1>&2
exit /b 1

:run
"%NODE_EXE%" "%~dp0runtime\workbuddy\mcp\server-bundle.mjs"
