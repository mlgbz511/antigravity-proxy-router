// prelaunch.mjs — Shortcut pre-launcher: auto-heal version.dll, start daemon, and launch Antigravity
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from './config-store.mjs';
import { probeControlEndpoint, resolveNodeExecutable } from './daemon-manager.mjs';
import { getDllStatus, enableDllPatch } from './dll-patch-manager.mjs';
import { parseShortcutArgs, resolveAntigravityExe } from './shortcut-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTROL_HOST = '127.0.0.1';
const CONTROL_PORT = parseInt(process.env.ANTIGRAVITY_PROXY_ROUTER_CONTROL_PORT || '17891', 10) || 17891;

function appendLog(dataDir, msg) {
  try {
    const logPath = path.join(dataDir, 'daemon.log');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [prelaunch] ${msg}\n`, 'utf8');
  } catch {}
}

function stopAntigravityProcesses() {
  if (process.platform !== 'win32') return;
  for (const img of ['Antigravity.exe', 'Antigravity IDE.exe', 'language_server.exe']) {
    try {
      execFileSync('taskkill.exe', ['/F', '/IM', img], {
        windowsHide: true,
        timeout: 3000,
        stdio: 'ignore',
      });
    } catch {}
  }
}

async function ensureDaemonReady(dataDir) {
  let existing = await probeControlEndpoint(CONTROL_HOST, CONTROL_PORT, 350);
  if (existing && existing.proxyListening) {
    return { started: false, pid: existing.pid };
  }

  if (existing && !existing.proxyListening) {
    const bootWaitDeadline = Date.now() + 1000;
    while (Date.now() < bootWaitDeadline) {
      await new Promise((r) => setTimeout(r, 150));
      const probe = await probeControlEndpoint(CONTROL_HOST, CONTROL_PORT, 250);
      if (probe?.proxyListening) {
        return { started: false, pid: probe.pid };
      }
      if (!probe) {
        existing = null;
        break;
      }
    }
    if (existing?.pid) {
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill.exe', ['/F', '/PID', String(existing.pid)], {
            windowsHide: true,
            timeout: 3000,
            stdio: 'ignore',
          });
        } catch {}
      }
      appendLog(dataDir, `Killed zombie daemon pid=${existing.pid}`);
      existing = null;
    }
  }

  if (!existing) {
    const nodeExe = resolveNodeExecutable();
    const mainPath = path.resolve(__dirname, 'main.mjs');
    const child = spawn(nodeExe, [mainPath, '--daemon'], {
      cwd: __dirname,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const probe = await probeControlEndpoint(CONTROL_HOST, CONTROL_PORT, 250);
    if (probe && probe.proxyListening) {
      return { started: !existing, pid: probe.pid };
    }
  }
  appendLog(dataDir, 'Timed out waiting 5000ms for daemon proxyListening; launching client anyway.');
  return { started: !existing, pid: null };
}

export async function runPrelaunch(argv = process.argv.slice(2)) {
  const { targetExe, noLaunch, restart, passArgs } = parseShortcutArgs(argv);
  const dataDir =
    process.env.ANTIGRAVITY_PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-proxy-router');

  try {
    const configStore = new ConfigStore(dataDir);
    const cfg = configStore.data;
    if (cfg.connectionMode === 'custom' && cfg.options?.dllPatchDesired !== false) {
      const st = getDllStatus({ listenHost: cfg.listenHost, listenPort: cfg.listenPort });
      if (st.supported && st.bundledExists && st.installDir && (!st.dllExists || !st.dllInSync || !st.configPointingToUs)) {
        enableDllPatch({ listenHost: cfg.listenHost, listenPort: cfg.listenPort });
        appendLog(dataDir, 'Auto-healed version.dll before client launch.');
      }
    }
  } catch (err) {
    appendLog(dataDir, `Pre-launch DLL heal warning: ${err?.message || String(err)}`);
  }

  try {
    await ensureDaemonReady(dataDir);
  } catch (err) {
    appendLog(dataDir, `Pre-launch daemon warning: ${err?.message || String(err)}`);
  }

  if (restart) {
    stopAntigravityProcesses();
    await new Promise((r) => setTimeout(r, 350));
  }

  if (noLaunch) return;

  const exe = targetExe && fs.existsSync(targetExe) ? targetExe : resolveAntigravityExe();
  if (!exe) {
    appendLog(dataDir, 'Antigravity executable not found.');
    return;
  }

  const child = spawn(exe, passArgs, {
    cwd: path.dirname(exe),
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  runPrelaunch().catch(() => {});
}
