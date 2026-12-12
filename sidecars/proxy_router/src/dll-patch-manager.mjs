// dll-patch-manager.mjs — Manage version.dll transparent proxy injection for Antigravity on Windows
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_CHILD_INJECTION_EXCLUDE = [
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'conhost.exe',
  'git.exe',
  'wscript.exe',
  'cscript.exe',
  'netstat.exe',
  'tasklist.exe',
  'reg.exe',
  'where.exe',
  'taskkill.exe',
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function cleanupStaleBaks(installDir, keepPath = null) {
  try {
    for (const entry of fs.readdirSync(installDir)) {
      if (!entry.startsWith('version.dll.bak.')) continue;
      const full = path.join(installDir, entry);
      if (keepPath && full === keepPath) continue;
      try { fs.unlinkSync(full); } catch {}
    }
  } catch {}
}

/**
 * Rename an active (possibly memory-mapped) file to `.bak` so disabling works even while Antigravity is running.
 * Falls back to a timestamped `.bak.<ts>` if `.bak` itself is locked by an older running process.
 */
function rotateFileToBak(filePath, bakPath) {
  try {
    if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath);
  } catch {}
  try {
    fs.renameSync(filePath, bakPath);
    return bakPath;
  } catch {
    const altBak = `${bakPath}.${Date.now()}`;
    fs.renameSync(filePath, altBak);
    return altBak;
  }
}

export function getBundledDllPath() {
  return path.resolve(__dirname, '..', '..', '..', 'assets', 'bin', 'version.dll');
}

export function findAntigravityInstallDir() {
  if (process.platform !== 'win32') return null;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const candidates = [
    path.join(localAppData, 'Programs', 'antigravity'),
    path.join(localAppData, 'Programs', 'Antigravity IDE'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'Antigravity.exe')) || fs.existsSync(path.join(dir, 'Antigravity IDE.exe'))) {
      return dir;
    }
  }
  return null;
}

export function getDllStatus({ listenHost = '127.0.0.1', listenPort = 17890, installDirOverride = null } = {}) {
  const bundledPath = getBundledDllPath();
  const bundledExists = fs.existsSync(bundledPath);
  const installDir = installDirOverride || findAntigravityInstallDir();

  if (!installDir) {
    return {
      supported: process.platform === 'win32',
      bundledExists,
      installDir: null,
      dllExists: false,
      dllInSync: false,
      bakExists: false,
      configPointingToUs: false,
      enabled: false,
    };
  }

  const targetDll = path.join(installDir, 'version.dll');
  const dllExists = fs.existsSync(targetDll);
  const targetCfg = path.join(installDir, 'config.json');

  let bakExists = false;
  try {
    bakExists = fs.readdirSync(installDir).some((f) => f === 'version.dll.bak' || f.startsWith('version.dll.bak.'));
  } catch {
    bakExists = fs.existsSync(path.join(installDir, 'version.dll.bak'));
  }

  let dllInSync = false;
  if (dllExists && bundledExists) {
    try {
      dllInSync = sha256File(targetDll) === sha256File(bundledPath);
    } catch {
      dllInSync = false;
    }
  }

  let configPointingToUs = false;
  if (fs.existsSync(targetCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(targetCfg, 'utf8'));
      const p = parsed?.proxy || {};
      configPointingToUs =
        String(p.host || '').toLowerCase() === String(listenHost).toLowerCase() &&
        Number(p.port) === Number(listenPort);
    } catch {
      configPointingToUs = false;
    }
  }

  return {
    supported: process.platform === 'win32',
    bundledExists,
    installDir,
    dllExists,
    dllInSync,
    bakExists,
    configPointingToUs,
    enabled: dllExists && configPointingToUs,
  };
}

export function enableDllPatch({ listenHost = '127.0.0.1', listenPort = 17890, installDirOverride = null } = {}) {
  const bundledPath = getBundledDllPath();
  const bundledExists = fs.existsSync(bundledPath);
  const installDir = installDirOverride || findAntigravityInstallDir();
  if (!installDir) {
    throw new Error('Antigravity installation directory not found');
  }

  const targetDll = path.join(installDir, 'version.dll');
  const targetBak = path.join(installDir, 'version.dll.bak');
  const targetCfg = path.join(installDir, 'config.json');

  if (fs.existsSync(targetDll)) {
    if (bundledExists) {
      let matches = false;
      try {
        matches = sha256File(targetDll) === sha256File(bundledPath);
      } catch {
        matches = false;
      }
      if (!matches) {
        try {
          fs.copyFileSync(bundledPath, targetDll);
        } catch (err) {
          if (err?.code === 'EPERM' || err?.code === 'EBUSY') {
            rotateFileToBak(targetDll, targetBak);
            fs.copyFileSync(bundledPath, targetDll);
          } else {
            throw err;
          }
        }
      }
    }
  } else if (bundledExists) {
    fs.copyFileSync(bundledPath, targetDll);
    try { if (fs.existsSync(targetBak)) fs.unlinkSync(targetBak); } catch {}
    cleanupStaleBaks(installDir);
  } else if (fs.existsSync(targetBak)) {
    fs.renameSync(targetBak, targetDll);
  } else {
    throw new Error(`Bundled version.dll not found at ${bundledPath}`);
  }

  const cfgObj = {
    proxy: {
      type: 'http',
      host: listenHost,
      port: Number(listenPort) || 17890,
    },
    log_level: 'warn',
    traffic_logging: false,
    child_injection: true,
    child_injection_mode: 'filtered',
    child_injection_exclude: DEFAULT_CHILD_INJECTION_EXCLUDE,
  };
  fs.writeFileSync(targetCfg, JSON.stringify(cfgObj, null, 2) + '\n', 'utf8');

  return getDllStatus({ listenHost, listenPort, installDirOverride: installDir });
}

export function disableDllPatch({ listenHost = '127.0.0.1', listenPort = 17890, installDirOverride = null } = {}) {
  const installDir = installDirOverride || findAntigravityInstallDir();
  if (!installDir) {
    return getDllStatus({ listenHost, listenPort });
  }
  const targetDll = path.join(installDir, 'version.dll');
  const targetBak = path.join(installDir, 'version.dll.bak');
  const targetCfg = path.join(installDir, 'config.json');

  let keptBak = null;
  if (fs.existsSync(targetDll)) {
    keptBak = rotateFileToBak(targetDll, targetBak);
  }
  cleanupStaleBaks(installDir, keptBak);

  if (fs.existsSync(targetCfg)) {
    try {
      fs.unlinkSync(targetCfg);
    } catch {
      try { fs.renameSync(targetCfg, `${targetCfg}.bak`); } catch {}
    }
  }

  return getDllStatus({ listenHost, listenPort, installDirOverride: installDir });
}
