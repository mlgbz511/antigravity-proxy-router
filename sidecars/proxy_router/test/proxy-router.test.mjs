// proxy-router.test.mjs — Comprehensive tests for antigravity-proxy-router
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ConfigStore } from '../src/config-store.mjs';
import { isPrivateOrLoopback, matchDomain, resolveRoute, stripPort } from '../src/matcher.mjs';
import { connectDirect, connectViaSocks5, connectViaHttpProxy, probeUpstream } from '../src/upstream-client.mjs';
import { HealthMonitor } from '../src/health-monitor.mjs';
import { ProxyServer } from '../src/proxy-server.mjs';
import { SettingsManager, parseJsonc } from '../src/settings-manager.mjs';
import { DaemonManager, parseStartupApprovedHex, isStartupApprovedDisabledHex, parseTaskQuery } from '../src/daemon-manager.mjs';
import {
  parseShortcutArgs,
  classifyShortcutLocation,
  discoverAntigravityShortcuts,
  getShortcutTakeoverStatus,
  enableShortcutTakeover,
  restoreShortcutTakeover,
} from '../src/shortcut-manager.mjs';
import { createApp } from '../src/main.mjs';
import { getDllStatus, enableDllPatch, disableDllPatch } from '../src/dll-patch-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONSOLE_HTML_PATH = path.resolve(__dirname, '../src/console.html');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apr-test-'));
}

/** Local TCP echo server for verifying real end-to-end tunnel traffic */
function startEchoServer() {
  const srv = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.on('data', (chunk) => sock.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
  });
}

/** Minimal mock SOCKS5 server forwarding all domain CONNECT requests to a specified local echo port (records requested host!) */
function startMockSocks5Server({ redirectPort, onConnectHost } = {}) {
  const seenHosts = [];
  const srv = net.createServer((clientSock) => {
    clientSock.on('error', () => {});
    let step = 'greeting';
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (step === 'greeting') {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        buf = buf.slice(2 + nmethods);
        step = 'request';
        clientSock.write(Buffer.from([0x05, 0x00]));
      }
      if (step === 'request') {
        if (buf.length < 5) return;
        const atyp = buf[3];
        let host = '';
        let end = 4;
        if (atyp === 0x03) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.slice(5, 5 + len).toString('utf8');
          end = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          end = 8;
        }
        const port = buf.readUInt16BE(end);
        const rem = buf.slice(end + 2);
        seenHosts.push({ host, port });
        onConnectHost?.(host, port);

        clientSock.removeListener('data', onData);
        const targetPort = redirectPort || port;
        const targetHost = redirectPort ? '127.0.0.1' : host;
        const up = net.connect(targetPort, targetHost, () => {
          clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rem.length) up.write(rem);
          clientSock.pipe(up);
          up.pipe(clientSock);
        });
        up.on('error', () => clientSock.destroy());
        clientSock.on('close', () => up.destroy());
      }
    };
    clientSock.on('data', onData);
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, seenHosts }));
  });
}

/** Minimal mock HTTP CONNECT & HTTP forwarding proxy server */
function startMockHttpProxyServer({ redirectPort } = {}) {
  const seenRequests = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url);
    seenRequests.push({ method: req.method, host: u.hostname, port: u.port });
    const out = http.request({
      host: '127.0.0.1',
      port: redirectPort || u.port,
      path: u.pathname + u.search,
      method: req.method,
      headers: req.headers,
    }, (outRes) => {
      res.writeHead(outRes.statusCode, outRes.headers);
      outRes.pipe(res);
    });
    req.pipe(out);
  });
  srv.on('connect', (req, clientSock, head) => {
    const [host, portStr] = req.url.split(':');
    const port = parseInt(portStr, 10) || 443;
    seenRequests.push({ method: 'CONNECT', host, port });
    const up = net.connect(redirectPort || port, '127.0.0.1', () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      clientSock.pipe(up);
      up.pipe(clientSock);
    });
    up.on('error', () => clientSock.destroy());
    clientSock.on('close', () => up.destroy());
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port, seenRequests }));
  });
}

