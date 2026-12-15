$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath "$PSScriptRoot\..\web"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js 24 (or 22.13+) before running this installer.' }
node -e "const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<13)){console.error('Node.js 22.13+ is required');process.exit(1)}"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd ci
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host 'Installed the fullstack Next.js application. Configure web/.env.local or the existing root .env, then run windows/run.bat.'
