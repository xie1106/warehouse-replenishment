param([switch]$Public,[switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskData = Join-Path $taskRoot 'data'
New-Item -ItemType Directory -Force -Path $taskData | Out-Null
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCommand) { $nodeExe = $nodeCommand.Source }
else {
    $nodeExe = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    if (-not (Test-Path -LiteralPath $nodeExe)) { throw 'Node.js 24 or later is required. Install Node.js LTS and run this script again.' }
}
$nodeMajor = & $nodeExe -p "process.versions.node.split('.')[0]"
if ([int]$nodeMajor -lt 24) { throw 'Node.js 24 or later is required.' }
$taskListening = Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue
if (-not $taskListening) {
    $taskServerPath = Join-Path $taskRoot 'server.cjs'
    $taskServer = Start-Process -FilePath $nodeExe -ArgumentList @('"' + $taskServerPath + '"') -WorkingDirectory $taskRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $taskData 'server.log') -RedirectStandardError (Join-Path $taskData 'server-error.log')
    $taskServer.Id | Set-Content -LiteralPath (Join-Path $taskData 'server.pid')
}
Start-Sleep -Milliseconds 700
$taskBootstrap = Invoke-RestMethod -Uri 'http://127.0.0.1:4173/api/bootstrap' -TimeoutSec 10
if (-not $taskBootstrap.areas -or -not ($taskBootstrap.areas -contains 'A-20')) { throw 'Port 4173 is used by another application.' }
if ($Public) {
    $taskPublicRunning = $false
    $taskPidFile = Join-Path $taskData 'tunnel.pid'
    if (Test-Path -LiteralPath $taskPidFile) {
        $taskTunnelPid = [int](Get-Content -LiteralPath $taskPidFile)
        $taskExisting = Get-CimInstance Win32_Process -Filter "ProcessId=$taskTunnelPid" -ErrorAction SilentlyContinue
        if ($taskExisting -and $taskExisting.CommandLine -like '*tunnel.cjs*' -and $taskExisting.CommandLine.IndexOf($taskRoot,[StringComparison]::OrdinalIgnoreCase) -ge 0) { $taskPublicRunning = $true }
    }
    if (-not $taskPublicRunning) {
        $taskTunnelPath = Join-Path $taskRoot 'tools\tunnel.cjs'
        $taskTunnel = Start-Process -FilePath $nodeExe -ArgumentList @('"' + $taskTunnelPath + '"') -WorkingDirectory $taskRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $taskData 'tunnel.log') -RedirectStandardError (Join-Path $taskData 'tunnel-error.log')
        $taskTunnel.Id | Set-Content -LiteralPath $taskPidFile
    }
}
Write-Host 'Local system: http://127.0.0.1:4173/'
if ($Public) { Write-Host 'The temporary phone URL appears in System Settings after the tunnel connects.' }
if (-not $NoBrowser) { Start-Process 'http://127.0.0.1:4173/' }