// =========================================================================
// 1. Matcher & ConfigStore tests
// =========================================================================
test('matcher: 14 preset rules, suffix/exact/wildcard, loopback, global, and Geo-Guard', () => {
  const dir = makeTmpDir();
  try {
    const store = new ConfigStore(dir);
    assert.equal(store.data.rules.length, 20);
    assert.equal(store.data.connectionMode, 'custom');
    assert.equal(store.data.routingMode, 'rule');

    const cfg = store.data;
    // Preset domains hit PRIMARY (including Antigravity 2.x hub/telemetry domains)
    for (const d of [
      'accounts.google.com',
      'generativelanguage.googleapis.com:443',
      'daily-cloudcode-pa.googleapis.com',
      'cloudcode-pa.googleapis.com',
      'aicode.googleapis.com',
      'future-api.googleapis.com',
      'open-vsx.org',
      'antigravity.dev',
      'sub.antigravity.com',
      'ANTIGRAVITY-UNLEASH.GOOG',
      'antigravity-hub-auto-updater-974169037036.us-central1.run.app',
      'play.googleapis.com',
      'jetski-webchannel.googleapis.com',
      'antigravity.google',
    ]) {
      const res = resolveRoute(d, cfg, false);
      assert.equal(res.action, 'PRIMARY', `Expected ${d} -> PRIMARY`);
      assert.equal(res.isNewDomain, false);
    }

    // Unlisted domain marks isNewDomain
    const unknown = resolveRoute('unlisted-example.org:443', cfg, false);
    assert.equal(unknown.action, 'DIRECT');
    assert.equal(unknown.isNewDomain, true);

    // Private / loopback always DIRECT even in global mode or geoBlocked
    cfg.routingMode = 'global';
    cfg.options.strictGeoGuard = true;
    for (const priv of ['127.0.0.1:52386', 'localhost', '[::1]:8080', '192.168.1.10', '10.0.0.5', '172.16.5.4']) {
      assert.equal(isPrivateOrLoopback(stripPort(priv)), true, `Expected ${priv} private`);
      assert.equal(resolveRoute(priv, cfg, true).action, 'DIRECT', `Expected ${priv} DIRECT even when geoBlocked`);
    }

    // Geo-Guard blocks external host when strictGeoGuard=true & geoBlocked=true
    assert.equal(resolveRoute('generativelanguage.googleapis.com', cfg, true).action, 'BLOCKED');

    // Wildcard rule
    assert.equal(matchDomain('foo.run.app', { domain: '*.run.app', type: 'wildcard', enabled: true }), true);
    assert.equal(matchDomain('run.app', { domain: '*.run.app', type: 'wildcard', enabled: true }), false);
    assert.equal(matchDomain('sub.example.com', { domain: 'example.com', type: 'exact', enabled: true }), false);

    // Disabled mode forces DIRECT
    cfg.connectionMode = 'disabled';
    assert.equal(resolveRoute('accounts.google.com', cfg, true).action, 'DIRECT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 2. Upstream client tests (DIRECT, SOCKS5, HTTP CONNECT, probeUpstream)
// =========================================================================
test('upstream-client: direct, socks5, http connect, and probeUpstream', async () => {
  const echo = await startEchoServer();
  const socks5 = await startMockSocks5Server({ redirectPort: echo.port });
  const httpProxy = await startMockHttpProxyServer({ redirectPort: echo.port });

  try {
    // Direct
    const s1 = await connectDirect('127.0.0.1', echo.port);
    const r1 = await new Promise((res) => {
      s1.once('data', (d) => res(d.toString()));
      s1.write('ping1');
    });
    assert.equal(r1, 'ECHO:ping1');
    s1.destroy();

    // SOCKS5
    const s2 = await connectViaSocks5({ protocol: 'socks5', host: '127.0.0.1', port: socks5.port }, 'accounts.google.com', 443);
    const r2 = await new Promise((res) => {
      s2.once('data', (d) => res(d.toString()));
      s2.write('ping2');
    });
    assert.equal(r2, 'ECHO:ping2');
    assert.equal(socks5.seenHosts[0].host, 'accounts.google.com');
    s2.destroy();

    // HTTP CONNECT
    const s3 = await connectViaHttpProxy({ protocol: 'http', host: '127.0.0.1', port: httpProxy.port }, 'antigravity.dev', 443);
    const r3 = await new Promise((res) => {
      s3.once('data', (d) => res(d.toString()));
      s3.write('ping3');
    });
    assert.equal(r3, 'ECHO:ping3');
    assert.equal(httpProxy.seenRequests[0].host, 'antigravity.dev');
    s3.destroy();

    // probeUpstream
    const probeOk = await probeUpstream({ protocol: 'socks5', host: '127.0.0.1', port: socks5.port }, 'daily-cloudcode-pa.googleapis.com', 443);
    assert.equal(probeOk.ok, true);
    assert.equal(typeof probeOk.latencyMs, 'number');
  } finally {
    echo.server.close();
    socks5.server.close();
    httpProxy.server.close();
  }
});

// =========================================================================
// 3. HealthMonitor & Geo-Guard whitelist/blacklist + auto-switch tests
// =========================================================================
test('health-monitor: whitelist default, blacklist switch, auto-switch, speedtest, and migration', async () => {
  const dir = makeTmpDir();
  try {
    // Verify legacy ['CN'] migration upgrades blockedCountries & sets whitelist default
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      version: 1,
      options: { strictGeoGuard: true, blockedCountries: ['CN'] },
      proxies: [{ id: 'p-cn', label: 'Legacy', protocol: 'socks5', host: '127.0.0.1', port: 10808, enabled: true }],
      activeProxyId: 'p-cn',
    }), 'utf8');

    const store = new ConfigStore(dir);
    assert.equal(store.data.options.geoPolicyMode, 'whitelist');
    assert.ok(store.data.options.allowedCountries.includes('US'));
    assert.ok(store.data.options.blockedCountries.includes('HK'));
    assert.ok(store.data.options.blockedCountries.includes('RU'));

    const p1 = store.data.proxies[0];
    p1.label = 'FR Proxy';
    const p2 = {
      id: 'proxy-us-2',
      label: 'US Proxy',
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 10809,
      enabled: true,
    };
    store.data.proxies.push(p2);
    store.data.options.strictGeoGuard = true;
    store.data.options.autoSwitch = true;
    store.save();

    let p2Country = 'US';
    const hm = new HealthMonitor(store, {
      geoLookupFn: async (proxy) => {
        if (proxy.id === p1.id) return { ok: true, latencyMs: 65, country: 'FR', exitIp: '1.2.3.4' };
        return { ok: true, latencyMs: 72, country: p2Country, exitIp: '8.8.8.8' };
      },
      google204Fn: async () => ({ ok: true, latencyMs: 68, statusCode: 204 }),
      speedTestFn: async () => ({ ok: true, downloadMbps: 88.5, uploadMbps: 24.1, error: null }),
    });

    await hm.checkAll({ forceAll: true });
    // In whitelist mode (default US, JP, SG...), FR is blocked even though it's not CN!
    assert.equal(hm.getStatus(p1.id).status, 'geo_blocked');
    assert.equal(hm.getStatus(p2.id).status, 'connected');
    assert.equal(hm.getStatus(p2.id).google204Ok, true);
    assert.equal(store.data.activeProxyId, p2.id);
    assert.equal(hm.isBlocked(), false);

    // Switch to blacklist mode -> FR becomes allowed, while HK/CN remain blocked
    store.updateOptions({ geoPolicyMode: 'blacklist' });
    hm.reconcileCountries();
    assert.equal(hm.getStatus(p1.id).status, 'connected');

    p2Country = 'HK';
    await hm.checkAll({ forceAll: true });
    assert.equal(hm.getStatus(p2.id).status, 'geo_blocked');

    // Speedtest updates proxy record
    const stAfterSpeed = await hm.runSpeedTest(p1);
    assert.equal(stAfterSpeed.downloadMbps, 88.5);
    assert.equal(stAfterSpeed.uploadMbps, 24.1);

    // Transient GeoIP failure grace: if GeoIP fails once while Google 204 still succeeds
    // for a recently verified compliant proxy, keep connected instead of false-positive 503.
    let failGeo = false;
    const hmGrace = new HealthMonitor(store, {
      geoLookupFn: async () => (failGeo
        ? { ok: false, latencyMs: null, country: null, exitIp: null, error: 'certificate has expired' }
        : { ok: true, latencyMs: 70, country: 'US', exitIp: '8.8.4.4' }),
      google204Fn: async () => ({ ok: true, latencyMs: 65, statusCode: 204 }),
    });
    store.updateOptions({ geoPolicyMode: 'whitelist', strictGeoGuard: true });
    store.update({ activeProxyId: p2.id });
    await hmGrace.checkProxy(p2);
    assert.equal(hmGrace.getStatus(p2.id).status, 'connected');
    failGeo = true;
    const graceRec = await hmGrace.checkProxy(p2);
    assert.equal(graceRec.status, 'connected');
    assert.equal(graceRec.country, 'US');
    assert.equal(hmGrace.isBlocked(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. ProxyServer E2E: HTTP CONNECT, SOCKS5 inbound, plain HTTP, Geo-Guard 503
// =========================================================================
test('proxy-server E2E: CONNECT, SOCKS5 inbound, Geo-Guard 503 block, and new domain capture', async () => {
  const dir = makeTmpDir();
  const echo = await startEchoServer();
  const mockSocks = await startMockSocks5Server({ redirectPort: echo.port });

  let blockedByGeo = false;
  let proxyServer;
  try {
    const store = new ConfigStore(dir);
    store.data.proxies[0].protocol = 'socks5';
    store.data.proxies[0].host = '127.0.0.1';
    store.data.proxies[0].port = mockSocks.port;
    store.data.options.strictGeoGuard = true;
    store.save();

    const fakeHm = {
      isBlocked: () => blockedByGeo,
      getStatus: () => ({ status: blockedByGeo ? 'geo_blocked' : 'connected' }),
    };

    proxyServer = new ProxyServer(store, fakeHm);
    const addr = await proxyServer.listen(0, '127.0.0.1');
    const gwPort = addr.port;

    // 4a. HTTP CONNECT to a preset domain (accounts.google.com) -> routed via mockSocks -> echo
    const resA = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
      });
      sock.once('error', reject);
      let stage = 'headers';
      let buf = '';
      sock.on('data', (chunk) => {
        if (stage === 'headers') {
          buf += chunk.toString();
          if (buf.includes('\r\n\r\n')) {
            assert.match(buf, /^HTTP\/1\.1 200/);
            stage = 'tunnel';
            sock.write('hello-grpc');
          }
        } else {
          sock.destroy();
          resolve(chunk.toString());
        }
      });
    });
    assert.equal(resA, 'ECHO:hello-grpc');
    assert.equal(mockSocks.seenHosts.at(-1).host, 'accounts.google.com');

    // 4b. SOCKS5 inbound to daily-cloudcode-pa.googleapis.com -> routed via mockSocks -> echo
    const resB = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(Buffer.from([0x05, 0x01, 0x00]));
      });
      sock.once('error', reject);
      let phase = 'greet';
      sock.on('data', (chunk) => {
        if (phase === 'greet') {
          assert.deepEqual(chunk.slice(0, 2), Buffer.from([0x05, 0x00]));
          phase = 'connect';
          const domain = Buffer.from('daily-cloudcode-pa.googleapis.com');
          const req = Buffer.alloc(7 + domain.length);
          req[0] = 0x05; req[1] = 0x01; req[2] = 0x00; req[3] = 0x03;
          req[4] = domain.length;
          domain.copy(req, 5);
          req.writeUInt16BE(443, 5 + domain.length);
          sock.write(req);
        } else if (phase === 'connect') {
          assert.equal(chunk[1], 0x00);
          phase = 'data';
          sock.write('hello-socks5');
        } else {
          sock.destroy();
          resolve(chunk.toString());
        }
      });
    });
    assert.equal(resB, 'ECHO:hello-socks5');
    assert.equal(mockSocks.seenHosts.at(-1).host, 'daily-cloudcode-pa.googleapis.com');

    // 4c. Direct local unlisted host -> sets isNewDomain=true in logs
    const resDirect = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`);
      });
      sock.once('error', reject);
      let stage = 'headers';
      let buf = '';
      sock.on('data', (chunk) => {
        if (stage === 'headers') {
          buf += chunk.toString();
          if (buf.includes('\r\n\r\n')) { stage = 'data'; sock.write('local-ok'); }
        } else {
          sock.destroy();
          resolve(chunk.toString());
        }
      });
    });
    assert.equal(resDirect, 'ECHO:local-ok');

    // 4d. Geo-Guard BLOCKED -> returns 503 and does NOT hit mockSocks
    blockedByGeo = true;
    const countBeforeBlock = mockSocks.seenHosts.length;
    const resBlocked = await new Promise((resolve, reject) => {
      const sock = net.connect(gwPort, '127.0.0.1', () => {
        sock.write('CONNECT accounts.google.com:443 HTTP/1.1\r\nHost: accounts.google.com:443\r\n\r\n');
      });
      sock.once('error', reject);
      let out = '';
      sock.on('data', (c) => { out += c.toString(); });
      sock.on('end', () => resolve(out));
    });
    assert.match(resBlocked, /^HTTP\/1\.1 503 Service Unavailable/);
    assert.match(resBlocked, /Blocked by Geo-Guard/);
    assert.equal(mockSocks.seenHosts.length, countBeforeBlock);
    assert.equal(proxyServer.getLogs()[0].route, 'BLOCKED');

    // 4e. Verify real-time byte counters recorded TX & RX traffic
    const stats = proxyServer.getTrafficStats();
    assert.ok(stats.totalUpBytes > 0, 'Expected totalUpBytes > 0');
    assert.ok(stats.totalDownBytes > 0, 'Expected totalDownBytes > 0');
  } finally {
    await proxyServer?.close();
    echo.server.close();
    mockSocks.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. SettingsManager tests (JSONC, settings takeover/restore, env takeover)
// =========================================================================
test('settings-manager: JSONC parsing, takeover/restore with & without existing proxy, env takeover', () => {
  const dir = makeTmpDir();
  const settingsPath = path.join(dir, 'settings.json');
  const fakeEnv = new Map([['NO_PROXY', 'internal.corp']]);
  const envAdapter = {
    get: (k) => fakeEnv.get(k) ?? null,
    set: (k, v) => (v === null ? fakeEnv.delete(k) : fakeEnv.set(k, v)),
  };

  try {
    // Write JSONC with comments, URL string containing //, and trailing comma
    fs.writeFileSync(settingsPath, `{
      // User existing comment
      "editor.fontSize": 14,
      "http.proxy": "http://127.0.0.1:7890", // old proxy
      "custom.url": "https://example.com/a//b",
    }`, 'utf8');

    const parsed = parseJsonc(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed['custom.url'], 'https://example.com/a//b');
    assert.equal(parsed['http.proxy'], 'http://127.0.0.1:7890');

    const store = new ConfigStore(dir);
    const sm = new SettingsManager({ settingsPath, envAdapter });

    // Enable takeover
    const st1 = sm.enableTakeover('127.0.0.1', 17890, store);
    assert.equal(st1.settingsTakenOver, true);
    assert.equal(st1.currentHttpProxy, 'http://127.0.0.1:17890');
    assert.equal(store.data.settingsBackup.httpProxy, 'http://127.0.0.1:7890');

    // Enabling twice must NOT overwrite original backup
    sm.enableTakeover('127.0.0.1', 17890, store);
    assert.equal(store.data.settingsBackup.httpProxy, 'http://127.0.0.1:7890');

    // Restore original
    const st2 = sm.restoreTakeover('127.0.0.1', 17890, store);
    assert.equal(st2.settingsTakenOver, false);
    assert.equal(st2.currentHttpProxy, 'http://127.0.0.1:7890');

    // Case 2: file without http.proxy restores cleanly by removing key
    fs.writeFileSync(settingsPath, JSON.stringify({ 'editor.tabSize': 2 }), 'utf8');
    sm.enableTakeover('127.0.0.1', 17890, store);
    assert.equal(sm.getTakeoverStatus('127.0.0.1', 17890, store).settingsTakenOver, true);
    const st3 = sm.restoreTakeover('127.0.0.1', 17890, store);
    assert.equal(st3.currentHttpProxy, null);

    // Env takeover + restore preserves NO_PROXY original values
    const e1 = sm.enableEnvTakeover('127.0.0.1', 17890, store);
    assert.equal(e1.envTakenOver, true);
    assert.equal(fakeEnv.get('HTTPS_PROXY'), 'http://127.0.0.1:17890');
    assert.match(fakeEnv.get('NO_PROXY'), /internal\.corp/);
    assert.match(fakeEnv.get('NO_PROXY'), /127\.0\.0\.1/);

    const e2 = sm.restoreEnvTakeover('127.0.0.1', 17890, store);
    assert.equal(e2.envTakenOver, false);
    assert.equal(fakeEnv.get('HTTPS_PROXY'), undefined);
    assert.equal(fakeEnv.get('NO_PROXY'), 'internal.corp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 7. DaemonManager autostart & Sidecar -> Daemon Bridge tests
// =========================================================================
test('daemon-manager autostart & sidecar-to-daemon HTTP bridge', async () => {
  const dir = makeTmpDir();
  const dirBridge = makeTmpDir();
  const fakeEnv = new Map();
  const envAdapter = {
    get: (k) => fakeEnv.get(k) ?? null,
    set: (k, v) => (v === null ? fakeEnv.delete(k) : fakeEnv.set(k, v)),
  };
  let runEntry = null;
  const registryAdapter = {
    getRunEntry: () => runEntry,
    setRunEntry: (v) => { runEntry = v; },
    deleteRunEntry: () => { runEntry = null; },
  };

  // Pick a free controlPort cleanly
  const probeSrv = net.createServer();
  await new Promise(r => probeSrv.listen(0, '127.0.0.1', r));
  const controlPort = probeSrv.address().port;
  await new Promise(r => probeSrv.close(r));

  const daemonApp = createApp({
    dataDir: dir,
    settingsPath: path.join(dir, 'settings.json'),
    envAdapter,
    registryAdapter,
    geoLookupFn: async () => ({ ok: true, latencyMs: 55, country: 'JP', exitIp: '2.2.2.2' }),
    google204Fn: async () => ({ ok: true, latencyMs: 51, statusCode: 204 }),
    isDaemonProcess: true,
    controlPort,
  });

  const sidecarApp = createApp({
    dataDir: dirBridge,
    settingsPath: path.join(dirBridge, 'settings.json'),
    envAdapter,
    registryAdapter,
    geoLookupFn: async () => ({ ok: true, latencyMs: 999, country: 'US', exitIp: '9.9.9.9' }),
    google204Fn: async () => ({ ok: true, latencyMs: 999, statusCode: 204 }),
    isDaemonProcess: false,
    controlPort,
  });

  try {
    await daemonApp.start({ proxyPort: 0 });
    await new Promise(r => setTimeout(r, 40));

    // Sidecar starts with allowBridge:true -> should NOT open its own proxy, should bridge to daemonApp
    const sStart = await sidecarApp.start({ webPort: 0, allowBridge: true });
    assert.equal(sStart.bridged, true);
    assert.equal(sidecarApp.proxyServer.isListening, false);

    // Sidecar /api/status must reflect daemon's JP exit country (NOT sidecar's fake US)
    const bridgedRes = await fetch(`http://127.0.0.1:${sStart.webAddr.port}/api/status`);
    assert.equal(bridgedRes.status, 200);
    const bridgedStatus = await bridgedRes.json();
    assert.equal(bridgedStatus.activeCountry, 'JP');
    assert.equal(bridgedStatus.daemon.running, true);
    assert.equal(bridgedStatus.hostEnv.reportedBySidecar, true);
    assert.equal(typeof bridgedStatus.hostEnv.effective, 'boolean');

    // Sidecar /api/identity still identifies itself as bridge
    const idRes = await fetch(`http://127.0.0.1:${sStart.webAddr.port}/api/identity`);
    const idData = await idRes.json();
    assert.equal(idData.mode, 'bridge');

    // Autostart toggle & safety env restore on stopDaemon
    const dm = daemonApp.daemonManager;
    assert.equal(dm.setAutostart(true), true);
    assert.match(runEntry, /start-hidden\.vbs/);
    assert.equal(dm.setAutostart(false), false);

    daemonApp.settingsManager.enableEnvTakeover('127.0.0.1', daemonApp.configStore.data.listenPort, daemonApp.configStore);
    assert.ok(fakeEnv.get('HTTPS_PROXY'));
    await dm.stopDaemon({ settingsManager: daemonApp.settingsManager, configStore: daemonApp.configStore });
    assert.equal(fakeEnv.get('HTTPS_PROXY'), undefined, 'stopDaemon must restore HTTPS_PROXY automatically');

    // Duplicate --daemon launch exits immediately as alreadyRunning
    const dupDaemon = createApp({
      dataDir: dir,
      settingsPath: path.join(dir, 'settings.json'),
      envAdapter,
      registryAdapter,
      geoLookupFn: async () => ({ ok: true, latencyMs: 55, country: 'JP', exitIp: '2.2.2.2' }),
      google204Fn: async () => ({ ok: true, latencyMs: 51, statusCode: 204 }),
      isDaemonProcess: true,
      controlPort,
    });
    const dupRes = await dupDaemon.start({ proxyPort: 0 });
    assert.equal(dupRes.alreadyRunning, true);
  } finally {
    await sidecarApp.stop();
    await daemonApp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dirBridge, { recursive: true, force: true });
  }
});

