// daemon-manager.mjs — Detached background daemon & Windows logon autostart management
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE_NAME = 'AntigravityProxyRouter';
const STARTUP_APPROVED_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const STARTUP_APPROVED_ENABLED_HEX = '020000000000000000000000';

export function parseStartupApprovedHex(regOutput, valueName = RUN_VALUE_NAME) {
  if (typeof regOutput !== 'string' || !regOutput) return null;
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = regOutput.match(new RegExp(`${escaped}\\s+REG_BINARY\\s+([0-9a-fA-F]+)`));
  return m ? m[1].trim() : null;
}

export function isStartupApprovedDisabledHex(hex) {
  if (typeof hex !== 'string' || hex.length < 2) return false;
  const firstByte = parseInt(hex.slice(0, 2), 16);
  if (Number.isNaN(firstByte)) return false;
  return (firstByte & 1) === 1;
}

export function resolveNodeExecutable() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['node'], {
        encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
      }).split(/\r?\n/)[0]?.trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // ignore
    }
  }
  return process.execPath;
}

/**
 * Fast, proxy-bypassing HTTP probe using node:http (never inherits HTTPS_PROXY / undici overhead).
 */
export function probeControlEndpoint(controlHost = '127.0.0.1', controlPort = 17891, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request({
      host: controlHost,
      port: controlPort,
      path: '/api/identity',
      method: 'GET',
      agent: false,
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(null);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.once('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (data && data.service === 'antigravity-proxy-router') {
            return finish(data);
          }
        } catch {
          // ignore invalid JSON
        }
        finish(null);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

const SCHEDULED_TASK_NAME = 'AntigravityProxyRouter';

function runPsEncoded(script, timeout = 15000) {
  const ps = `$ErrorActionPreference = 'Stop'\n${script}`;
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'pipe'] }
  );
}

export function parseTaskQuery(stdout) {
  if (!stdout || /<Enabled>\s*false\s*<\/Enabled>/i.test(stdout)) return null;
  // schtasks /Query /XML output: extract <Command> + <Arguments>
  const cmd = stdout.match(/<Command>([\s\S]*?)<\/Command>/i)?.[1]?.trim();
  if (!cmd) return null;
  const args = stdout.match(/<Arguments>([\s\S]*?)<\/Arguments>/i)?.[1]?.trim() || '';
  const decode = (s) => s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  return `[task] ${decode(cmd)} ${decode(args)}`.trim();
}

/**
 * Logon autostart via Task Scheduler (per-user, no admin). Unlike HKCU\\Run, it does not
 * appear as an unfamiliar "wscript.exe" entry in Task Manager Startup Apps.
 * Keeps the registryAdapter interface for compatibility; StartupApproved only applies to legacy Run.
 */
