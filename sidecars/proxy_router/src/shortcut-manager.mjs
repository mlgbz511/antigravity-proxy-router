// shortcut-manager.mjs — Discover, take over, and restore Antigravity Windows .lnk shortcuts
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveNodeExecutable } from './daemon-manager.mjs';
import { findAntigravityInstallDir } from './dll-patch-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUS_CACHE_TTL_MS = 5000;
let cachedStatus = { at: 0, key: '', value: null };

export function invalidateShortcutStatusCache() {
  cachedStatus = { at: 0, key: '', value: null };
}

export function resolveAntigravityExe(installDirOverride = null) {
  if (process.platform !== 'win32') return null;
  const dir = installDirOverride || findAntigravityInstallDir();
  if (!dir) return null;
  for (const exeName of ['Antigravity.exe', 'Antigravity IDE.exe']) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Parse arguments passed to prelaunch.mjs:
 *   --agy-target <exe> [--no-launch] [--restart] -- <passArgs...>
 */
export function parseShortcutArgs(argv = []) {
  let targetExe = null;
  let noLaunch = false;
  let restart = false;
  const passArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      passArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--agy-target' && i + 1 < argv.length) {
      targetExe = argv[++i];
    } else if (arg === '--no-launch') {
      noLaunch = true;
    } else if (arg === '--restart') {
      restart = true;
    } else {
      passArgs.push(arg);
    }
  }

  return { targetExe, noLaunch, restart, passArgs };
}

export function buildVbsLauncherContent(nodeExe, prelaunchPath) {
  const escapedNode = String(nodeExe).replace(/"/g, '""');
  const escapedPrelaunch = String(prelaunchPath).replace(/"/g, '""');
  const escapedSrcDir = path.dirname(prelaunchPath).replace(/"/g, '""');
  return [
    'Set sh = CreateObject("Wscript.Shell")',
    `sh.CurrentDirectory = "${escapedSrcDir}"`,
    `cmd = """${escapedNode}"" ""${escapedPrelaunch}"""`,
    'For Each a In WScript.Arguments',
    '  escaped = Replace(a, """", """""")',
    '  If InStr(escaped, " ") > 0 Or InStr(escaped, vbTab) > 0 Or escaped = "" Then',
    '    cmd = cmd & " """ & escaped & """"',
    '  Else',
    '    cmd = cmd & " " & escaped',
    '  End If',
    'Next',
    'sh.Run cmd, 0, False',
    '',
  ].join('\r\n');
}

export function ensureLaunchAntigravityVbs(dataDir, prelaunchPath = path.resolve(__dirname, 'prelaunch.mjs')) {
  const resolvedDataDir = dataDir
    || process.env.ANTIGRAVITY_PLUGIN_DATA
    || path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-proxy-router');
  fs.mkdirSync(resolvedDataDir, { recursive: true });
  const vbsPath = path.join(resolvedDataDir, 'launch-antigravity.vbs');
  const nodeExe = resolveNodeExecutable();
  const content = buildVbsLauncherContent(nodeExe, prelaunchPath);
  const utf16leBom = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]);
  fs.writeFileSync(vbsPath, utf16leBom);
  return vbsPath;
}

function runPowerShellEncoded(script) {
  const ps = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    script,
  ].join('\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 }
  );
}

export function classifyShortcutLocation(shortcutPath = '') {
  const norm = String(shortcutPath || '').replace(/\//g, '\\').toLowerCase();
  if (norm.includes('\\start menu\\')) return '开始菜单';
  if (norm.includes('\\user pinned\\taskbar\\')) return '任务栏';
  if (norm.includes('\\desktop\\') || norm.includes('\\桌面\\')) return '桌面';
  return '其他';
}

export function getShortcutSearchDirs() {
  if (process.platform !== 'win32') return [];
  const dirs = [];
  try {
    const desktop = runPowerShellEncoded('[Environment]::GetFolderPath("Desktop")').trim();
    if (desktop) dirs.push({ dir: desktop, recurse: false, label: '桌面' });
  } catch {}
  const appData = process.env.APPDATA;
  if (appData) {
    dirs.push({ dir: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), recurse: true, label: '开始菜单' });
    dirs.push({ dir: path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), recurse: false, label: '任务栏' });
  }
  return dirs.filter((d) => d.dir && fs.existsSync(d.dir));
}

