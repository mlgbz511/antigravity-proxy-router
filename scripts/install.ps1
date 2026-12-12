param(
    [switch]$Uninstall,
    [switch]$LogonAutostart,  # kept for compatibility (now the default)
    [switch]$OnDemand         # legacy: no logon autostart, daemon exits 45s after client closes
)
$ErrorActionPreference = 'Stop'
$pluginName = 'antigravity-proxy-router'
$src = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dst = Join-Path $env:USERPROFILE (".gemini\config\plugins\" + $pluginName)
$dataDir = Join-Path $env:USERPROFILE (".gemini\config\plugin-data\" + $pluginName)

function Remove-TargetIfExists($path) {
    if (-not (Test-Path $path)) { return }
    $item = Get-Item $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        [IO.Directory]::Delete($path)
    } else {
        Remove-Item -Path $path -Recurse -Force
    }
}

if ($Uninstall) {
    $shortcutRestored = $false
    try {
        Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"shortcut","action":"restore"}' -TimeoutSec 3 | Out-Null
        $shortcutRestored = $true
    } catch {}

    if (-not $shortcutRestored) {
        $scMgr = Join-Path $dst 'sidecars\proxy_router\src\shortcut-manager.mjs'
        $cfgStore = Join-Path $dst 'sidecars\proxy_router\src\config-store.mjs'
        if ((Test-Path $scMgr) -and (Test-Path $cfgStore)) {
            try {
                $scUrl = ([Uri]$scMgr).AbsoluteUri
                $cfgUrl = ([Uri]$cfgStore).AbsoluteUri
                $js = "import { ConfigStore } from '$cfgUrl'; import { restoreShortcutTakeover } from '$scUrl'; restoreShortcutTakeover(new ConfigStore());"
                & node --input-type=module -e $js 2>$null
            } catch {}
        }
    }

    $daemonScript = Join-Path $dst 'scripts\daemon.ps1'
    if (Test-Path $daemonScript) {
        try { & $daemonScript -Action disable-autostart | Out-Null } catch {}
        try { & $daemonScript -Action stop | Out-Null } catch {}
    }

    foreach ($vbsName in @('launch-antigravity.vbs', 'start-hidden.vbs')) {
        $vbsPath = Join-Path $dataDir $vbsName
        if (Test-Path $vbsPath) { Remove-Item -Path $vbsPath -Force -ErrorAction SilentlyContinue }
    }

    if (Test-Path $dst) {
        Remove-TargetIfExists $dst
        Write-Host "[OK] Uninstalled: $dst"
    } else {
        Write-Host "[OK] Nothing to uninstall"
    }
    $desktop = [Environment]::GetFolderPath('Desktop')
    $repairLnk = Join-Path $desktop 'Proxy Router 修复.lnk'
    if (Test-Path $repairLnk) { Remove-Item -Path $repairLnk -Force -ErrorAction SilentlyContinue }
    return
}

$parent = Split-Path $dst -Parent
if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }

# Go os.ReadDir skips Windows Junctions/ReparsePoints (DirEntry.IsDir() == false),
# so deploy as a real directory copy rather than a symlink/junction.
if (Test-Path $dst) {
    $item = Get-Item $dst -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        [IO.Directory]::Delete($dst)
    }
}
if (-not (Test-Path $dst)) {
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
}

foreach ($rel in @('plugin.json', 'README.md', 'README.zh-CN.md', 'skills', 'sidecars', 'scripts')) {
    $from = Join-Path $src $rel
    if (Test-Path $from) {
        if ((Get-Item $from) -is [IO.DirectoryInfo]) {
            Copy-Item -Path $from -Destination $dst -Recurse -Force
        } else {
            Copy-Item -Path $from -Destination (Join-Path $dst $rel) -Force
        }
    }
}