// =========================================================================
// 6. Main App HTTP API & Static UI Layout Probes
// =========================================================================
test('main REST API lifecycle and console.html static probes', async () => {
  const dir = makeTmpDir();
  const settingsPath = path.join(dir, 'settings.json');
  const fakeEnv = new Map();
  const app = createApp({
    dataDir: dir,
    settingsPath,
    envAdapter: {
      get: (k) => fakeEnv.get(k) ?? null,
      set: (k, v) => (v === null ? fakeEnv.delete(k) : fakeEnv.set(k, v)),
    },
    registryAdapter: { getRunEntry: () => null, setRunEntry: () => {}, deleteRunEntry: () => {} },
    geoLookupFn: async () => ({ ok: true, latencyMs: 68, country: 'US', exitIp: '9.9.9.9' }),
    google204Fn: async () => ({ ok: true, latencyMs: 64, statusCode: 204 }),
    speedTestFn: async () => ({ ok: true, downloadMbps: 120.5, uploadMbps: 34.2, error: null }),
  });

  try {
    const { webAddr } = await app.start({ proxyPort: 0, webPort: 0 });
    const base = `http://127.0.0.1:${webAddr.port}`;

    // No wait needed: initial probe settles before proxyServer starts listening
    const stRes = await fetch(`${base}/api/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.gateway.listening, true);
    assert.equal(st.activeCountry, 'US');
    assert.equal(st.geoBlocked, false);
    assert.ok(st.traffic && typeof st.traffic.uploadBps === 'number');

    // Speedtest API
    const spRes = await fetch(`${base}/api/proxies/speedtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(spRes.status, 200);
    const spData = await spRes.json();
    const activeHealth = spData.health[spData.config.activeProxyId];
    assert.equal(activeHealth.downloadMbps, 120.5);
    assert.equal(activeHealth.uploadMbps, 34.2);

    // Bulk add rules
    const bulkRes = await fetch(`${base}/api/rules/bulk-add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'custom-one.example\ncustom-two.example' }),
    });
    const bulkData = await bulkRes.json();
    assert.equal(bulkData.added, 2);

    // Probe domain API
    const probeRes = await fetch(`${base}/api/test-domain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'custom-one.example' }),
    });
    const probeData = await probeRes.json();
    assert.equal(probeData.action, 'PRIMARY');

    // Verify HTML endpoint
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Proxy Router/);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Static UI probes (Zero deps + 4 Tabs + Rule 09 Single Scrollport Law)
  const uiHtml = fs.readFileSync(CONSOLE_HTML_PATH, 'utf8');
  assert.ok(!/<script[^>]+src=/i.test(uiHtml), 'console.html must not contain external <script src=...>');
  assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(uiHtml), 'console.html must not contain external stylesheet links');
  assert.ok(uiHtml.includes('max-height: calc(100vh - var(--chrome-height))'), 'Scroll host must respect chrome height budget');
  assert.ok(/--scrollbar-size\s*:/.test(uiHtml), 'Scrollbar size must use --scrollbar-size token');
  assert.ok(uiHtml.includes('--container-max'), 'Must define responsive desktop --container-max token');
  assert.ok(uiHtml.includes('@media (min-width: 840px)'), 'Must adapt layout for wide desktop browser windows');
  assert.ok(!uiHtml.includes('系统代理'), 'Must not expose Windows system proxy UI');
  assert.ok(uiHtml.includes('id="toggle-log-dedup-btn"'), 'Must expose log deduplication toggle');
  for (const cat of ['all', 'proxy', 'direct', 'error', 'new']) {
    assert.ok(uiHtml.includes(`data-log-cat="${cat}"`), `Missing log category ${cat}`);
  }
  for (const tabId of ['proxies', 'guard', 'rules', 'logs']) {
    assert.ok(uiHtml.includes(`data-tab="${tabId}"`), `Missing tab ${tabId}`);
  }
});


