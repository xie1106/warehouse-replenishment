$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskData = Join-Path $taskRoot 'data'
foreach ($taskPair in @(@('tunnel.pid','tunnel.cjs'),@('server.pid','server.cjs'))) {
    $taskPidPath = Join-Path $taskData $taskPair[0]
    if (Test-Path -LiteralPath $taskPidPath) {
        $taskProcessId = [int](Get-Content -LiteralPath $taskPidPath)
        $taskProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$taskProcessId" -ErrorAction SilentlyContinue
        if ($taskProcess -and $taskProcess.CommandLine -like ('*' + $taskPair[1] + '*') -and $taskProcess.CommandLine.IndexOf($taskRoot,[StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $taskChildren = Get-CimInstance Win32_Process -Filter "ParentProcessId=$taskProcessId" -ErrorAction SilentlyContinue
            foreach ($taskChild in $taskChildren) { if ($taskChild.Name -in @('cloudflared.exe','ssh.exe')) { Stop-Process -Id $taskChild.ProcessId -ErrorAction SilentlyContinue } }
            Stop-Process -Id $taskProcessId -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $taskPidPath -ErrorAction SilentlyContinue
    }
}
$taskUrlPath = Join-Path $taskData 'public-url.json'
if (Test-Path -LiteralPath $taskUrlPath) { Remove-Item -LiteralPath $taskUrlPath }
Write-Host 'Stopped the replenishment service started by these scripts.'
