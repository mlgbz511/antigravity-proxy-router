$ErrorActionPreference = 'Stop'

$scriptsDir = $PSScriptRoot
$daemonScript = Join-Path $scriptsDir 'daemon.ps1'

Write-Host "[1/2] Checking Proxy Router daemon..."
if (Test-Path $daemonScript) {
    & $daemonScript -Action start
} else {
    throw "daemon.ps1 not found at $daemonScript"
}

Write-Host "[2/2] Verifying gateway (:17890 / :17891)..."
try {
    $st = (Invoke-WebRequest -Uri 'http://127.0.0.1:17891/api/status' -UseBasicParsing -TimeoutSec 5).Content | ConvertFrom-Json
    Write-Host "[OK] Daemon PID=$($st.daemon.daemonPid) | ProxyListening=$($st.gateway.listening) | Mode=$($st.config.connectionMode)"
} catch {
    Write-Host "[WARN] Control endpoint not responding yet: $_"
}

Start-Process 'http://127.0.0.1:17891/' | Out-Null