# Deploy assets cleanly (skip assets/bin/archive so old archived DLLs are not copied)
$assetsSrc = Join-Path $src 'assets'
if (Test-Path $assetsSrc) {
    $assetsDst = Join-Path $dst 'assets'
    New-Item -ItemType Directory -Path $assetsDst -Force | Out-Null
    $logoSrc = Join-Path $assetsSrc 'logo.svg'
    if (Test-Path $logoSrc) { Copy-Item -Path $logoSrc -Destination (Join-Path $assetsDst 'logo.svg') -Force }
    $dllSrc = Join-Path $assetsSrc 'bin\version.dll'
    if (Test-Path $dllSrc) {
        $binDst = Join-Path $assetsDst 'bin'
        New-Item -ItemType Directory -Path $binDst -Force | Out-Null
        Copy-Item -Path $dllSrc -Destination (Join-Path $binDst 'version.dll') -Force
    }
}

Write-Host "[OK] Installed plugin to: $dst"

# Create desktop repair shortcut (checks/starts daemon and opens console)
try {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $repairScript = Join-Path $dst 'scripts\repair.ps1'
    if ($desktop -and (Test-Path $repairScript)) {
        $sh = New-Object -ComObject WScript.Shell
        $sc = $sh.CreateShortcut((Join-Path $desktop 'Proxy Router 修复.lnk'))
        $sc.TargetPath = 'powershell.exe'
        $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$repairScript`""
        $sc.WorkingDirectory = Split-Path $repairScript -Parent
        $sc.Save()
        Write-Host "[OK] Created desktop shortcut: Proxy Router 修复.lnk"
    }
} catch {
    Write-Host "[WARN] Failed to create repair shortcut: $_"
}

# Auto-configure: restart daemon cleanly so upgrades run new code, configure mode, and apply takeovers
$daemonScript = Join-Path $dst 'scripts\daemon.ps1'
if (Test-Path $daemonScript) {
    try {
        try { & $daemonScript -Action stop | Out-Null } catch {}
        Start-Sleep -Milliseconds 400
        & $daemonScript -Action start

        if (-not $OnDemand) {
            & $daemonScript -Action enable-autostart | Out-Null
            $cfgBody = '{"connectionMode":"custom","options":{"autoExitWithClient":false,"dllPatchDesired":true}}'
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/config' -Method Post -ContentType 'application/json' -Body $cfgBody -TimeoutSec 5 | Out-Null
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"settings","action":"enable"}' -TimeoutSec 5 | Out-Null
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"shortcut","action":"enable"}' -TimeoutSec 10 | Out-Null
            if (Test-Path (Join-Path $dst 'assets\bin\version.dll')) {
                Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/dll-patch' -Method Post -ContentType 'application/json' -Body '{"action":"enable"}' -TimeoutSec 5 | Out-Null
            }
            Write-Host "[OK] Auto-configured (Resident): Task Scheduler logon autostart, no auto-exit; settings.json, shortcuts & version.dll taken over"
        } else {
            try { & $daemonScript -Action disable-autostart | Out-Null } catch {}
            $cfgBody = '{"connectionMode":"custom","options":{"autoExitWithClient":true,"dllPatchDesired":true}}'
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/config' -Method Post -ContentType 'application/json' -Body $cfgBody -TimeoutSec 5 | Out-Null
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"settings","action":"enable"}' -TimeoutSec 5 | Out-Null
            Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/takeover' -Method Post -ContentType 'application/json' -Body '{"target":"shortcut","action":"enable"}' -TimeoutSec 10 | Out-Null
            if (Test-Path (Join-Path $dst 'assets\bin\version.dll')) {
                Invoke-RestMethod -Uri 'http://127.0.0.1:17891/api/dll-patch' -Method Post -ContentType 'application/json' -Body '{"action":"enable"}' -TimeoutSec 5 | Out-Null
            }
            Write-Host "[OK] Auto-configured (Shortcut Launcher + Auto-Exit=45s, 0 logon autostart): settings.json, shortcuts & version.dll taken over"
        }
    } catch {
        Write-Host "[WARN] Plugin installed, but auto-configure skipped: $_"
    }
}
