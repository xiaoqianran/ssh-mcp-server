$ErrorActionPreference='Stop'
Set-Location $PSScriptRoot
if (-not (Test-Path 'cnb.local.json')) { throw 'Copy cnb.example.json to cnb.local.json and edit it first.' }
if (-not (Test-Path 'build/index.js')) { throw 'Run npm ci and npm run build first.' }
if (-not $env:CNB_TOKEN -and -not $env:CNB_ACCESS_TOKEN -and -not $env:CNB_MANAGER_DIR) {
    $sibling = Join-Path (Split-Path $PSScriptRoot -Parent) 'cnb-manager'
    if (Test-Path (Join-Path $sibling '.venv\Scripts\python.exe')) { $env:CNB_MANAGER_DIR = $sibling }
}
node build/index.js --config-file cnb.local.json @args
exit $LASTEXITCODE