// =========================================================================
// 7. Regression tests for H9-H14 (Concurrency, Corrupt Guard, Wildcard, Close, CSRF, HealthMonitor)
// =========================================================================
test('H9 & H10: ConfigStore cross-process safe atomic writes and corrupt JSON non-destructive backup', async () => {
  const dir = makeTmpDir();
  try {
    // H9: sequential + 4 concurrent Node child processes x 10 updates leave zero .tmp/.lock files and zero EPERM crashes
    const store = new ConfigStore(dir);
    for (let i = 0; i < 8; i++) {
      store.update({ routingMode: i % 2 === 0 ? 'rule' : 'global' });
    }
    const configStoreUrl = pathToFileURL(path.resolve(__dirname, '../src/config-store.mjs')).href;
    const workerScript = `
      import { ConfigStore } from ${JSON.stringify(configStoreUrl)};
      const dir = process.argv[1];
      const store = new ConfigStore(dir);
      for (let i = 0; i < 10; i++) {
        store.update({ routingMode: i % 2 === 0 ? 'rule' : 'global' });
      }
    `;
    const runChild = () => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', workerScript, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
      let errOut = '';
      p.stderr.on('data', (d) => { errOut += d.toString(); });
      p.on('exit', (code) => resolve({ code, errOut }));
      p.on('error', reject);
    });
    const results = await Promise.all([runChild(), runChild(), runChild(), runChild()]);
    for (const res of results) {
      assert.equal(res.code, 0, `Concurrent ConfigStore child failed: ${res.errOut}`);
    }
    const finalParsed = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.ok(Array.isArray(finalParsed.rules));
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.deepEqual(leftovers, []);

    // H10: corrupt config.json is backed up to .corrupt-* and NEVER overwritten with defaults
    const dir2 = makeTmpDir();
    try {
      const cfgPath = path.join(dir2, 'config.json');
      const broken = '{broken json!!!';
      fs.writeFileSync(cfgPath, broken, 'utf8');
      const corruptStore = new ConfigStore(dir2);
      assert.ok(corruptStore.loadError, 'Expected loadError to be recorded');
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), broken, 'Corrupt config.json must NOT be overwritten');
      const backups = fs.readdirSync(dir2).filter((f) => f.startsWith('config.json.corrupt-'));
      assert.equal(backups.length, 1, 'Expected one .corrupt-* backup file');
      assert.ok(corruptStore.data.rules.length > 0, 'In-memory fallback should still provide usable defaults');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H11: wildcard matcher handles metacharacters and adversarial multi-star patterns in linear time', () => {
  assert.equal(matchDomain('example.com', { domain: '[a(b+^$|\\', type: 'wildcard', enabled: true }), false);
  assert.equal(matchDomain('a.b.com', { domain: 'a.*.com', type: 'wildcard', enabled: true }), true);
  assert.equal(matchDomain('a+b.com', { domain: 'a+b.com', type: 'wildcard', enabled: true }), true);
  assert.equal(matchDomain('axb.com', { domain: 'a+b.com', type: 'wildcard', enabled: true }), false);
  assert.equal(matchDomain('xay.com', { domain: 'x?y.com', type: 'wildcard', enabled: true }), true);
  assert.equal(matchDomain('xy.com', { domain: 'x?y.com', type: 'wildcard', enabled: true }), false);

  const t0 = Date.now();
  const res = matchDomain('a'.repeat(64) + 'c', {
    domain: '*a*a*a*a*a*a*a*a*a*a*b',
    type: 'wildcard',
    enabled: true,
  });
  const elapsed = Date.now() - t0;
  assert.equal(res, false);
  assert.ok(elapsed < 50, `Expected linear wildcard < 50ms, got ${elapsed}ms`);
});