function defaultRegistryAdapter() {
  let cachedRun = { at: 0, value: null };
  const queryTask = () => {
    try {
      const out = execFileSync('schtasks.exe', ['/Query', '/TN', SCHEDULED_TASK_NAME, '/XML'],
        { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
      return parseTaskQuery(out);
    } catch {
      return null;
    }
  };
  const queryTaskAsync = async () => {
    try {
      const { stdout } = await execFileAsync('schtasks.exe', ['/Query', '/TN', SCHEDULED_TASK_NAME, '/XML'],
        { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      return parseTaskQuery(stdout);
    } catch {
      return null;
    }
  };
  const legacy = legacyRunKeyAdapter();
  return {
    getRunEntry() {
      if (process.platform !== 'win32') return null;
      const now = Date.now();
      if (now - cachedRun.at < 5000) return cachedRun.value;
      const val = queryTask() || legacy.getRunEntry();
      cachedRun = { at: now, value: val };
      return val;
    },
    async getRunEntryAsync() {
      if (process.platform !== 'win32') return null;
      const now = Date.now();
      if (now - cachedRun.at < 5000) return cachedRun.value;
      const val = (await queryTaskAsync()) || (await legacy.getRunEntryAsync());
      cachedRun = { at: Date.now(), value: val };
      return val;
    },
    setRunEntry(cmdValue, { execute, argument } = {}) {
      if (process.platform !== 'win32') return;
      const esc = (s) => String(s).replace(/'/g, "''");
      runPsEncoded(`
$u = "$env:USERDOMAIN\\$env:USERNAME"
$a = New-ScheduledTaskAction -Execute '${esc(execute)}' -Argument '${esc(argument)}'
$t = New-ScheduledTaskTrigger -AtLogOn -User $u
$p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName '${SCHEDULED_TASK_NAME}' -Description 'Antigravity Proxy Router background daemon' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null
`);
      legacy.deleteRunEntry();
      legacy.deleteStartupApprovedEntry();
      cachedRun = { at: Date.now(), value: `[task] ${cmdValue}` };
    },
    deleteRunEntry() {
      if (process.platform !== 'win32') return;
      try {
        execFileSync('schtasks.exe', ['/Delete', '/TN', SCHEDULED_TASK_NAME, '/F'],
          { windowsHide: true, timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
      } catch {}
      legacy.deleteRunEntry();
      legacy.deleteStartupApprovedEntry();
      cachedRun = { at: Date.now(), value: null };
    },
    isStartupApprovedDisabled() {
      // Only meaningful when the legacy Run entry is what provides autostart
      return !queryTask() && Boolean(legacy.getRunEntry()) && legacy.isStartupApprovedDisabled();
    },
    async isStartupApprovedDisabledAsync() {
      if (await queryTaskAsync()) return false;
      return Boolean(await legacy.getRunEntryAsync()) && (await legacy.isStartupApprovedDisabledAsync());
    },
    enableStartupApproved() {},
    deleteStartupApprovedEntry() {},
  };
}

function legacyRunKeyAdapter() {
  let cachedRun = { at: 0, value: null };
  let cachedApproved = { at: 0, disabled: false };
  return {
    getRunEntry() {
      if (process.platform !== 'win32') return null;
      const now = Date.now();
      if (now - cachedRun.at < 5000) return cachedRun.value;
      try {
        const out = execFileSync(
          'reg.exe',
          ['query', RUN_REG_KEY, '/v', RUN_VALUE_NAME],
          { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        const m = out.match(new RegExp(`${RUN_VALUE_NAME}\\s+REG_SZ\\s+(.+)`));
        const val = m ? m[1].trim() : null;
        cachedRun = { at: now, value: val };
        return val;
      } catch {
        cachedRun = { at: now, value: null };
        return null;
      }
    },
    async getRunEntryAsync() {
      if (process.platform !== 'win32') return null;
      const now = Date.now();
      if (now - cachedRun.at < 5000) return cachedRun.value;
      try {
        const { stdout } = await execFileAsync(
          'reg.exe',
          ['query', RUN_REG_KEY, '/v', RUN_VALUE_NAME],
          { encoding: 'utf8', windowsHide: true, timeout: 3000 }
        );
        const m = stdout.match(new RegExp(`${RUN_VALUE_NAME}\\s+REG_SZ\\s+(.+)`));
        const val = m ? m[1].trim() : null;
        cachedRun = { at: Date.now(), value: val };
        return val;
      } catch {
        cachedRun = { at: Date.now(), value: null };
        return null;
      }
    },
    setRunEntry(cmdValue) {
      if (process.platform !== 'win32') return;
      execFileSync(
        'reg.exe',
        ['add', RUN_REG_KEY, '/v', RUN_VALUE_NAME, '/t', 'REG_SZ', '/d', cmdValue, '/f'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000 }
      );
      cachedRun = { at: Date.now(), value: cmdValue };
    },
    deleteRunEntry() {
      if (process.platform !== 'win32') return;
      try {
        execFileSync(
          'reg.exe',
          ['delete', RUN_REG_KEY, '/v', RUN_VALUE_NAME, '/f'],
          { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
        );
      } catch {
        // Not found is fine
      }
      cachedRun = { at: Date.now(), value: null };
    },
    isStartupApprovedDisabled() {
      if (process.platform !== 'win32') return false;
      const now = Date.now();
      if (now - cachedApproved.at < 5000) return cachedApproved.disabled;
      try {
        const out = execFileSync(
          'reg.exe',
          ['query', STARTUP_APPROVED_RUN_KEY, '/v', RUN_VALUE_NAME],
          { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        const disabled = isStartupApprovedDisabledHex(parseStartupApprovedHex(out));
        cachedApproved = { at: now, disabled };
        return disabled;
      } catch {
        cachedApproved = { at: now, disabled: false };
        return false;
      }
    },
    async isStartupApprovedDisabledAsync() {
      if (process.platform !== 'win32') return false;
      const now = Date.now();
      if (now - cachedApproved.at < 5000) return cachedApproved.disabled;
      try {
        const { stdout } = await execFileAsync(
          'reg.exe',
          ['query', STARTUP_APPROVED_RUN_KEY, '/v', RUN_VALUE_NAME],
          { encoding: 'utf8', windowsHide: true, timeout: 3000 }
        );
        const disabled = isStartupApprovedDisabledHex(parseStartupApprovedHex(stdout));
        cachedApproved = { at: Date.now(), disabled };
        return disabled;
      } catch {
        cachedApproved = { at: Date.now(), disabled: false };
        return false;
      }
    },
    enableStartupApproved() {
      if (process.platform !== 'win32') return;
      execFileSync(
        'reg.exe',
        ['add', STARTUP_APPROVED_RUN_KEY, '/v', RUN_VALUE_NAME, '/t', 'REG_BINARY', '/d', STARTUP_APPROVED_ENABLED_HEX, '/f'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000 }
      );
      cachedApproved = { at: Date.now(), disabled: false };
    },
    deleteStartupApprovedEntry() {
      if (process.platform !== 'win32') return;
      try {
        execFileSync(
          'reg.exe',
          ['delete', STARTUP_APPROVED_RUN_KEY, '/v', RUN_VALUE_NAME, '/f'],
          { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }
        );
      } catch {
        // Not found is fine
      }
      cachedApproved = { at: Date.now(), disabled: false };
    },
  };
}

export class DaemonManager {
  #dataDir;
  #pidPath;
  #mainPath;
  #controlHost;
  #controlPort;
  #registry;
  #isDaemonProcess;
  #isBridgeProcess = false;

  constructor({
    dataDir,
    controlHost = '127.0.0.1',
    controlPort = 17891,
    isDaemonProcess = false,
    registryAdapter,
  } = {}) {
    this.#dataDir = dataDir
      || process.env.ANTIGRAVITY_PLUGIN_DATA
      || path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-proxy-router');
    fs.mkdirSync(this.#dataDir, { recursive: true });
    this.#pidPath = path.join(this.#dataDir, 'daemon.pid');
    this.#mainPath = path.resolve(__dirname, 'main.mjs');
    this.#controlHost = controlHost;
    this.#controlPort = controlPort;
    this.#isDaemonProcess = isDaemonProcess;
    this.#registry = registryAdapter || defaultRegistryAdapter();
  }

  get pidPath() { return this.#pidPath; }
  get controlUrl() { return `http://${this.#controlHost}:${this.#controlPort}`; }

  setBridgeMode(val) {
    this.#isBridgeProcess = Boolean(val);
  }

  writePidFile(pid = process.pid) {
    fs.writeFileSync(this.#pidPath, JSON.stringify({
      pid,
      controlHost: this.#controlHost,
      controlPort: this.#controlPort,
      startedAt: Date.now(),
    }, null, 2), 'utf8');
  }

  removePidFile() {
    try {
      const raw = fs.readFileSync(this.#pidPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.pid === process.pid) {
        fs.unlinkSync(this.#pidPath);
      }
    } catch {
      // ignore
    }
  }

  isAutostartBlockedByWindows() {
    return Boolean(this.#registry.getRunEntry()) && Boolean(this.#registry.isStartupApprovedDisabled?.());
  }

  isAutostartEnabled() {
    return Boolean(this.#registry.getRunEntry()) && !Boolean(this.#registry.isStartupApprovedDisabled?.());
  }

  async getAutostartStateAsync() {
    const [runEntry, approvedDisabled] = await Promise.all([
      typeof this.#registry.getRunEntryAsync === 'function'
        ? this.#registry.getRunEntryAsync()
        : Promise.resolve(this.#registry.getRunEntry()),
      typeof this.#registry.isStartupApprovedDisabledAsync === 'function'
        ? this.#registry.isStartupApprovedDisabledAsync()
        : Promise.resolve(Boolean(this.#registry.isStartupApprovedDisabled?.())),
    ]);
    const runEntryPresent = Boolean(runEntry);
    const blockedByWindows = runEntryPresent && Boolean(approvedDisabled);
    return {
      enabled: runEntryPresent && !blockedByWindows,
      runEntryPresent,
      blockedByWindows,
    };
  }

  async isAutostartEnabledAsync() {
    return (await this.getAutostartStateAsync()).enabled;
  }

  /** Ensure silent VBS launcher exists in dataDir for hidden logon autostart */
  ensureHiddenLauncherVbs() {
    const nodeExe = resolveNodeExecutable();
    fs.mkdirSync(this.#dataDir, { recursive: true });
    const vbsPath = path.join(this.#dataDir, 'start-hidden.vbs');
    const escapedNode = nodeExe.replace(/"/g, '""');
    const escapedMain = this.#mainPath.replace(/"/g, '""');
    const escapedSrcDir = path.dirname(this.#mainPath).replace(/"/g, '""');
    const content =
      'Set sh = CreateObject("Wscript.Shell")\r\n' +
      `sh.CurrentDirectory = "${escapedSrcDir}"\r\n` +
      `sh.Run """${escapedNode}"" ""${escapedMain}"" --daemon", 0, False\r\n`;
    const utf16leBom = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]);
    fs.writeFileSync(vbsPath, utf16leBom);
    return vbsPath;
  }

  setAutostart(enabled) {
    if (enabled) {
      const vbsPath = this.ensureHiddenLauncherVbs();
      const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      const argument = `//B //Nologo "${vbsPath}"`;
      const cmd = `"${wscriptExe}" ${argument}`;
      this.#registry.setRunEntry(cmd, { execute: wscriptExe, argument });
      this.#registry.enableStartupApproved?.();
    } else {
      this.#registry.deleteRunEntry();
      this.#registry.deleteStartupApprovedEntry?.();
    }
    return this.isAutostartEnabled();
  }

  async getStatus() {
    const [live, autostartState] = await Promise.all([
      this.#isDaemonProcess
        ? Promise.resolve({ pid: process.pid })
        : probeControlEndpoint(this.#controlHost, this.#controlPort, 800),
      this.getAutostartStateAsync(),
    ]);
    return {
      running: Boolean(live),
      daemonPid: live?.pid ?? null,
      mode: this.#isBridgeProcess ? 'bridge' : (this.#isDaemonProcess ? 'daemon' : 'sidecar'),
      controlUrl: this.controlUrl,
      autostartEnabled: autostartState.enabled,
      autostartBlockedByWindows: autostartState.blockedByWindows,
    };
  }

  /**
   * Launch detached daemon via WMI Win32_Process.Create (zero console window, outlives Antigravity).
   */
  async startDaemon() {
    const existing = await probeControlEndpoint(this.#controlHost, this.#controlPort, 800);
    if (existing) return { started: false, alreadyRunning: true, pid: existing.pid };

    if (process.platform !== 'win32') {
      throw new Error('Detached daemon launch via WMI is supported on Windows only');
    }

    const nodeExe = resolveNodeExecutable();
    const cmdLine = `"${nodeExe}" "${this.#mainPath}" --daemon`;
    const psScript = [
      '$si = ([wmiclass]"Win32_ProcessStartup").CreateInstance()',
      '$si.ShowWindow = 0',
      `$cmd = '${cmdLine.replace(/'/g, "''")}'`,
      `$res = ([wmiclass]"Win32_Process").Create($cmd, '${path.dirname(this.#mainPath).replace(/'/g, "''")}', $si)`,
      'if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($res.ReturnValue)" }',
      'Write-Output $res.ProcessId',
    ].join('; ');

    const pidOut = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    ).trim();

    let lastProbe = null;
    for (let i = 0; i < 30; i++) {
      const probe = await probeControlEndpoint(this.#controlHost, this.#controlPort, 500);
      if (probe) {
        lastProbe = probe;
        if (probe.proxyListening) {
          return { started: true, pid: probe.pid };
        }
      }
      await new Promise(r => setTimeout(r, 200));
    }

    if (lastProbe) {
      return { started: true, pid: lastProbe.pid, warning: 'Daemon control ready; gateway still initializing' };
    }
    return { started: true, pid: parseInt(pidOut, 10) || null, warning: 'Daemon spawned but control port not ready yet' };
  }

  /**
   * Gracefully stop running daemon; automatically restores HTTPS_PROXY and PAC if they pointed to
   * this gateway so user never gets stranded with a dead proxy or PAC URL.
   */
  async stopDaemon({ settingsManager, pacManager, configStore } = {}) {
    let envRestored = false;
    let pacRestored = false;
    if (settingsManager && configStore) {
      const cfg = configStore.data;
      const st = await settingsManager.getTakeoverStatusAsync(cfg.listenHost, cfg.listenPort, configStore);
      if (st.envTakenOver) {
        settingsManager.restoreEnvTakeover(cfg.listenHost, cfg.listenPort, configStore);
        envRestored = true;
      }
    }
    if (pacManager && configStore) {
      const pacStatus = pacManager.getStatus(this.#controlHost, this.#controlPort, configStore);
      if (pacStatus.enabled) {
        pacManager.restoreTakeover(this.#controlHost, this.#controlPort, configStore);
        pacRestored = true;
      }
    }

    if (this.#isDaemonProcess) {
      return { stopping: true, self: true, envRestored, pacRestored };
    }

    const live = await probeControlEndpoint(this.#controlHost, this.#controlPort, 800);
    if (!live) {
      return { stopping: false, alreadyStopped: true, envRestored, pacRestored };
    }

    try {
      await new Promise((resolve) => {
        const req = http.request({
          host: this.#controlHost,
          port: this.#controlPort,
          path: '/api/shutdown',
          method: 'POST',
          agent: false,
          timeout: 1200,
        }, (res) => { res.resume(); resolve(); });
        req.on('error', resolve);
        req.on('timeout', () => { req.destroy(); resolve(); });
        req.end();
      });
    } catch {
      if (live.pid) {
        try { process.kill(live.pid, 'SIGTERM'); } catch {}
      }
    }
    return { stopping: true, pid: live.pid, envRestored, pacRestored };
  }

  /**
   * Launch or restart Antigravity.exe via detached PowerShell helper that explicitly injects
   * HTTPS_PROXY / HTTP_PROXY / NO_PROXY into the new process environment (works without Windows reboot).
   */
  launchAntigravity({ settingsManager, configStore, restart = true } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('Antigravity proxy launcher is supported on Windows only');
    }
    if (settingsManager && configStore) {
      const cfg = configStore.data;
      settingsManager.enableEnvTakeover(cfg.listenHost, cfg.listenPort, configStore);
    }

    const pluginRoot = path.resolve(__dirname, '..', '..', '..');
    const launcherPath = path.join(pluginRoot, 'scripts', 'launch-antigravity.ps1');
    if (!fs.existsSync(launcherPath)) {
      throw new Error(`Launcher script not found: ${launcherPath}`);
    }

    const port = configStore?.data?.listenPort || 17890;
    const args = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${launcherPath}" -ListenPort ${port}${restart ? ' -Restart' : ''}`;
    const psScript = [
      '$si = ([wmiclass]"Win32_ProcessStartup").CreateInstance()',
      '$si.ShowWindow = 0',
      `$cmd = 'powershell.exe ${args.replace(/'/g, "''")}'`,
      '$res = ([wmiclass]"Win32_Process").Create($cmd, $null, $si)',
      'if ($res.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($res.ReturnValue)" }',
      'Write-Output $res.ProcessId',
    ].join('; ');

    const pidOut = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    ).trim();

    return { launching: true, launcherPid: parseInt(pidOut, 10) || null, restart };
  }
}