function normalizeSearchSpecs(searchDirs) {
  if (!searchDirs) return getShortcutSearchDirs();
  return searchDirs
    .map((entry) => (typeof entry === 'string'
      ? { dir: entry, recurse: false, label: null }
      : { ...entry, label: entry?.label || null }))
    .filter((entry) => entry?.dir && fs.existsSync(entry.dir));
}

function parseTakenOverFromArgs(argsStr = '') {
  const m = String(argsStr).match(/--agy-target\s+"([^"]+)"(?:\s+--\s+([\s\S]*))?/i);
  if (!m) return null;
  return {
    targetPath: m[1],
    arguments: (m[2] || '').trim(),
  };
}

export function discoverAntigravityShortcuts({ targetExe = null, searchDirs = null } = {}) {
  if (process.platform !== 'win32') return [];
  const resolvedExe = targetExe || resolveAntigravityExe();
  const specs = normalizeSearchSpecs(searchDirs);
  if (specs.length === 0) return [];

  const payloadB64 = Buffer.from(JSON.stringify({ specs }), 'utf8').toString('base64');
  const psScript = `
$cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
$items = @()
foreach ($s in $cfg.specs) {
  if (-not (Test-Path -LiteralPath $s.dir)) { continue }
  $files = if ($s.recurse) {
    Get-ChildItem -LiteralPath $s.dir -Filter '*.lnk' -Recurse -Depth 2 -ErrorAction SilentlyContinue
  } else {
    Get-ChildItem -LiteralPath $s.dir -Filter '*.lnk' -ErrorAction SilentlyContinue
  }
  foreach ($f in $files) {
    try {
      $sc = $sh.CreateShortcut($f.FullName)
      $items += [PSCustomObject]@{
        path = $f.FullName
        name = $f.Name
        location = [string]$s.label
        targetPath = [string]$sc.TargetPath
        arguments = [string]$sc.Arguments
        workingDirectory = [string]$sc.WorkingDirectory
        iconLocation = [string]$sc.IconLocation
        windowStyle = [int]$sc.WindowStyle
      }
    } catch {}
  }
}
if ($items.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($items) -Compress }
`;
  const raw = runPowerShellEncoded(psScript).trim();
  const all = raw ? JSON.parse(raw) : [];
  const normExe = resolvedExe ? path.resolve(resolvedExe).toLowerCase() : null;

  const matched = [];
  for (const item of all) {
    const tp = String(item.targetPath || '');
    const args = String(item.arguments || '');
    const isWscriptLauncher =
      tp.toLowerCase().endsWith('\\wscript.exe') &&
      args.toLowerCase().includes('launch-antigravity.vbs');

    let matchesExe = false;
    if (normExe) {
      if (tp && path.resolve(tp).toLowerCase() === normExe) {
        matchesExe = true;
      } else if (isWscriptLauncher) {
        const parsed = parseTakenOverFromArgs(args);
        if (parsed?.targetPath && path.resolve(parsed.targetPath).toLowerCase() === normExe) {
          matchesExe = true;
        }
      }
    } else if (isWscriptLauncher) {
      matchesExe = true;
    }

    if (matchesExe) {
      matched.push({
        ...item,
        location: item.location || classifyShortcutLocation(item.path),
        takenOver: isWscriptLauncher,
      });
    }
  }
  return matched;
}

function applyShortcutMutations(mutations) {
  if (!mutations || mutations.length === 0) return;
  const payloadB64 = Buffer.from(JSON.stringify({ mutations }), 'utf8').toString('base64');
  const psScript = `
$cfg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json
$sh = New-Object -ComObject WScript.Shell
foreach ($m in $cfg.mutations) {
  $sc = $sh.CreateShortcut($m.path)
  $sc.TargetPath = [string]$m.targetPath
  $sc.Arguments = [string]$m.arguments
  $sc.WorkingDirectory = [string]$m.workingDirectory
  if ($m.iconLocation) { $sc.IconLocation = [string]$m.iconLocation }
  if ($m.windowStyle) { $sc.WindowStyle = [int]$m.windowStyle }
  $sc.Save()
}
`;
  runPowerShellEncoded(psScript);
}

