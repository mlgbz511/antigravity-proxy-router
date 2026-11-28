$ErrorActionPreference = 'Stop'

$scriptsDir = $PSScriptRoot
$daemonScript = Join-Path $scriptsDir 'daemon.ps1'

Write-Host "[1/3] Cleaning up any hung Proxy Router daemon processes..."
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -match 'antigravity-proxy-router.*main\.mjs') {
        Write-Host "Stopping node.exe PID=$($_.ProcessId)"
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
Start-Sleep -Milliseconds 400

Write-Host "[2/3] Starting fresh Proxy Router daemon..."
if (Test-Path $daemonScript) {
    & $daemonScript -Action start
} else {
    throw "daemon.ps1 not found at $daemonScript"
}

Write-Host "[3/3] Verifying gateway (:17890 / :17891)..."
try {
    $st = (Invoke-WebRequest -Uri 'http://127.0.0.1:17891/api/status' -UseBasicParsing -TimeoutSec 5).Content | ConvertFrom-Json
    Write-Host "[OK] Daemon PID=$($st.daemon.daemonPid) | ProxyListening=$($st.gateway.listening) | Mode=$($st.config.connectionMode)"
} catch {
    Write-Host "[WARN] Control endpoint not responding yet: $_"
}

Start-Process 'http://127.0.0.1:17891/' | Out-Null
