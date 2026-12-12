// pac-manager.test.mjs — Isolated unit & HTTP lifecycle tests for whitelist PAC & AutoConfigURL
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';

import { generatePacScript } from '../src/pac-manager.mjs';
import { createApp } from '../src/main.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apr-pac-test-'));
}

function runPacFindProxy(script, url, host) {
  const ctx = {
    isPlainHostName: (h) => !String(h).includes('.'),
    dnsDomainIs: (h, domain) => String(h).toLowerCase().endsWith(String(domain).toLowerCase()),
    shExpMatch: (str, pattern) => {
      const re = new RegExp(
        '^' + String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
        'i'
      );
      return re.test(String(str));
    },
  };
  vm.createContext(ctx);
  vm.runInContext(script, ctx);
  return ctx.FindProxyForURL(url, host);
}

test('pac-manager: whitelist-only PAC script matching and global/disabled modes', () => {
  const cfg = {
    connectionMode: 'custom',
    routingMode: 'global', // PAC must STILL be whitelist-only
    listenHost: '127.0.0.1',
    listenPort: 17890,
    rules: [
      { id: '1', domain: 'share.gemini.google', type: 'suffix', enabled: true },
      { id: '2', domain: 'google.com', type: 'suffix', enabled: true },
      { id: '3', domain: 'exact.example.com', type: 'exact', enabled: true },
      { id: '4', domain: '*.wild.example.org', type: 'wildcard', enabled: true },
      { id: '5', domain: 'disabled.example.net', type: 'suffix', enabled: false },
    ],
  };

  const pac = generatePacScript(cfg);
  assert.equal(runPacFindProxy(pac, 'https://share.gemini.google/j6YJncpNYJ4A', 'share.gemini.google'), 'PROXY 127.0.0.1:17890; DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://google.com/', 'google.com'), 'PROXY 127.0.0.1:17890; DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://gemini.google.com/share/abc', 'gemini.google.com'), 'PROXY 127.0.0.1:17890; DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://exact.example.com/', 'exact.example.com'), 'PROXY 127.0.0.1:17890; DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://sub.exact.example.com/', 'sub.exact.example.com'), 'DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://api.wild.example.org/', 'api.wild.example.org'), 'PROXY 127.0.0.1:17890; DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://disabled.example.net/', 'disabled.example.net'), 'DIRECT');

  // Private, loopback, plain, and unmatched public domains must stay DIRECT even in global mode
  assert.equal(runPacFindProxy(pac, 'http://localhost:3000/', 'localhost'), 'DIRECT');
  assert.equal(runPacFindProxy(pac, 'http://127.0.0.1:17891/', '127.0.0.1'), 'DIRECT');
  assert.equal(runPacFindProxy(pac, 'http://192.168.1.1/', '192.168.1.1'), 'DIRECT');
  assert.equal(runPacFindProxy(pac, 'http://intranet/', 'intranet'), 'DIRECT');
  assert.equal(runPacFindProxy(pac, 'https://baidu.com/', 'baidu.com'), 'DIRECT');

  // Disabled connectionMode forces all DIRECT
  const disabledPac = generatePacScript({ ...cfg, connectionMode: 'disabled' });
  assert.equal(runPacFindProxy(disabledPac, 'https://share.gemini.google/j6YJncpNYJ4A', 'share.gemini.google'), 'DIRECT');
});

test('pac-manager & HTTP /proxy.pac + /api/takeover (pac) lifecycle with backup restore', async () => {
  const dir = makeTmpDir();
  const settingsPath = path.join(dir, 'settings.json');
  let fakeAutoConfigUrl = 'http://corp.local/legacy.pac';
  let refreshCalls = 0;

  const pacAdapter = {
    getAutoConfigUrl: () => fakeAutoConfigUrl,
    setAutoConfigUrl: (u) => { fakeAutoConfigUrl = u; },
    clearAutoConfigUrl: () => { fakeAutoConfigUrl = null; },
    refreshInternetSettings: () => { refreshCalls++; },
  };

  const app = createApp({
    dataDir: dir,
    settingsPath,
    envAdapter: { get: () => null, set: () => {} },
    pacAdapter,
    registryAdapter: { getRunEntry: () => null, setRunEntry: () => {}, deleteRunEntry: () => {} },
    geoLookupFn: async () => ({ ok: true, latencyMs: 50, country: 'JP', exitIp: '1.2.3.4' }),
    google204Fn: async () => ({ ok: true, latencyMs: 40, statusCode: 204 }),
  });

  try {
    const { webAddr } = await app.start({ proxyPort: 0, webPort: 0 });
    const base = `http://127.0.0.1:${webAddr.port}`;
    const expectedPacUrl = 'http://127.0.0.1:17891/proxy.pac';

    // GET /proxy.pac serves valid whitelist script
    const pacRes = await fetch(`${base}/proxy.pac`);
    assert.equal(pacRes.status, 200);
    assert.match(pacRes.headers.get('content-type') || '', /application\/x-ns-proxy-autoconfig/i);
    const pacText = await pacRes.text();
    assert.match(pacText, /FindProxyForURL/);
    assert.equal(runPacFindProxy(pacText, 'https://accounts.google.com/', 'accounts.google.com'), 'PROXY 127.0.0.1:17890; DIRECT');
    assert.equal(runPacFindProxy(pacText, 'https://example.org/', 'example.org'), 'DIRECT');

    // Enable PAC takeover preserves backup of existing AutoConfigURL and uses ?v= cache-busting
    const enableRes = await fetch(`${base}/api/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'pac', action: 'enable' }),
    });
    assert.equal(enableRes.status, 200);
    const enableSt = await enableRes.json();
    assert.equal(enableSt.pac.enabled, true);
    assert.equal(enableSt.pac.hasBackup, true);
    assert.ok(enableSt.pac.currentUrl.startsWith(`${expectedPacUrl}?v=`));
    const prevUrl = fakeAutoConfigUrl;
    assert.equal(prevUrl, enableSt.pac.currentUrl);

    // Adding a rule bumps ?v= URL so Chromium re-fetches fresh PAC
    await fetch(`${base}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', domain: 'share.gemini.google', type: 'suffix' }),
    });
    assert.notEqual(fakeAutoConfigUrl, prevUrl);
    assert.ok(fakeAutoConfigUrl.startsWith(`${expectedPacUrl}?v=`));
    const updatedPacText = await (await fetch(`${base}/proxy.pac`)).text();
    assert.equal(runPacFindProxy(updatedPacText, 'https://share.gemini.google/j6YJncpNYJ4A', 'share.gemini.google'), 'PROXY 127.0.0.1:17890; DIRECT');

    // Restore PAC takeover brings back legacy URL
    const restoreRes = await fetch(`${base}/api/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'pac', action: 'restore' }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreSt = await restoreRes.json();
    assert.equal(restoreSt.pac.enabled, false);
    assert.equal(restoreSt.pac.hasBackup, false);
    assert.equal(fakeAutoConfigUrl, 'http://corp.local/legacy.pac');

    // When previously unset, enable -> restore clears AutoConfigURL cleanly
    fakeAutoConfigUrl = null;
    await fetch(`${base}/api/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'pac', action: 'enable' }),
    });
    assert.ok(fakeAutoConfigUrl.startsWith(`${expectedPacUrl}?v=`));
    await fetch(`${base}/api/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'pac', action: 'restore' }),
    });
    assert.equal(fakeAutoConfigUrl, null);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
