@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
set "exe=%~dp0..\..\elabox.exe"
set "bin=%~dp0..\app.asar.unpacked\dist\bin.mjs"
if not exist "%bin%" (
  set "bin=%~dp0..\..\server\dist\bin.mjs"
  if defined ELABOX_ELECTRON (set "exe=%ELABOX_ELECTRON%") else set "exe=node"
)
"%exe%" "%bin%" %*