test('H12: ProxyServer.close() destroys active tunnels and resolves in < 1s', async () => {
  const dir = makeTmpDir();
  const echo = await startEchoServer();
  const store = new ConfigStore(dir);
  store.data.connectionMode = 'disabled';
  const hm = new HealthMonitor(store, {
    geoLookupFn: async () => ({ ok: true, latencyMs: 10, country: 'US', exitIp: '1.1.1.1' }),
    google204Fn: async () => ({ ok: true, latencyMs: 10, statusCode: 204 }),
  });
  const proxy = new ProxyServer(store, hm);

  let clientSock = null;
  try {
    const addr = await proxy.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      clientSock = net.connect(addr.port, '127.0.0.1', () => {
        clientSock.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`);
      });
      clientSock.once('data', (buf) => {
        assert.match(buf.toString('utf8'), /200 Connection Established/);
        resolve();
      });
      clientSock.once('error', reject);
    });
    assert.equal(proxy.getActiveConnections().length, 1);

    const t0 = Date.now();
    await proxy.close();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `Expected close() < 1000ms, got ${elapsed}ms`);
    assert.equal(proxy.getActiveConnections().length, 0);
  } finally {
    if (clientSock && !clientSock.destroyed) clientSock.destroy();
    await proxy.close();
    echo.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H13: main HTTP API rejects cross-origin POSTs and invalid dll-patch action', async () => {
  const dir = makeTmpDir();
  const settingsPath = path.join(dir, 'settings.json');
  const fakeEnv = new Map();
  const app = createApp({
    dataDir: dir,
    settingsPath,
    envAdapter: {
      get: (k) => fakeEnv.get(k) ?? null,
      set: (k, v) => (v === null ? fakeEnv.delete(k) : fakeEnv.set(k, v)),
    },
    registryAdapter: { getRunEntry: () => null, setRunEntry: () => {}, deleteRunEntry: () => {} },
    geoLookupFn: async () => ({ ok: true, latencyMs: 10, country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 10, statusCode: 204 }),
    disableBridge: true,
  });

  try {
    const { webAddr } = await app.start({ proxyPort: 0, webPort: 0 });
    const base = `http://127.0.0.1:${webAddr.port}`;

    const rEvilOrigin = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ routingMode: 'global' }),
    });
    assert.equal(rEvilOrigin.status, 403);

    const rNullOrigin = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ routingMode: 'global' }),
    });
    assert.equal(rNullOrigin.status, 403);

    const rDllBad = await fetch(`${base}/api/dll-patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${webAddr.port}` },
      body: JSON.stringify({ action: 'typo' }),
    });
    assert.equal(rDllBad.status, 400);

    const rLoopback = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${webAddr.port}` },
      body: JSON.stringify({ routingMode: 'global' }),
    });
    assert.equal(rLoopback.status, 200);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('H14: HealthMonitor.start() schedules periodic checks and stop() halts them', async () => {
  const dir = makeTmpDir();
  try {
    const store = new ConfigStore(dir);
    let checks = 0;
    const hm = new HealthMonitor(store, {
      geoLookupFn: async () => ({ ok: true, latencyMs: 5, country: 'US', exitIp: '1.1.1.1' }),
      google204Fn: async () => ({ ok: true, latencyMs: 5, statusCode: 204 }),
    });
    hm.checkAll = async () => { checks += 1; return {}; };

    hm.start({ skipInitial: true, intervalMs: 35 });
    await new Promise((r) => setTimeout(r, 140));
    hm.stop();
    const afterStop = checks;
    assert.ok(afterStop >= 2, `Expected >= 2 periodic checks, got ${afterStop}`);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(checks, afterStop, 'Timer must stop cleanly after stop()');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dll-patch-manager: enable, idempotent re-enable, disable renames to version.dll.bak, and re-enable', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'Antigravity.exe'), 'stub', 'utf8');

    const s0 = getDllStatus({ installDirOverride: dir, listenHost: '127.0.0.1', listenPort: 17890 });
    assert.equal(s0.enabled, false);
    assert.equal(s0.dllExists, false);
    assert.equal(s0.bakExists, false);

    const s1 = enableDllPatch({ installDirOverride: dir, listenHost: '127.0.0.1', listenPort: 17890 });
    assert.equal(s1.enabled, true);
    assert.equal(s1.dllExists, true);
    assert.equal(s1.dllInSync, true);
    assert.equal(s1.configPointingToUs, true);

    const writtenCfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(writtenCfg.log_level, 'warn');
    assert.equal(writtenCfg.traffic_logging, false);
    assert.equal(writtenCfg.child_injection, true);
    assert.equal(writtenCfg.child_injection_mode, 'filtered');
    assert.ok(Array.isArray(writtenCfg.child_injection_exclude));
    for (const exe of ['powershell.exe', 'pwsh.exe', 'cmd.exe', 'git.exe']) {
      assert.ok(writtenCfg.child_injection_exclude.includes(exe), `Missing ${exe} in child_injection_exclude`);
    }

    // Idempotent re-enable must succeed without touching matching DLL
    const s2 = enableDllPatch({ installDirOverride: dir, listenHost: '127.0.0.1', listenPort: 17890 });
    assert.equal(s2.enabled, true);
    assert.equal(s2.dllExists, true);

    // Disable must rename version.dll -> version.dll.bak and remove config.json
    const s3 = disableDllPatch({ installDirOverride: dir, listenHost: '127.0.0.1', listenPort: 17890 });
    assert.equal(s3.enabled, false);
    assert.equal(s3.dllExists, false);
    assert.equal(s3.bakExists, true);
    assert.equal(fs.existsSync(path.join(dir, 'version.dll')), false);
    assert.equal(fs.existsSync(path.join(dir, 'version.dll.bak')), true);
    assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);

    // Re-enable cleans up version.dll.bak and restores version.dll
    const s4 = enableDllPatch({ installDirOverride: dir, listenHost: '127.0.0.1', listenPort: 17890 });
    assert.equal(s4.enabled, true);
    assert.equal(s4.dllExists, true);
    assert.equal(s4.bakExists, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('daemon startup auto-heals missing version.dll and config.json when connectionMode is custom', async () => {
  const dataDir = makeTmpDir();
  const installDir = makeTmpDir();
  fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), 'stub', 'utf8');

  const regStore = { value: null };
  const registryAdapter = {
    getRunEntry: () => regStore.value,
    setRunEntry: (v) => { regStore.value = v; },
    deleteRunEntry: () => { regStore.value = null; },
  };

  const app = createApp({
    dataDir,
    settingsPath: path.join(dataDir, 'settings.json'),
    envAdapter: { get: () => null, set: () => {}, broadcast: () => {} },
    pacAdapter: { getAutoConfigUrl: () => null, setAutoConfigUrl: () => {}, clearAutoConfigUrl: () => {} },
    registryAdapter,
    geoLookupFn: async () => ({ country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 15 }),
    speedTestFn: async () => ({ downloadMbps: 10, uploadMbps: 5 }),
    isDaemonProcess: true,
    autoHealDll: true,
    dllInstallDirOverride: installDir,
    controlPort: 0,
    disableBridge: true,
  });
  app.configStore.update({ listenPort: 17890, connectionMode: 'custom' });

  try {
    await app.start({ proxyPort: 0, webPort: 0 });
    const st = getDllStatus({
      listenHost: '127.0.0.1',
      listenPort: 17890,
      installDirOverride: installDir,
    });
    assert.equal(st.enabled, true);
    assert.equal(st.dllExists, true);
    assert.equal(st.dllInSync, true);
    assert.equal(st.configPointingToUs, true);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('StartupApproved hex parsing and DaemonManager blocked-by-Windows detection & repair', async () => {
  const sampleOut = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
    '    AntigravityProxyRouter    REG_BINARY    03000000D5EF2D415983DD01',
    '',
  ].join('\r\n');
  const hex = parseStartupApprovedHex(sampleOut);
  assert.equal(hex, '03000000D5EF2D415983DD01');
  assert.equal(isStartupApprovedDisabledHex(hex), true);
  assert.equal(isStartupApprovedDisabledHex('070000000000000000000000'), true);
  assert.equal(isStartupApprovedDisabledHex('020000000000000000000000'), false);
  assert.equal(isStartupApprovedDisabledHex('060000000000000000000000'), false);
  assert.equal(isStartupApprovedDisabledHex(''), false);
  assert.equal(isStartupApprovedDisabledHex(null), false);

  const dir = makeTmpDir();
  let runEntry = 'wscript.exe //B //Nologo "C:\\fake\\start-hidden.vbs"';
  let approvedDisabled = true;
  let enableApprovedCalls = 0;
  let deleteApprovedCalls = 0;

  const dm = new DaemonManager({
    dataDir: dir,
    isDaemonProcess: true,
    registryAdapter: {
      getRunEntry: () => runEntry,
      setRunEntry: (v) => { runEntry = v; },
      deleteRunEntry: () => { runEntry = null; },
      isStartupApprovedDisabled: () => approvedDisabled,
      enableStartupApproved: () => { enableApprovedCalls += 1; approvedDisabled = false; },
      deleteStartupApprovedEntry: () => { deleteApprovedCalls += 1; approvedDisabled = false; },
    },
  });

  try {
    assert.equal(dm.isAutostartBlockedByWindows(), true);
    assert.equal(dm.isAutostartEnabled(), false);
    const blockedStatus = await dm.getStatus();
    assert.equal(blockedStatus.autostartEnabled, false);
    assert.equal(blockedStatus.autostartBlockedByWindows, true);

    assert.equal(dm.setAutostart(true), true);
    assert.equal(enableApprovedCalls, 1);
    assert.equal(dm.isAutostartBlockedByWindows(), false);
    assert.match(runEntry, /wscript\.exe" \/\/B \/\/Nologo "/);

    const vbsPath = path.join(dir, 'start-hidden.vbs');
    const rawBuf = fs.readFileSync(vbsPath);
    assert.equal(rawBuf[0], 0xFF);
    assert.equal(rawBuf[1], 0xFE);
    const vbsText = rawBuf.subarray(2).toString('utf16le');
    assert.match(vbsText, /sh\.CurrentDirectory\s*=/);
    assert.match(vbsText, /--daemon/);

    const repairedStatus = await dm.getStatus();
    assert.equal(repairedStatus.autostartEnabled, true);
    assert.equal(repairedStatus.autostartBlockedByWindows, false);

    assert.equal(dm.setAutostart(false), false);
    assert.equal(deleteApprovedCalls, 1);
    assert.equal(runEntry, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shortcut-manager: parseShortcutArgs, real .lnk takeover & lossless restore', async () => {
  const parsed = parseShortcutArgs(['--agy-target', 'C:\\App\\Antigravity.exe', '--no-launch', '--', '--remote-debugging-port=9222', '.']);
  assert.equal(parsed.targetExe, 'C:\\App\\Antigravity.exe');
  assert.equal(parsed.noLaunch, true);
  assert.equal(parsed.restart, false);
  assert.deepEqual(parsed.passArgs, ['--remote-debugging-port=9222', '.']);

  if (process.platform !== 'win32') return;

  const { execFileSync } = await import('node:child_process');
  const tmpDir = makeTmpDir();
  const dataDir = path.join(tmpDir, 'data');
  const lnkDir = path.join(tmpDir, '桌面');
  fs.mkdirSync(lnkDir, { recursive: true });

  const fakeExe = path.join(tmpDir, 'Antigravity.exe');
  const otherExe = path.join(tmpDir, 'OtherApp.exe');
  fs.writeFileSync(fakeExe, 'stub', 'utf8');
  fs.writeFileSync(otherExe, 'stub', 'utf8');

  const mainLnk = path.join(lnkDir, 'Antigravity.lnk');
  const otherLnk = path.join(lnkDir, 'Other.lnk');

  const createScript = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sh = New-Object -ComObject WScript.Shell
$s1 = $sh.CreateShortcut('${mainLnk.replace(/'/g, "''")}')
$s1.TargetPath = '${fakeExe.replace(/'/g, "''")}'
$s1.Arguments = '--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222'
$s1.WorkingDirectory = '${tmpDir.replace(/'/g, "''")}'
$s1.IconLocation = '${fakeExe.replace(/'/g, "''")},0'
$s1.Save()
$s2 = $sh.CreateShortcut('${otherLnk.replace(/'/g, "''")}')
$s2.TargetPath = '${otherExe.replace(/'/g, "''")}'
$s2.Save()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(createScript, 'utf16le').toString('base64')], { windowsHide: true });

  try {
    const store = new ConfigStore(dataDir);
    const st1 = enableShortcutTakeover(store, {
      dataDir,
      targetExe: fakeExe,
      searchDirs: [lnkDir],
    });
    assert.equal(st1.takenOver, true);
    assert.equal(st1.totalCount, 1);
    assert.equal(st1.takenOverCount, 1);

    const vbsPath = path.join(dataDir, 'launch-antigravity.vbs');
    const vbsBuf = fs.readFileSync(vbsPath);
    assert.equal(vbsBuf[0], 0xFF);
    assert.equal(vbsBuf[1], 0xFE);

    const afterEnable = discoverAntigravityShortcuts({ targetExe: fakeExe, searchDirs: [lnkDir] });
    assert.equal(afterEnable.length, 1);
    assert.match(afterEnable[0].targetPath, /wscript\.exe$/i);
    assert.match(afterEnable[0].arguments, /--agy-target/);
    assert.match(afterEnable[0].arguments, /-- --remote-debugging-address=127\.0\.0\.1 --remote-debugging-port=9222/);
    assert.equal(afterEnable[0].iconLocation, `${fakeExe},0`);

    const st2 = restoreShortcutTakeover(store, { targetExe: fakeExe, searchDirs: [lnkDir] });
    assert.equal(st2.takenOver, false);
    assert.equal(st2.takenOverCount, 0);
    assert.equal(store.data.shortcutBackup, null);

    const afterRestore = discoverAntigravityShortcuts({ targetExe: fakeExe, searchDirs: [lnkDir] });
    assert.equal(afterRestore.length, 1);
    assert.equal(afterRestore[0].targetPath.toLowerCase(), fakeExe.toLowerCase());
    assert.equal(afterRestore[0].arguments, '--remote-debugging-address=127.0.0.1 --remote-debugging-port=9222');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('shortcut-manager: classifyShortcutLocation and per-shortcut takeover/restore', async () => {
  assert.equal(classifyShortcutLocation('D:\\桌面\\Antigravity.lnk'), '桌面');
  assert.equal(classifyShortcutLocation('C:\\Users\\Test\\Desktop\\Antigravity.lnk'), '桌面');
  assert.equal(classifyShortcutLocation('C:\\Users\\Test\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Antigravity.lnk'), '开始菜单');
  assert.equal(classifyShortcutLocation('C:\\Users\\Test\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar\\Antigravity.lnk'), '任务栏');
  assert.equal(classifyShortcutLocation('D:\\Apps\\Antigravity.lnk'), '其他');

  if (process.platform !== 'win32') return;

  const { execFileSync } = await import('node:child_process');
  const tmpDir = makeTmpDir();
  const dataDir = path.join(tmpDir, 'data');
  const desktopDir = path.join(tmpDir, '桌面');
  const startMenuDir = path.join(tmpDir, 'Start Menu', 'Programs');
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(startMenuDir, { recursive: true });

  const fakeExe = path.join(tmpDir, 'Antigravity.exe');
  fs.writeFileSync(fakeExe, 'stub', 'utf8');

  const deskLnk = path.join(desktopDir, 'Antigravity.lnk');
  const startLnk = path.join(startMenuDir, 'Antigravity.lnk');

  const createScript = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$sh = New-Object -ComObject WScript.Shell
$s1 = $sh.CreateShortcut('${deskLnk.replace(/'/g, "''")}')
$s1.TargetPath = '${fakeExe.replace(/'/g, "''")}'
$s1.Arguments = '--remote-debugging-port=9222'
$s1.Save()
$s2 = $sh.CreateShortcut('${startLnk.replace(/'/g, "''")}')
$s2.TargetPath = '${fakeExe.replace(/'/g, "''")}'
$s2.Arguments = '--remote-debugging-address=127.0.0.1'
$s2.Save()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(createScript, 'utf16le').toString('base64')], { windowsHide: true });

  try {
    const store = new ConfigStore(dataDir);
    const searchDirs = [desktopDir, startMenuDir];

    const stInitial = getShortcutTakeoverStatus(store, { targetExe: fakeExe, searchDirs, forceRefresh: true });
    assert.equal(stInitial.totalCount, 2);
    assert.equal(stInitial.shortcuts.find((s) => s.path.toLowerCase() === deskLnk.toLowerCase())?.location, '桌面');
    assert.equal(stInitial.shortcuts.find((s) => s.path.toLowerCase() === startLnk.toLowerCase())?.location, '开始菜单');

    const stDeskOnly = enableShortcutTakeover(store, {
      dataDir,
      targetExe: fakeExe,
      searchDirs,
      shortcutPath: deskLnk,
    });
    assert.equal(stDeskOnly.takenOver, false);
    assert.equal(stDeskOnly.partial, true);
    assert.equal(stDeskOnly.takenOverCount, 1);
    assert.ok(store.data.shortcutBackup?.entries?.[deskLnk.toLowerCase()]);
    assert.equal(store.data.shortcutBackup?.entries?.[startLnk.toLowerCase()], undefined);

    const stBoth = enableShortcutTakeover(store, {
      dataDir,
      targetExe: fakeExe,
      searchDirs,
      shortcutPath: startLnk,
    });
    assert.equal(stBoth.takenOver, true);
    assert.equal(stBoth.takenOverCount, 2);
    assert.ok(store.data.shortcutBackup?.entries?.[deskLnk.toLowerCase()]);
    assert.ok(store.data.shortcutBackup?.entries?.[startLnk.toLowerCase()]);

    const stAfterRestoreOne = restoreShortcutTakeover(store, {
      targetExe: fakeExe,
      searchDirs,
      shortcutPath: deskLnk,
    });
    assert.equal(stAfterRestoreOne.partial, true);
    assert.equal(stAfterRestoreOne.takenOverCount, 1);
    assert.equal(store.data.shortcutBackup?.entries?.[deskLnk.toLowerCase()], undefined);
    assert.ok(store.data.shortcutBackup?.entries?.[startLnk.toLowerCase()]);

    const stAfterRestoreLast = restoreShortcutTakeover(store, {
      targetExe: fakeExe,
      searchDirs,
      shortcutPath: startLnk,
    });
    assert.equal(stAfterRestoreLast.takenOver, false);
    assert.equal(stAfterRestoreLast.takenOverCount, 0);
    assert.equal(store.data.shortcutBackup, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dllPatchDesired respects manual disable and autoHeal marks needsRestart when client running', async () => {
  const dataDir = makeTmpDir();
  const installDir = makeTmpDir();
  fs.writeFileSync(path.join(installDir, 'Antigravity.exe'), 'stub', 'utf8');

  const app = createApp({
    dataDir,
    settingsPath: path.join(dataDir, 'settings.json'),
    envAdapter: { get: () => null, set: () => {}, broadcast: () => {} },
    pacAdapter: { getAutoConfigUrl: () => null, setAutoConfigUrl: () => {}, clearAutoConfigUrl: () => {} },
    registryAdapter: { getRunEntry: () => null, setRunEntry: () => {}, deleteRunEntry: () => {} },
    geoLookupFn: async () => ({ country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 15 }),
    speedTestFn: async () => ({ downloadMbps: 10, uploadMbps: 5 }),
    isDaemonProcess: true,
    autoHealDll: true,
    dllInstallDirOverride: installDir,
    clientRunningCheckFn: async () => true,
    controlPort: 0,
    disableBridge: true,
  });

  try {
    const { webAddr } = await app.start({ proxyPort: 0, webPort: 0 });
    const base = `http://127.0.0.1:${webAddr.port}`;
    const st1 = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st1.dllPatch.enabled, true);
    assert.equal(st1.dllPatch.desired, true);
    assert.equal(st1.dllPatch.needsRestart, true);

    const st2 = await (await fetch(`${base}/api/dll-patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'disable' }),
    })).json();
    assert.equal(st2.dllPatch.enabled, false);
    assert.equal(st2.dllPatch.desired, false);
    assert.equal(st2.dllPatch.needsRestart, false);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(installDir, { recursive: true, force: true });
  }
});

test('autoExitWithClient triggers daemon exit after grace period when client absent', async () => {
  const dataDir = makeTmpDir();
  let autoExited = false;
  const app = createApp({
    dataDir,
    settingsPath: path.join(dataDir, 'settings.json'),
    envAdapter: { get: () => null, set: () => {}, broadcast: () => {} },
    pacAdapter: { getAutoConfigUrl: () => null, setAutoConfigUrl: () => {}, clearAutoConfigUrl: () => {} },
    registryAdapter: { getRunEntry: () => null, setRunEntry: () => {}, deleteRunEntry: () => {} },
    geoLookupFn: async () => ({ country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 15 }),
    speedTestFn: async () => ({ downloadMbps: 10, uploadMbps: 5 }),
    isDaemonProcess: true,
    autoHealDll: false,
    clientRunningCheckFn: async () => false,
    autoExitBootGraceMs: 40,
    autoExitGraceMs: 60,
    autoExitPollMs: 25,
    onAutoExit: async () => { autoExited = true; },
    controlPort: 0,
    disableBridge: true,
  });
  app.configStore.updateOptions({ autoExitWithClient: true });

  try {
    await app.start({ proxyPort: 0, webPort: 0 });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(autoExited, true);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon-manager: parseTaskQuery handles enabled/disabled XML and autostart-on disables autoExitWithClient', async () => {
  const enabledXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task>
  <Settings><Enabled>true</Enabled></Settings>
  <Actions><Exec><Command>C:\\WINDOWS\\System32\\wscript.exe</Command><Arguments>//B //Nologo &quot;C:\\data\\start-hidden.vbs&quot;</Arguments></Exec></Actions>
</Task>`;
  assert.equal(
    parseTaskQuery(enabledXml),
    '[task] C:\\WINDOWS\\System32\\wscript.exe //B //Nologo "C:\\data\\start-hidden.vbs"'
  );

  const disabledXml = enabledXml.replace('<Enabled>true</Enabled>', '<Enabled>false</Enabled>');
  assert.equal(parseTaskQuery(disabledXml), null);
  assert.equal(parseTaskQuery('<Task><Actions></Actions></Task>'), null);

  const dataDir = makeTmpDir();
  let runValue = null;
  const app = createApp({
    dataDir,
    settingsPath: path.join(dataDir, 'settings.json'),
    envAdapter: { get: () => null, set: () => {}, broadcast: () => {} },
    pacAdapter: { getAutoConfigUrl: () => null, setAutoConfigUrl: () => {}, clearAutoConfigUrl: () => {} },
    registryAdapter: {
      getRunEntry: () => runValue,
      setRunEntry: (cmd) => { runValue = cmd; },
      deleteRunEntry: () => { runValue = null; },
    },
    geoLookupFn: async () => ({ country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 15 }),
    speedTestFn: async () => ({ downloadMbps: 10, uploadMbps: 5 }),
    isDaemonProcess: true,
    autoHealDll: false,
    controlPort: 0,
    disableBridge: true,
  });
  app.configStore.updateOptions({ autoExitWithClient: true });

  try {
    const { webAddr } = await app.start({ proxyPort: 0, webPort: 0 });
    const res = await fetch(`http://127.0.0.1:${webAddr.port}/api/daemon`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'autostart-on' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.daemon.autostartEnabled, true);
    assert.equal(body.config.options.autoExitWithClient, false);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon-manager: ProxyServer.close() destroys open sockets and exits promptly', async () => {
  const dataDir = makeTmpDir();
  const store = new ConfigStore(dataDir);
  const health = new HealthMonitor(store, {
    geoLookupFn: async () => ({ country: 'US', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 10 }),
    speedTestFn: async () => ({ downloadMbps: 10, uploadMbps: 5 }),
  });
  const proxy = new ProxyServer(store, health);
  const addr = await proxy.listen(0, '127.0.0.1');
  const sock = net.connect(addr.port, '127.0.0.1');
  sock.on('error', () => {});
  await new Promise((resolve) => sock.once('connect', resolve));

  try {
    const startMs = Date.now();
    await proxy.close();
    const elapsedMs = Date.now() - startMs;
    assert.equal(proxy.isListening, false);
    assert.ok(elapsedMs < 1000, `ProxyServer.close() took ${elapsedMs}ms (expected < 1000ms)`);
  } finally {
    try { sock.destroy(); } catch {}
    health.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon-manager: HealthMonitor boot recovery retries until upstream comes online then stops', async () => {
  const dataDir = makeTmpDir();
  const store = new ConfigStore(dataDir);
  store.update({ connectionMode: 'custom' });
  store.updateOptions({ strictGeoGuard: true, allowedCountries: ['US'] });

  let calls = 0;
  const health = new HealthMonitor(store, {
    geoLookupFn: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, error: 'ECONNREFUSED' };
      return { ok: true, country: 'US', exitIp: '1.2.3.4', latencyMs: 40 };
    },
    recoveryDelaysMs: [30, 60],
  });

  try {
    health.start();
    await new Promise((r) => setTimeout(r, 140));
    const active = store.getActiveProxy();
    assert.equal(health.getStatus(active.id).status, 'connected');
    assert.equal(health.isBlocked(), false);
    assert.equal(calls, 2);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(calls, 2);
  } finally {
    health.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon-manager: HealthMonitor ensureReadyForTraffic coalesces on-demand recovery and preserves strict geo_blocked', async () => {
  const dataDir = makeTmpDir();
  const store = new ConfigStore(dataDir);
  store.update({ connectionMode: 'custom' });
  store.updateOptions({ strictGeoGuard: true, geoPolicyMode: 'whitelist', allowedCountries: ['US'] });

  let mode = 'down';
  let calls = 0;
  const health = new HealthMonitor(store, {
    geoLookupFn: async () => {
      calls += 1;
      if (mode === 'down') return { ok: false, error: 'ECONNREFUSED' };
      if (mode === 'cn') return { ok: true, country: 'CN', exitIp: '5.6.7.8', latencyMs: 30 };
      return { ok: true, country: 'US', exitIp: '1.2.3.4', latencyMs: 35 };
    },
    unavailableRetryMs: 15,
    geoBlockedRetryMs: 15000,
  });

  try {
    await health.checkAll({ forceAll: true });
    assert.equal(health.isBlocked(), true);
    assert.equal(calls, 1);

    await new Promise((r) => setTimeout(r, 25));
    mode = 'us';
    const [b1, b2] = await Promise.all([
      health.ensureReadyForTraffic(),
      health.ensureReadyForTraffic(),
    ]);
    assert.equal(b1, false);
    assert.equal(b2, false);
    assert.equal(calls, 2);
    assert.equal(health.getStatus(store.getActiveProxy().id).status, 'connected');

    mode = 'cn';
    await health.checkAll({ forceAll: true });
    assert.equal(calls, 3);
    assert.equal(health.getStatus(store.getActiveProxy().id).status, 'geo_blocked');
    const stillBlocked = await health.ensureReadyForTraffic();
    assert.equal(stillBlocked, true);
    assert.equal(calls, 3);
  } finally {
    health.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
