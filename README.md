# Antigravity Proxy Router

English | [简体中文](README.zh-CN.md)

Domain-aware proxy router and Geo-Guard gateway for Antigravity on Windows, replacing Proxifier + V2rayN flow interception.

## Features

- **Transparent `version.dll` Takeover + 3-Layer Auto-Heal** — intercepts Antigravity frontend & `language_server` backend traffic without Proxifier, TUN mode, or environment variable hacks (powered by `yuaotian/antigravity-proxy`, BSD-2-Clause), with pre-launch check, real-time `fs.watch` recovery, and Sidecar fallback after client updates
- **Task Scheduler Logon Autostart + Resident Daemon** — silently starts the background daemon at Windows logon via Task Scheduler (no `HKCU\Run` entry and no unfamiliar `wscript.exe` in Task Manager Startup Apps); ensures `:17890` + `version.dll` are ready at second 0 even when external tools launch `Antigravity.exe` directly, with shortcut takeover kept as an extra safeguard
- **Built-in Browser PAC Whitelist** — optional `AutoConfigURL` PAC takeover for domain-split routing in the IDE browser
- **Multi-proxy Management** — health checking, latency probing, and auto-switch
- **Domain-based Split Routing** — preset Antigravity & Google domains with real-time unknown domain capture
- **Geo-Guard Strict Mode** — circuit breaker blocks cloud requests when exit IP lands in restricted regions
- **Zero Node.js Dependencies** — pure Node.js stdlib, no `npm install` needed

## One-Click Install (Windows)

Run in PowerShell (auto-installs plugin, restarts daemon, registers Task Scheduler logon autostart for resident mode with zero `wscript.exe` Startup Apps clutter, enables `custom` mode, and applies `settings.json`, shortcut launcher, and `version.dll` takeover):

```powershell
irm https://raw.githubusercontent.com/mlgbz511/antigravity-proxy-router/main/scripts/remote-install.ps1 | iex
```

Or from a local clone (pass `-OnDemand` if you prefer no logon autostart and 45s auto-exit when launching only via shortcuts):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1
```

## Repair / Troubleshooting

If the daemon hangs, `:17890` / `:17891` stops listening, or `settings.json` / `version.dll` / shortcut takeover becomes out of sync, run the built-in repair script (cleans up stuck daemon processes, restarts the daemon, verifies/repairs takeovers, migrates legacy `HKCU\Run` autostart if blocked, and opens `http://127.0.0.1:17891/`):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\antigravity-proxy-router\scripts\repair.ps1"
```

> **Note**: `scripts/repair.ps1` depends on `scripts/daemon.ps1` in the same directory—keep it in place rather than copying it out standalone.

## Uninstall

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\antigravity-proxy-router\scripts\install.ps1" -Uninstall
```

## Usage

After installation, restart Antigravity once so `version.dll` takes effect. Open the **Proxy Router** panel (or `http://127.0.0.1:17891/`) to manage upstream proxies, routing rules, Geo-Guard, and live logs.

## Acknowledgments

- Transparent `version.dll` proxy injection is powered by [yuaotian/antigravity-proxy](https://github.com/yuaotian/antigravity-proxy) (**BSD-2-Clause** License).
