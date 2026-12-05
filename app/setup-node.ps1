$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$base = 'https://nodejs.org/dist/latest-v22.x/'
Write-Host 'Looking for the latest Node.js 22 ...'
$sums = (Invoke-WebRequest ($base + 'SHASUMS256.txt') -UseBasicParsing).Content
$file = [regex]::Match($sums, 'node-v[\d.]+-win-x64\.zip').Value
if (-not $file) { throw 'Node.js archive not found on nodejs.org' }
$zip = Join-Path $env:TEMP $file
Write-Host "Downloading $file (about 30 MB) ..."
Invoke-WebRequest ($base + $file) -OutFile $zip -UseBasicParsing
Write-Host 'Unpacking ...'
$tmp = Join-Path $PSScriptRoot 'node_tmp'
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip -DestinationPath $tmp -Force
$dir = Get-ChildItem $tmp -Directory | Select-Object -First 1
$dest = Join-Path $PSScriptRoot 'node'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
Move-Item $dir.FullName $dest
Remove-Item $tmp -Recurse -Force
Remove-Item $zip -Force
Write-Host 'Node.js is ready.'
