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

Write-Host "[3/3] Verifying gateway (:17890 / :17891) & ensuring DLL injection..."
try {
    $st = (Invoke-WebRequest -Uri 'http://127.0.0.1:17891/api/status' -UseBasicParsing -TimeoutSec 5).Content | ConvertFrom-Json
    if ($st.config.connectionMode -eq 'custom') {
        if (-not $st.takeover.settingsTakenOver) {
            try { Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"settings","action":"enable"}' -TimeoutSec 5 | Out-Null } catch {}
        }
        if ($st.dllPatch -and $st.dllPatch.bundledExists -and (-not $st.dllPatch.enabled -or -not $st.dllPatch.dllInSync)) {
            try {
                $dllRes = Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/dll-patch' -Method Post -ContentType 'application/json' -Body '{"action":"enable"}' -TimeoutSec 5
                Write-Host "[OK] DLL injection repaired (enabled=$($dllRes.dllPatch.enabled), inSync=$($dllRes.dllPatch.dllInSync))"
            } catch {
                Write-Host "[WARN] DLL injection repair skipped: $_"
            }
        }
        if ($st.config.shortcutBackup -and $st.config.shortcutBackup.enabled -and $st.shortcut -and (-not $st.shortcut.takenOver)) {
            try {
                Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"shortcut","action":"enable"}' -TimeoutSec 10 | Out-Null
                Write-Host "[OK] Shortcut launcher repaired"
            } catch {
                Write-Host "[WARN] Shortcut launcher repair skipped: $_"
            }
        }
    }
    Write-Host "[OK] Daemon PID=$($st.daemon.daemonPid) | ProxyListening=$($st.gateway.listening) | Mode=$($st.config.connectionMode)"
} catch {
    Write-Host "[WARN] Control endpoint not responding yet: $_"
}

try {
    $runProp = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
    $approvedProp = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
    if ($runProp -and $runProp.AntigravityProxyRouter -and $approvedProp -and $approvedProp.AntigravityProxyRouter -is [byte[]] -and $approvedProp.AntigravityProxyRouter.Length -ge 1) {
        if (($approvedProp.AntigravityProxyRouter[0] -band 1) -eq 1) {
            & $daemonScript -Action enable-autostart | Out-Null
            Write-Host "[OK] Migrated/repaired Windows logon autostart (Task Scheduler)"
        }
    }
} catch {
    Write-Host "[WARN] StartupApproved check skipped: $_"
}

Start-Process 'http://127.0.0.1:17891/' | Out-Null
