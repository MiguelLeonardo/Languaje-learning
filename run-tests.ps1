# Ejecutar pruebas y validaciones en Windows
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location (Join-Path $ScriptDir "backend")

Write-Host "Ejecutando validacion de contenido..." -ForegroundColor Cyan
& ".\.venv\Scripts\python.exe" -m app.content.validate

Write-Host "`nEjecutando tests de backend..." -ForegroundColor Cyan
& ".\.venv\Scripts\python.exe" -m pytest
