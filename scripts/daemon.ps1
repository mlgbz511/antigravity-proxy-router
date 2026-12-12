param(
    [ValidateSet('start', 'stop', 'status', 'restart', 'enable-autostart', 'disable-autostart')]
    [string]$Action = 'status'
)
$ErrorActionPreference = 'Stop'

$srcDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'sidecars\proxy_router\src'
$mainJs = Join-Path $srcDir 'main.mjs'
$controlUrl = 'http://127.0.0.1:17891'

function Resolve-Node {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw 'Node.js executable not found.'
}

function Get-DaemonIdentity {
    try {
        $res = Invoke-RestMethod -Uri "$controlUrl/api/identity" -TimeoutSec 1
        if ($res.service -eq 'antigravity-proxy-router') { return $res }
    } catch {}
    return $null
}

function Get-AutostartState {
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $approvedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
    $runProp = Get-ItemProperty -Path $runKey -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
    if (-not $runProp -or -not $runProp.AntigravityProxyRouter) { return 'disabled' }
    $approvedProp = Get-ItemProperty -Path $approvedKey -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
    if ($approvedProp -and $approvedProp.AntigravityProxyRouter -is [byte[]] -and $approvedProp.AntigravityProxyRouter.Length -ge 1) {
        if (($approvedProp.AntigravityProxyRouter[0] -band 1) -eq 1) { return 'blocked-by-windows' }
    }
    return 'enabled'
}

switch ($Action) {
    'status' {
        $id = Get-DaemonIdentity
        $autoState = Get-AutostartState
        if ($id) {
            Write-Host "[RUNNING] pid=$($id.pid) mode=$($id.mode) autostart=$autoState url=$controlUrl"
        } else {
            Write-Host "[STOPPED] Daemon is not running on 127.0.0.1:17891 (autostart=$autoState)"
        }
    }
    'start' {
        $id = Get-DaemonIdentity
        if ($id) {
            Write-Host "[OK] Already running (pid=$($id.pid))"
            return
        }
        $node = Resolve-Node
        $si = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
        $si.ShowWindow = 0
        $cmdLine = "`"$node`" `"$mainJs`" --daemon"
        $res = ([wmiclass]'Win32_Process').Create($cmdLine, $srcDir, $si)
        if ($res.ReturnValue -ne 0) {
            throw "Win32_Process.Create failed with code $($res.ReturnValue)"
        }
        for ($i = 0; $i -lt 30; $i++) {
            Start-Sleep -Milliseconds 200
            $id = Get-DaemonIdentity
            if ($id -and $id.proxyListening) {
                Write-Host "[OK] Daemon started (pid=$($id.pid)) -> $controlUrl"
                return
            }
        }
        $id = Get-DaemonIdentity
        if ($id) {
            Write-Host "[OK] Daemon control ready (pid=$($id.pid), proxyListening=$($id.proxyListening)) -> $controlUrl"
            return
        }
        Write-Warning "Process created (pid=$($res.ProcessId)) but $controlUrl did not respond in time."
    }
    'stop' {
        $id = Get-DaemonIdentity
        if (-not $id) {
            Write-Host '[OK] Daemon already stopped'
            return
        }
        try {
            Invoke-RestMethod -Uri "$controlUrl/api/shutdown" -Method Post -TimeoutSec 2 | Out-Null
            for ($w = 0; $w -lt 15; $w++) {
                Start-Sleep -Milliseconds 100
                if (-not (Get-Process -Id $id.pid -ErrorAction SilentlyContinue)) { break }
            }
            if (Get-Process -Id $id.pid -ErrorAction SilentlyContinue) {
                Stop-Process -Id $id.pid -Force -ErrorAction SilentlyContinue
            }
            Write-Host "[OK] Daemon stopped (pid=$($id.pid))"
        } catch {
            Stop-Process -Id $id.pid -Force -ErrorAction SilentlyContinue
            Write-Host "[OK] Daemon killed (pid=$($id.pid))"
        }
    }
    'restart' {
        & $PSCommandPath -Action stop
        Start-Sleep -Milliseconds 300
        & $PSCommandPath -Action start
    }
    'enable-autostart' {
        $node = Resolve-Node
        $dataDir = Join-Path $env:USERPROFILE '.gemini\config\plugin-data\antigravity-proxy-router'
        if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
        $vbsPath = Join-Path $dataDir 'start-hidden.vbs'
        $vbsContent = "Set sh = CreateObject(`"Wscript.Shell`")`r`nsh.CurrentDirectory = `"$srcDir`"`r`nsh.Run `"`"`"$node`"`" `"`"$mainJs`"`" --daemon`", 0, False`r`n"
        Set-Content -Path $vbsPath -Value $vbsContent -Encoding Unicode
        $wscriptExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
        Set-ItemProperty -Path $runKey -Name 'AntigravityProxyRouter' -Value "`"$wscriptExe`" //B //Nologo `"$vbsPath`""
        $approvedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        if (-not (Test-Path $approvedKey)) { New-Item -ItemType Directory -Path $approvedKey -Force | Out-Null }
        Set-ItemProperty -Path $approvedKey -Name 'AntigravityProxyRouter' -Value ([byte[]](2,0,0,0,0,0,0,0,0,0,0,0)) -Type Binary
        Write-Host "[OK] Logon autostart enabled -> $vbsPath"
    }
    'disable-autostart' {
        $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
        Remove-ItemProperty -Path $runKey -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
        $approvedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        Remove-ItemProperty -Path $approvedKey -Name 'AntigravityProxyRouter' -ErrorAction SilentlyContinue
        Write-Host '[OK] Logon autostart disabled'
    }
}