export function getShortcutTakeoverStatus(configStore, { targetExe = null, searchDirs = null, forceRefresh = false } = {}) {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      targetExe: null,
      takenOver: false,
      totalCount: 0,
      takenOverCount: 0,
      shortcuts: [],
    };
  }
  const resolvedExe = targetExe || resolveAntigravityExe();
  const cacheKey = `${resolvedExe || ''}|${Array.isArray(searchDirs) ? searchDirs.join(';') : ''}`;
  const now = Date.now();
  if (!forceRefresh && cachedStatus.value && cachedStatus.key === cacheKey && now - cachedStatus.at < STATUS_CACHE_TTL_MS) {
    return cachedStatus.value;
  }

  const shortcuts = discoverAntigravityShortcuts({ targetExe: resolvedExe, searchDirs });
  const takenOverCount = shortcuts.filter((s) => s.takenOver).length;
  const status = {
    supported: true,
    targetExe: resolvedExe,
    takenOver: takenOverCount > 0 && takenOverCount === shortcuts.length,
    partial: takenOverCount > 0 && takenOverCount < shortcuts.length,
    totalCount: shortcuts.length,
    takenOverCount,
    shortcuts: shortcuts.map((s) => ({
      path: s.path,
      name: s.name,
      location: s.location || classifyShortcutLocation(s.path),
      takenOver: s.takenOver,
      targetPath: s.targetPath,
    })),
  };
  cachedStatus = { at: now, key: cacheKey, value: status };
  return status;
}

export function enableShortcutTakeover(
  configStore,
  { dataDir = null, prelaunchPath = path.resolve(__dirname, 'prelaunch.mjs'), targetExe = null, searchDirs = null, shortcutPath = null } = {}
) {
  if (process.platform !== 'win32') {
    throw new Error('Shortcut takeover is supported on Windows only');
  }
  const resolvedExe = targetExe || resolveAntigravityExe();
  if (!resolvedExe) {
    throw new Error('Antigravity.exe not found');
  }

  const vbsPath = ensureLaunchAntigravityVbs(dataDir, prelaunchPath);
  const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const discovered = discoverAntigravityShortcuts({ targetExe: resolvedExe, searchDirs });
  const targets = shortcutPath
    ? discovered.filter((sc) => sc.path.toLowerCase() === String(shortcutPath).toLowerCase())
    : discovered;

  if (shortcutPath && targets.length === 0) {
    throw new Error(`Shortcut not found: ${shortcutPath}`);
  }

  const existingEntries = configStore?.data?.shortcutBackup?.entries || {};
  const nextEntries = { ...existingEntries };
  const mutations = [];

  for (const sc of targets) {
    const key = sc.path.toLowerCase();
    let orig = nextEntries[key];
    if (!orig) {
      if (sc.takenOver) {
        const parsed = parseTakenOverFromArgs(sc.arguments);
        orig = {
          path: sc.path,
          targetPath: parsed?.targetPath || resolvedExe,
          arguments: parsed?.arguments || '',
          workingDirectory: sc.workingDirectory || path.dirname(resolvedExe),
          iconLocation: sc.iconLocation || `${resolvedExe},0`,
          windowStyle: sc.windowStyle || 1,
        };
      } else {
        orig = {
          path: sc.path,
          targetPath: sc.targetPath,
          arguments: sc.arguments || '',
          workingDirectory: sc.workingDirectory || path.dirname(sc.targetPath),
          iconLocation: sc.iconLocation && !sc.iconLocation.startsWith(',') ? sc.iconLocation : `${sc.targetPath},0`,
          windowStyle: sc.windowStyle || 1,
        };
      }
      nextEntries[key] = orig;
    }

    const origArgsTrimmed = String(orig.arguments || '').trim();
    const newArgs = `//B //Nologo "${vbsPath}" --agy-target "${orig.targetPath}"${origArgsTrimmed ? ` -- ${origArgsTrimmed}` : ''}`;
    mutations.push({
      path: sc.path,
      targetPath: wscriptExe,
      arguments: newArgs,
      workingDirectory: orig.workingDirectory || path.dirname(orig.targetPath),
      iconLocation: orig.iconLocation && !orig.iconLocation.startsWith(',') ? orig.iconLocation : `${orig.targetPath},0`,
      windowStyle: orig.windowStyle || 1,
    });
  }

  applyShortcutMutations(mutations);
  configStore?.update({
    shortcutBackup: {
      enabled: true,
      vbsPath,
      entries: nextEntries,
    },
  });
  invalidateShortcutStatusCache();
  return getShortcutTakeoverStatus(configStore, { targetExe: resolvedExe, searchDirs, forceRefresh: true });
}

