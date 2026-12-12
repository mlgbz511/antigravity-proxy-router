// pac-manager.mjs — Generate whitelist-only PAC scripts and manage Windows AutoConfigURL
import { execFileSync } from 'node:child_process';

const REG_INET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const WININET_CSHARP = `
using System;
using System.Runtime.InteropServices;

public static class WinInetPac {
    public const int INTERNET_OPTION_REFRESH = 37;
    public const int INTERNET_OPTION_SETTINGS_CHANGED = 39;
    public const int INTERNET_OPTION_PER_CONNECTION_OPTION = 75;
    public const int INTERNET_PER_CONN_FLAGS = 1;
    public const int INTERNET_PER_CONN_AUTOCONFIG_URL = 4;
    public const int PROXY_TYPE_DIRECT = 0x00000001;
    public const int PROXY_TYPE_AUTO_PROXY_URL = 0x00000004;

    [StructLayout(LayoutKind.Explicit)]
    public struct OptionValue {
        [FieldOffset(0)] public int dwValue;
        [FieldOffset(0)] public IntPtr pszValue;
        [FieldOffset(0)] public long ftValue;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Option {
        public int dwOption;
        public OptionValue Value;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct OptionList {
        public int dwSize;
        public IntPtr pszConnection;
        public int dwOptionCount;
        public int dwOptionError;
        public IntPtr pOptions;
    }

    [DllImport("wininet.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool InternetQueryOptionW(IntPtr hInternet, int dwOption, IntPtr lpBuffer, ref int lpdwBufferLength);

    [DllImport("wininet.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool InternetSetOptionW(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);

    private static int QueryFlags() {
        int optSize = Marshal.SizeOf(typeof(Option));
        int listSize = Marshal.SizeOf(typeof(OptionList));
        IntPtr optPtr = Marshal.AllocHGlobal(optSize);
        IntPtr listPtr = Marshal.AllocHGlobal(listSize);
        try {
            Option opt = new Option();
            opt.dwOption = INTERNET_PER_CONN_FLAGS;
            Marshal.StructureToPtr(opt, optPtr, false);

            OptionList list = new OptionList();
            list.dwSize = listSize;
            list.pszConnection = IntPtr.Zero;
            list.dwOptionCount = 1;
            list.dwOptionError = 0;
            list.pOptions = optPtr;
            Marshal.StructureToPtr(list, listPtr, false);

            int bufLen = listSize;
            if (!InternetQueryOptionW(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, listPtr, ref bufLen)) {
                return PROXY_TYPE_DIRECT;
            }
            Option result = (Option)Marshal.PtrToStructure(optPtr, typeof(Option));
            return result.Value.dwValue;
        } finally {
            Marshal.FreeHGlobal(optPtr);
            Marshal.FreeHGlobal(listPtr);
        }
    }

    public static void SetAutoConfigUrl(string url) {
        int existingFlags = QueryFlags();
        int newFlags = string.IsNullOrEmpty(url)
            ? ((existingFlags & ~PROXY_TYPE_AUTO_PROXY_URL) | PROXY_TYPE_DIRECT)
            : (existingFlags | PROXY_TYPE_DIRECT | PROXY_TYPE_AUTO_PROXY_URL);

        int optSize = Marshal.SizeOf(typeof(Option));
        int listSize = Marshal.SizeOf(typeof(OptionList));
        IntPtr optsPtr = Marshal.AllocHGlobal(optSize * 2);
        IntPtr listPtr = Marshal.AllocHGlobal(listSize);
        IntPtr urlPtr = string.IsNullOrEmpty(url) ? Marshal.StringToHGlobalUni("") : Marshal.StringToHGlobalUni(url);
        try {
            Option optFlags = new Option();
            optFlags.dwOption = INTERNET_PER_CONN_FLAGS;
            optFlags.Value.dwValue = newFlags;

            Option optUrl = new Option();
            optUrl.dwOption = INTERNET_PER_CONN_AUTOCONFIG_URL;
            optUrl.Value.pszValue = urlPtr;

            Marshal.StructureToPtr(optFlags, optsPtr, false);
            Marshal.StructureToPtr(optUrl, IntPtr.Add(optsPtr, optSize), false);

            OptionList list = new OptionList();
            list.dwSize = listSize;
            list.pszConnection = IntPtr.Zero;
            list.dwOptionCount = 2;
            list.dwOptionError = 0;
            list.pOptions = optsPtr;
            Marshal.StructureToPtr(list, listPtr, false);

            if (!InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, listPtr, listSize)) {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_SETTINGS_CHANGED, IntPtr.Zero, 0);
            InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_REFRESH, IntPtr.Zero, 0);
        } finally {
            Marshal.FreeHGlobal(urlPtr);
            Marshal.FreeHGlobal(optsPtr);
            Marshal.FreeHGlobal(listPtr);
        }
    }

    public static void Refresh() {
        InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_SETTINGS_CHANGED, IntPtr.Zero, 0);
        InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_REFRESH, IntPtr.Zero, 0);
    }
}
`;

