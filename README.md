# Antigravity Proxy Router

English | [简体中文](README.zh-CN.md)

Domain-aware proxy router and Geo-Guard gateway for Antigravity on Windows, replacing Proxifier + V2rayN flow interception.

## Features

- **Transparent `version.dll` Takeover + 3-Layer Auto-Heal** — intercepts Antigravity frontend & `language_server` backend traffic without Proxifier, TUN mode, or environment variable hacks (powered by `yuaotian/antigravity-proxy`, BSD-2-Clause), with pre-launch check, real-time `fs.watch` recovery, and Sidecar fallback after client updates
- **Shortcut Launcher & Auto-Exit Daemon** — no Windows logon autostart (`wscript.exe` in Startup Apps) required by default; clicking Antigravity shortcuts ensures `version.dll` + `:17890` are ready at second 0, and the daemon exits cleanly 45s after Antigravity closes
- **Built-in Browser PAC Whitelist** — optional `AutoConfigURL` PAC takeover for domain-split routing in the IDE browser
- **Multi-proxy Management** — health checking, latency probing, and auto-switch
- **Domain-based Split Routing** — preset Antigravity & Google domains with real-time unknown domain capture
- **Geo-Guard Strict Mode** — circuit breaker blocks cloud requests when exit IP lands in restricted regions
- **Zero Node.js Dependencies** — pure Node.js stdlib, no `npm install` needed

## One-Click Install (Windows)

Run in PowerShell (auto-installs plugin, restarts daemon, enables `custom` mode, and applies `settings.json`, Antigravity shortcut launcher, 45s auto-exit, and `version.dll` takeover — with zero Windows logon autostart):

```powershell
irm https://raw.githubusercontent.com/mlgbz511/antigravity-proxy-router/main/scripts/remote-install.ps1 | iex
```

Or from a local clone (pass `-LogonAutostart` if you prefer permanent Windows logon autostart instead of shortcut-driven launch):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1
```

## Uninstall

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\antigravity-proxy-router\scripts\install.ps1" -Uninstall
```

## Usage

After installation, restart Antigravity once so `version.dll` takes effect. Open the **Proxy Router** panel (or `http://127.0.0.1:17891/`) to manage upstream proxies, routing rules, Geo-Guard, and live logs.

## Acknowledgments

- Transparent `version.dll` proxy injection is powered by [yuaotian/antigravity-proxy](https://github.com/yuaotian/antigravity-proxy) (**BSD-2-Clause** License).
