# Iniciar el backend FastAPI en Windows
param(
    [int]$Port = 8000
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location (Join-Path $ScriptDir "backend")

Write-Host "Iniciando Languaje-learning API en http://localhost:$Port ..." -ForegroundColor Cyan
& ".\.venv\Scripts\uvicorn.exe" app.main:app --reload --port $Port