function runWinInetPs(actionExpr) {
  const script = `Add-Type -TypeDefinition @'\n${WININET_CSHARP}\n'@; ${actionExpr}`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
}

function defaultPacAdapter() {
  return {
    getAutoConfigUrl() {
      if (process.platform !== 'win32') return null;
      try {
        const out = execFileSync('reg.exe', ['query', REG_INET_SETTINGS, '/v', 'AutoConfigURL'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const m = out.match(/AutoConfigURL\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
        return m ? m[1].trim() || null : null;
      } catch {
        return null;
      }
    },
    setAutoConfigUrl(url) {
      if (process.platform !== 'win32') return;
      const escaped = String(url).replace(/'/g, "''");
      runWinInetPs(
        `[WinInetPac]::SetAutoConfigUrl('${escaped}'); ` +
        `Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name 'AutoConfigURL' -Value '${escaped}'`
      );
    },
    clearAutoConfigUrl() {
      if (process.platform !== 'win32') return;
      runWinInetPs(
        `[WinInetPac]::SetAutoConfigUrl($null); ` +
        `Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name 'AutoConfigURL' -ErrorAction SilentlyContinue`
      );
    },
    refreshInternetSettings() {
      if (process.platform !== 'win32') return;
      runWinInetPs('[WinInetPac]::Refresh()');
    },
  };
}

/**
 * Generate a fast, non-blocking whitelist-only PAC script from enabled rules.
 * Never emits dnsResolve/isInNet so Chromium DNS resolution never stalls.
 */
export function generatePacScript(config) {
  if (!config || config.connectionMode === 'disabled') {
    return 'function FindProxyForURL(url, host) {\n  return "DIRECT";\n}\n';
  }

  const listenHost = config.listenHost || '127.0.0.1';
  const listenPort = Number(config.listenPort) || 17890;
  const proxyResult = `PROXY ${listenHost}:${listenPort}; DIRECT`;

  const suffixRules = [];
  const exactRules = [];
  const wildcardRules = [];

  for (const rule of config.rules || []) {
    if (!rule || !rule.enabled) continue;
    const domain = String(rule.domain || '').trim().toLowerCase();
    if (!domain) continue;
    if (rule.type === 'exact') exactRules.push(domain);
    else if (rule.type === 'wildcard') wildcardRules.push(domain);
    else suffixRules.push(domain);
  }

  return [
    'function _isPrivateHost(h) {',
    '  if (!h || isPlainHostName(h) || h === "localhost" || dnsDomainIs(h, ".localhost")) return true;',
    '  if (h.indexOf(":") !== -1) {',
    '    return h === "::1" || h === "::" || h.indexOf("fc") === 0 || h.indexOf("fd") === 0 || h.indexOf("fe80:") === 0;',
    '  }',
    '  var parts = h.split(".");',
    '  if (parts.length === 4) {',
    '    var a = parseInt(parts[0], 10), b = parseInt(parts[1], 10), c = parseInt(parts[2], 10), d = parseInt(parts[3], 10);',
    '    if (!isNaN(a) && !isNaN(b) && !isNaN(c) && !isNaN(d) && a >= 0 && a <= 255 && b >= 0 && b <= 255 && c >= 0 && c <= 255 && d >= 0 && d <= 255) {',
    '      if (a === 127 || a === 10 || a === 0) return true;',
    '      if (a === 192 && b === 168) return true;',
    '      if (a === 169 && b === 254) return true;',
    '      if (a === 172 && b >= 16 && b <= 31) return true;',
    '    }',
    '  }',
    '  return false;',
    '}',
    '',
    'function FindProxyForURL(url, host) {',
    `  var PROXY_RESULT = ${JSON.stringify(proxyResult)};`,
    `  var EXACT_RULES = ${JSON.stringify(exactRules)};`,
    `  var SUFFIX_RULES = ${JSON.stringify(suffixRules)};`,
    `  var WILDCARD_RULES = ${JSON.stringify(wildcardRules)};`,
    '',
    '  var h = String(host || "").toLowerCase().replace(/\\.$/, "");',
    '  if (h.charAt(0) === "[" && h.charAt(h.length - 1) === "]") h = h.slice(1, -1);',
    '  if (_isPrivateHost(h)) return "DIRECT";',
    '',
    '  var i;',
    '  for (i = 0; i < EXACT_RULES.length; i++) {',
    '    if (h === EXACT_RULES[i]) return PROXY_RESULT;',
    '  }',
    '  for (i = 0; i < SUFFIX_RULES.length; i++) {',
    '    var s = SUFFIX_RULES[i];',
    '    if (h === s || dnsDomainIs(h, "." + s)) return PROXY_RESULT;',
    '  }',
    '  for (i = 0; i < WILDCARD_RULES.length; i++) {',
    '    if (shExpMatch(h, WILDCARD_RULES[i])) return PROXY_RESULT;',
    '  }',
    '  return "DIRECT";',
    '}',
    '',
  ].join('\n');
}

export class PacManager {
  #pacAdapter;
  #supported;
  #lastVersion = 0;

  constructor({ pacAdapter } = {}) {
    this.#supported = process.platform === 'win32' || Boolean(pacAdapter);
    this.#pacAdapter = pacAdapter || defaultPacAdapter();
  }

  getExpectedUrl(controlHost = '127.0.0.1', controlPort = 17891) {
    return `http://${controlHost}:${controlPort}/proxy.pac`;
  }

  #isManagedUrl(url, controlHost = '127.0.0.1', controlPort = 17891) {
    if (!url) return false;
    const base = this.getExpectedUrl(controlHost, controlPort);
    return url === base || url.startsWith(`${base}?`);
  }

  #nextVersionedUrl(controlHost = '127.0.0.1', controlPort = 17891) {
    const base = this.getExpectedUrl(controlHost, controlPort);
    this.#lastVersion = Math.max(Date.now(), this.#lastVersion + 1);
    return `${base}?v=${this.#lastVersion}`;
  }

  getStatus(controlHost = '127.0.0.1', controlPort = 17891, configStore = null) {
    const expectedUrl = this.getExpectedUrl(controlHost, controlPort);
    const currentUrl = this.#supported ? (this.#pacAdapter.getAutoConfigUrl() ?? null) : null;
    return {
      supported: this.#supported,
      expectedUrl,
      currentUrl,
      enabled: this.#isManagedUrl(currentUrl, controlHost, controlPort),
      hasBackup: Boolean(configStore?.data?.pacBackup),
    };
  }

  enableTakeover(controlHost = '127.0.0.1', controlPort = 17891, configStore) {
    const cur = this.#pacAdapter.getAutoConfigUrl() ?? null;

    if (configStore && !configStore.data.pacBackup) {
      configStore.update({
        pacBackup: {
          existed: Boolean(cur),
          url: cur || null,
        },
      });
    }

    this.#pacAdapter.setAutoConfigUrl(this.#nextVersionedUrl(controlHost, controlPort));
    return this.getStatus(controlHost, controlPort, configStore);
  }

  restoreTakeover(controlHost = '127.0.0.1', controlPort = 17891, configStore) {
    const backup = configStore?.data?.pacBackup;

    if (backup) {
      if (backup.existed && backup.url) {
        this.#pacAdapter.setAutoConfigUrl(backup.url);
      } else {
        this.#pacAdapter.clearAutoConfigUrl();
      }
      configStore.update({ pacBackup: null });
    } else if (this.#isManagedUrl(this.#pacAdapter.getAutoConfigUrl(), controlHost, controlPort)) {
      this.#pacAdapter.clearAutoConfigUrl();
    }

    return this.getStatus(controlHost, controlPort, configStore);
  }

  notifyChangedIfActive(controlHost = '127.0.0.1', controlPort = 17891) {
    if (!this.#supported) return;
    try {
      const cur = this.#pacAdapter.getAutoConfigUrl();
      if (this.#isManagedUrl(cur, controlHost, controlPort)) {
        // Bump ?v= query param so Chromium's ProxyConfigServiceWin re-fetches PAC immediately
        this.#pacAdapter.setAutoConfigUrl(this.#nextVersionedUrl(controlHost, controlPort));
      }
    } catch {
      // Best-effort refresh; never fail rule/config updates
    }
  }
}