export function restoreShortcutTakeover(configStore, { targetExe = null, searchDirs = null, shortcutPath = null } = {}) {
  if (process.platform !== 'win32') {
    return getShortcutTakeoverStatus(configStore, { targetExe, searchDirs, forceRefresh: true });
  }
  const resolvedExe = targetExe || resolveAntigravityExe();
  const backupEntries = configStore?.data?.shortcutBackup?.entries || {};
  const mutations = [];
  const handled = new Set();

  if (shortcutPath) {
    const targetKey = String(shortcutPath).toLowerCase();
    const orig = backupEntries[targetKey];
    if (orig?.path && fs.existsSync(orig.path)) {
      handled.add(targetKey);
      mutations.push({
        path: orig.path,
        targetPath: orig.targetPath,
        arguments: orig.arguments || '',
        workingDirectory: orig.workingDirectory || path.dirname(orig.targetPath),
        iconLocation: orig.iconLocation || `${orig.targetPath},0`,
        windowStyle: orig.windowStyle || 1,
      });
    } else {
      const discovered = discoverAntigravityShortcuts({ targetExe: resolvedExe, searchDirs });
      const sc = discovered.find((item) => item.path.toLowerCase() === targetKey);
      if (sc?.takenOver) {
        const parsed = parseTakenOverFromArgs(sc.arguments);
        if (parsed?.targetPath) {
          mutations.push({
            path: sc.path,
            targetPath: parsed.targetPath,
            arguments: parsed.arguments || '',
            workingDirectory: sc.workingDirectory || path.dirname(parsed.targetPath),
            iconLocation: sc.iconLocation || `${parsed.targetPath},0`,
            windowStyle: sc.windowStyle || 1,
          });
        }
      }
    }

    applyShortcutMutations(mutations);
    const nextEntries = { ...backupEntries };
    delete nextEntries[targetKey];
    if (Object.keys(nextEntries).length > 0) {
      configStore?.update({
        shortcutBackup: {
          ...(configStore?.data?.shortcutBackup || {}),
          enabled: true,
          entries: nextEntries,
        },
      });
    } else {
      configStore?.update({ shortcutBackup: null });
    }
    invalidateShortcutStatusCache();
    return getShortcutTakeoverStatus(configStore, { targetExe: resolvedExe, searchDirs, forceRefresh: true });
  }

  for (const [key, orig] of Object.entries(backupEntries)) {
    if (!orig?.path || !fs.existsSync(orig.path)) continue;
    handled.add(key.toLowerCase());
    mutations.push({
      path: orig.path,
      targetPath: orig.targetPath,
      arguments: orig.arguments || '',
      workingDirectory: orig.workingDirectory || path.dirname(orig.targetPath),
      iconLocation: orig.iconLocation || `${orig.targetPath},0`,
      windowStyle: orig.windowStyle || 1,
    });
  }

  const discovered = discoverAntigravityShortcuts({ targetExe: resolvedExe, searchDirs });
  for (const sc of discovered) {
    const key = sc.path.toLowerCase();
    if (handled.has(key) || !sc.takenOver) continue;
    const parsed = parseTakenOverFromArgs(sc.arguments);
    if (!parsed?.targetPath) continue;
    mutations.push({
      path: sc.path,
      targetPath: parsed.targetPath,
      arguments: parsed.arguments || '',
      workingDirectory: sc.workingDirectory || path.dirname(parsed.targetPath),
      iconLocation: sc.iconLocation || `${parsed.targetPath},0`,
      windowStyle: sc.windowStyle || 1,
    });
  }

  applyShortcutMutations(mutations);
  configStore?.update({ shortcutBackup: null });
  invalidateShortcutStatusCache();
  return getShortcutTakeoverStatus(configStore, { targetExe: resolvedExe, searchDirs, forceRefresh: true });
}
