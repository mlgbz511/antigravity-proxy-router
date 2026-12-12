# Antigravity Proxy Router

[English](README.md) | 简体中文

面向 Windows 平台 Antigravity 的域名分流代理网关与 Geo-Guard 地区风控插件，用于替代 Proxifier + V2rayN 的流量接管方案。

## 核心特性

- **底层透明接管（`version.dll` + 3 层抗更新自愈）**：无需 Proxifier、无需 TUN 模式、无需修改系统环境变量，直接接管 Antigravity 前端与 `language_server` 后端流量；支持启动前补全、Daemon 目录 `fs.watch` 实时恢复及 Sidecar 兜底
- **计划任务登录自启（Task Scheduler）+ 后台常驻守护**：默认通过 Windows 计划任务在登录后静默拉起守护进程（不写入 `HKCU\Run`，不在任务管理器「启动应用」残留 `wscript.exe` 条目）；即便由其他外部程序直接启动 `Antigravity.exe` 也能第 0 秒走代理，同时保留快捷方式随动启动作为补充
- **内置浏览器白名单 PAC**：支持 `AutoConfigURL` PAC 规则分流
- **多代理管理**：支持上游代理健康检查、真连接延迟探测与故障自动切换
- **域名分流**：内置 Antigravity / Google 常用域名规则，支持未知域名实时捕获与一键加规则
- **Geo-Guard 地区风控**：出口 IP 落入受限地区时自动熔断拦截（503），防止账号风控
- **Node.js 零依赖**：纯 Node.js 标准库实现，无需 `npm install`

## 一键安装（Windows）

在 PowerShell 中运行以下命令，将自动完成插件安装、重启守护进程、配置计划任务登录自启与常驻守护（不在任务管理器「启动应用」残留 `wscript.exe`），开启 `custom` 分流模式，并自动接管 `settings.json`、Antigravity 快捷方式与 `version.dll`：

```powershell
irm https://raw.githubusercontent.com/mlgbz511/antigravity-proxy-router/main/scripts/remote-install.ps1 | iex
```

或从本地仓库安装（如希望仅在通过快捷方式启动时按需拉起、并在客户端退出 45 秒后自动关闭守护，可追加 `-OnDemand`）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1
```

## 一键修复（故障排查）

当遇到守护进程假死、`:17890` / `:17891` 端口未监听，或 `settings.json` / `version.dll` / 快捷方式接管失效时，可运行内置修复脚本进行自检与恢复（自动清理残留进程、重启守护进程、补全接管状态、迁移旧版 `HKCU\Run` 自启并打开控制台 `http://127.0.0.1:17891/`）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\antigravity-proxy-router\scripts\repair.ps1"
```

> **注意**：`scripts/repair.ps1` 依赖同目录下的 `scripts/daemon.ps1`，请保留在原目录中运行，不要单独复制到桌面或其他文件夹。

## 卸载

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\antigravity-proxy-router\scripts\install.ps1" -Uninstall
```

## 使用说明

1. 安装完成后，**重启一次 Antigravity** 使 `version.dll` 生效。
2. 在 Antigravity 侧边栏 `+` 菜单打开 **Proxy Router** 面板（或浏览器访问 `http://127.0.0.1:17891/`），配置上游代理（如 V2rayN SOCKS5 `127.0.0.1:10808`）即可。
3. 若 Antigravity 客户端自动更新覆盖了 `version.dll`，后台会自动补回；如新版客户端已抢先启动，在控制面板点击一次 **「重启生效」** 即可完成加载。

## 鸣谢

- 底层透明代理注入组件 `version.dll` 来自开源项目 [yuaotian/antigravity-proxy](https://github.com/yuaotian/antigravity-proxy)（采用 **BSD-2-Clause** 开源协议）。
