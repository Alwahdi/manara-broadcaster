const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocket } = require('ws');

const db = require('../library/db.cjs');
const mediaServer = require('../library/media-server.cjs');
const { startSignalingServer } = require('../server/signaling.cjs');

function request(base, pathname, options = {}) {
  return fetch(base + pathname, {
    redirect: 'manual',
    ...options,
  });
}

function responseCookies(response, names = []) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') || ''];
  const joined = values.join(',');
  return names.map((name) => {
    const match = joined.match(new RegExp(`(?:^|[,;]\\s*)(${name}=[^;,]+)`));
    return match ? match[1] : '';
  }).filter(Boolean).join('; ');
}

function openEventStream(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.once('data', (chunk) => {
        resolve({ status: res.statusCode, contentType: res.headers['content-type'] || '', chunk: chunk.toString('utf8') });
        req.destroy();
      });
    });
    req.once('error', (error) => {
      if (error.code !== 'ECONNRESET') reject(error);
    });
    req.setTimeout(3000, () => {
      req.destroy();
      reject(new Error('live event stream timed out'));
    });
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiva-smoke-'));
  db.init(path.join(dir, 'library.db'), { broadcast: [], iptv: [] });
  let cloudPlaylistHits = 0;
  const cloudUpstream = http.createServer((req, res) => {
    if (req.url === '/cloud/index.m3u8') {
      cloudPlaylistHits += 1;
      const upstreamBase = `http://${req.headers.host}`;
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:4',
        '#EXTINF:4.000,',
        `${upstreamBase}/cloud/seg-1.ts`,
        '',
      ].join('\n'));
      return;
    }
    if (req.url === '/cloud/seg-1.ts') {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(Buffer.alloc(4096, 3));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => cloudUpstream.listen(0, '127.0.0.1', resolve));
  const cloudUpstreamBase = `http://127.0.0.1:${cloudUpstream.address().port}`;

  let setupState = {
    version: 'test',
    setupCompleted: false,
    ports: { live: 8787, library: 8788 },
    urls: { setupLocal: 'http://127.0.0.1:8788/setup', adminLocal: 'http://127.0.0.1:8788/admin' },
    autoStart: { afterLogin: true, beforeLogin: false, beforeLoginSupported: true, beforeLoginInstalled: false },
    settings: {
      brandName: 'WIVA',
      adminUsername: 'admin',
      port: 8787,
      libraryPort: 8788,
      adminPath: 'admin',
      experienceLayout: 'unified',
      autoStartOnBoot: true,
      autoStartBeforeLogin: false,
    },
  };
  let adminUsername = 'admin';
  let adminPassword = 'correct-password';
  let recoveryToken = '';
  const setupAdminPassword = 'Correct-password-123';
  let platformState = { state: 'unregistered', features: {}, activationId: '' };
  let iptvPolicy = { iptvGlobalLimitBytes: 0, cloudIptvRefreshMinutes: 3 };
  let updateState = { state: 'none', currentVersion: 'test', supported: true };
  let cloudIptvRows = [
    { id: 'cloud-smoke', name: 'Cloud Smoke IPTV HD', url: `${cloudUpstreamBase}/cloud/index.m3u8`, category: 'سحابي', enabled: false, source: 'cloud' },
  ];
  const sessions = new Set();
  const handlerOptions = {
    getAdminAuth: () => ({ username: 'admin' }),
    getAdminPath: () => 'admin',
    getSetupState: () => setupState,
    getUpdateStatus: () => updateState,
    checkForUpdate: async () => ({ ok: true, ...updateState }),
    downloadUpdate: async () => {
      updateState = { ...updateState, state: 'ready', version: 'test-next' };
      return { ok: true, ...updateState };
    },
    installUpdate: async () => ({ ok: true, state: 'installing', version: updateState.version }),
    checkPort: (port) => ({ ok: true, available: true, port: Number(port), message: 'available' }),
    applySetup: async (patch) => {
      if (patch.adminRecovery) {
        adminUsername = String(patch.adminUsername || adminUsername || 'admin');
        adminPassword = String(patch.adminPassword || adminPassword || '');
        setupState = {
          ...setupState,
          setupCompleted: true,
          settings: {
            ...setupState.settings,
            adminUsername,
          },
        };
        recoveryToken = '';
        return setupState;
      }
      const livePort = Number(patch.port || patch.livePort || setupState.settings.port || 8787);
      const libraryPort = Number(patch.libraryPort || patch.adminPort || setupState.settings.libraryPort || 8788);
      const experienceLayout = patch.experienceLayout === 'separate' ? 'separate' : 'unified';
      adminUsername = String(patch.adminUsername || adminUsername || 'admin');
      adminPassword = String(patch.adminPassword || adminPassword || '');
      setupState = {
        ...setupState,
        setupCompleted: true,
        networkName: patch.networkName || setupState.networkName,
        brandName: patch.brandName || setupState.brandName,
        ports: {
          live: livePort,
          library: experienceLayout === 'unified' ? livePort : libraryPort,
          libraryConfigured: libraryPort,
          mode: experienceLayout,
        },
        autoStart: {
          afterLogin: patch.autoStartOnBoot !== false,
          beforeLogin: !!patch.autoStartBeforeLogin,
          beforeLoginSupported: true,
          beforeLoginInstalled: !!patch.autoStartBeforeLogin,
        },
        settings: {
          ...setupState.settings,
          ...patch,
          adminUsername,
          port: livePort,
          libraryPort,
          experienceLayout,
          autoStartOnBoot: patch.autoStartOnBoot !== false,
          autoStartBeforeLogin: !!patch.autoStartBeforeLogin,
        },
      };
      return setupState;
    },
    verifyAdminCredentials: ({ username, password }) => username === adminUsername && password === adminPassword,
    issueAdminSession: () => {
      const token = crypto.randomBytes(18).toString('base64url');
      sessions.add(token);
      return token;
    },
    verifyAdminSession: (token) => sessions.has(token),
    clearAdminSession: (token) => sessions.delete(token),
    verifyAdminRecoverySession: (token) => token === recoveryToken,
    clearAdminRecoverySession: (token) => {
      if (!token || token === recoveryToken) recoveryToken = '';
    },
    listCaptureSources: async () => ({
      screens: [{ id: 'screen:0:0', name: 'الشاشة الرئيسية', type: 'screen', thumbnail: 'data:image/png;base64,AA==' }],
      windows: [{ id: 'window:1:0', name: 'نافذة الاختبار', type: 'window' }],
      videoDevices: [{ id: 'camera-device-id', name: 'USB Video Capture', type: 'videoinput', matchName: 'USB Video Capture' }],
      audioDevices: [{ id: 'audio-device-id', name: 'USB Digital Audio', type: 'audioinput', matchName: 'USB Digital Audio' }],
    }),
    getPlatformStatus: () => platformState,
    getBroadcastChannels: () => db.listBroadcastChannels(),
    getIptvChannels: () => [
      ...cloudIptvRows.filter((ch) => ch.enabled !== false && ch.enabled !== 0).map((ch) => ({
        ...ch,
        id: String(ch.id),
        type: 'iptv',
        group: ch.category || 'IPTV',
        playUrl: `/iptv/${ch.id}/index.m3u8`,
      })),
      ...db.listIptv().map((ch) => ({
        ...ch,
        id: String(ch.id),
        type: 'iptv',
        group: ch.category || 'IPTV',
        playUrl: `/iptv/${ch.id}/index.m3u8`,
      })),
    ],
    getCloudIptv: () => cloudIptvRows.slice(),
    setCloudIptvEnabled: (id, enabled) => {
      cloudIptvRows = cloudIptvRows.map((row) => String(row.id) === String(id)
        ? { ...row, enabled: !!enabled }
        : row);
      return cloudIptvRows.find((row) => String(row.id) === String(id)) || null;
    },
    getIptvPolicy: () => iptvPolicy,
    updateIptvPolicy: (patch) => {
      iptvPolicy = {
        iptvGlobalLimitBytes: Number(patch.iptvGlobalLimitBytes) || 0,
        cloudIptvRefreshMinutes: Number(patch.cloudIptvRefreshMinutes) || 3,
      };
      return iptvPolicy;
    },
    getLibraryConfig: () => ({ tmdbKey: '', tmdbLang: 'ar' }),
    requestPlatformActivation: async (body) => {
      platformState = {
        state: 'pending',
        activationId: 'act_smoke',
        instance: { tenantName: body.tenantName || body.networkName || '', contactEmail: body.contactEmail || '' },
        features: {},
      };
      return platformState;
    },
    refreshPlatformStatus: async () => platformState,
  };
  const server = http.createServer(mediaServer.createHandler(handlerOptions));
  const broadcastDemand = [];
  const broadcastIdle = [];

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const signaling = startSignalingServer({
    port: 0,
    mediaHandler: mediaServer.createHandler(handlerOptions),
    getIptvChannels: handlerOptions.getIptvChannels,
    getBroadcastChannels: handlerOptions.getBroadcastChannels,
    getFeatureAllowed: (feature) => platformState.state === 'active' && !!platformState.features?.[feature],
    onBroadcastDemand: (id) => broadcastDemand.push(String(id)),
    onBroadcastIdle: (id) => broadcastIdle.push(String(id)),
  });
  while (!signaling.address()) await new Promise((resolve) => setTimeout(resolve, 10));
  const signalingBase = `http://127.0.0.1:${signaling.address().port}`;

  try {
    let res = await request(base, '/health');
    assert.equal(res.status, 200);
    const health = await res.json();
    assert.equal(health.app, 'WIVA');
    assert.equal(health.ok, true);

    res = await request(base, '/api/setup/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        networkName: 'Smoke Net',
        brandName: 'WIVA',
        port: 8791,
        libraryPort: 8792,
        experienceLayout: 'separate',
        autoStartOnBoot: false,
        autoStartBeforeLogin: true,
        adminUsername: 'admin',
        adminPassword: setupAdminPassword,
      }),
    });
    assert.equal(res.status, 200);
    const savedSetup = await res.json();
    assert.equal(savedSetup.ok, true);
    assert.equal(savedSetup.state.ports.live, 8791, 'setup save returns the new live port immediately');
    assert.equal(savedSetup.state.ports.library, 8792, 'setup save returns the configured library port in separate mode');
    assert.equal(savedSetup.state.settings.experienceLayout, 'separate', 'setup save persists separate layout');
    assert.equal(savedSetup.state.settings.autoStartOnBoot, false, 'setup save persists after-login autostart toggle');
    assert.equal(savedSetup.state.settings.autoStartBeforeLogin, true, 'setup save persists before-login autostart toggle');

    res = await request(base, '/setup');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/admin');

    res = await request(base, '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin', password: setupAdminPassword }),
    });
    assert.equal(res.status, 403, 'unregistered installs must show registration before admin login');

    res = await request(base, '/api/platform/activation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenantName: 'Smoke Net', contactEmail: 'owner@example.com' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).subscription.state, 'pending');

    platformState = {
      state: 'active',
      activationId: 'act_smoke',
      features: { channels: true, iptv: true, media: true, webAdmin: true, analytics: true, branding: true },
      instance: { tenantName: 'Smoke Net', plan: 'test' },
    };

    res = await request(base, '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin', password: 'wrong' }),
    });
    assert.equal(res.status, 401);

    res = await request(base, '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin', password: setupAdminPassword }),
    });
    assert.equal(res.status, 302);
    const oldCookie = res.headers.get('set-cookie');
    assert.match(oldCookie, /manara_admin=/);
    assert.doesNotMatch(oldCookie, /admin:Correct-password-123/);

    recoveryToken = 'recovery-smoke-token';
    sessions.clear();
    res = await request(base, '/admin/recovery?token=' + encodeURIComponent(recoveryToken));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/setup/admin-account?recovery=1');
    const recoveryCookie = responseCookies(res, ['manara_admin_recovery']);
    assert.match(recoveryCookie, /manara_admin_recovery=/);

    res = await request(base, '/api/setup/save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: recoveryCookie,
      },
      body: JSON.stringify({
        adminRecovery: true,
        adminUsername: 'admin',
        adminPassword: 'Recovered-pass-123',
      }),
    });
    assert.equal(res.status, 200);
    const recoveredSetup = await res.json();
    assert.equal(recoveredSetup.ok, true);
    assert.equal(recoveredSetup.state.settings.adminUsername, 'admin');
    assert.equal(recoveryToken, '', 'recovery token is cleared after a successful password reset');

    res = await request(base, '/admin', { headers: { Cookie: oldCookie.split(';')[0] } });
    assert.equal(res.status, 401, 'old admin sessions are invalidated when recovery starts');

    res = await request(base, '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin', password: setupAdminPassword }),
    });
    assert.equal(res.status, 401, 'old admin password must stop working after recovery');

    res = await request(base, '/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'admin', password: 'Recovered-pass-123' }),
    });
    assert.equal(res.status, 302, 'new admin password works after recovery');
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /manara_admin=/);

    // The modern web UI (webui/dist) is the one and only user-facing surface.
    // When it is built, admin/setup navigation returns the SPA shell (id="root").
    // When it is not built (quick local `npm test` before a build), the server
    // returns a small offline-safe "UI not built" notice (HTTP 503) — never the
    // old giant server-rendered admin/setup/library HTML, which has been removed.
    const spaBuilt = fs.existsSync(path.join(__dirname, '..', 'webui', 'dist', 'index.html'));

    res = await request(signalingBase, '/');
    const signalingHomeBody = await res.text();
    assert.doesNotMatch(signalingHomeBody, /id="grid"|\.channel-card|viewer\.html/, 'signaling / must not serve the old viewer HTML');
    if (spaBuilt) {
      assert.equal(res.status, 200, 'signaling / serves the modern SPA when built');
      assert.match(signalingHomeBody, /data-wiva-app="next"|\/_next\/static\//, 'signaling / serves the modern Next SPA shell');
      const scriptMatch = signalingHomeBody.match(/src="(\/_next\/static\/[^"]+\.js)"/);
      assert.ok(scriptMatch, 'signaling / includes a Next.js client script');
      const assetRes = await request(signalingBase, scriptMatch[1]);
      assert.equal(assetRes.status, 200, 'signaling server must serve Next.js static JS assets');
      assert.match(assetRes.headers.get('content-type') || '', /javascript/, 'Next.js asset is served as JavaScript');
    }

    res = await request(signalingBase, '/watch/channel/smoke');
    const signalingWatchBody = await res.text();
    assert.doesNotMatch(signalingWatchBody, /new RTCPeerConnection|watch\.html/, 'signaling /watch/channel must not serve the old watch HTML');
    if (spaBuilt) {
      assert.equal(res.status, 200, 'signaling /watch/channel serves the modern SPA when built');
      assert.match(signalingWatchBody, /data-wiva-app="next"|\/_next\/static\//, 'signaling watch path serves the modern Next SPA shell');
    }

    for (const publicRoute of ['/account', '/favorites', '/search']) {
      res = await request(signalingBase, publicRoute);
      const publicRouteBody = await res.text();
      if (spaBuilt) {
        assert.equal(res.status, 200, `signaling ${publicRoute} serves the modern SPA`);
        assert.match(publicRouteBody, /data-wiva-app="next"|\/_next\/static\//, `${publicRoute} supports direct opening and refresh`);
      }
    }

    res = await request(signalingBase, '/hls.min.js');
    assert.equal(res.status, 200, 'signaling server forwards the bundled HLS player asset');
    assert.match(res.headers.get('content-type') || '', /javascript/, 'HLS player asset is served as JavaScript');

    const liveEvents = await openEventStream(`${signalingBase}/api/live`);
    assert.equal(liveEvents.status, 200, 'unified signaling port forwards the live SSE endpoint');
    assert.match(liveEvents.contentType, /text\/event-stream/, 'live status uses an SSE content type');

    res = await request(base, '/admin/channels/new', { headers: { Cookie: cookie.split(';')[0] } });
    if (spaBuilt) {
      assert.equal(res.status, 200);
      assert.match(await res.text(), /data-wiva-app="next"|\/_next\/static\//, 'admin nav serves the modern Next SPA shell');
    } else {
      assert.equal(res.status, 503, 'admin nav returns the UI-not-built notice when unbuilt');
      assert.match(await res.text(), /غير مبنية/, 'shows the offline-safe UI-not-built notice');
    }

    // The old break-glass /admin/legacy and /setup/legacy paths are now just
    // ordinary client-routed URLs — never the old server-rendered giant HTML.
    res = await request(base, '/admin/legacy', { headers: { Cookie: cookie.split(';')[0] } });
    const legacyBody = await res.text();
    assert.doesNotMatch(legacyBody, /broadcastJson|openMediaEditor/, 'old server-rendered admin panel is gone');
    if (spaBuilt) {
      assert.equal(res.status, 200, 'legacy admin path is now served by the SPA shell');
      assert.match(legacyBody, /data-wiva-app="next"|\/_next\/static\//, 'admin path serves the modern Next SPA shell');
    }

    res = await request(base, '/setup/legacy');
    const legacySetupBody = await res.text();
    assert.doesNotMatch(legacySetupBody, /id="setupForm"|checkPort/, 'old server-rendered setup wizard is gone');
    if (spaBuilt) {
      assert.equal(res.status, 200, 'legacy setup path is now served by the SPA shell');
      assert.match(legacySetupBody, /data-wiva-app="next"|\/_next\/static\//, 'setup path serves the modern Next SPA shell');
    }

    // The old /player/:id watch URL now redirects into the SPA watch route so
    // any lingering bookmarks keep working.
    res = await request(base, '/player/1', { redirect: 'manual' });
    assert.equal(res.status, 302, 'legacy /player/:id must redirect to the SPA');
    assert.match(res.headers.get('location') || '', /\/watch\/media\/1/, 'redirect points to modern watch route');

    res = await request(base, '/api/admin/state', { headers: { Cookie: cookie.split(';')[0] } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null, 'admin APIs must not advertise wildcard CORS');
    const state = await res.json();
    assert.ok(Array.isArray(state.broadcast));

    const auth = { Cookie: cookie.split(';')[0] };

    res = await request(base, '/api/admin/update', { headers: auth });
    assert.equal(res.status, 200, 'admin can read updater state');
    assert.equal((await res.json()).update.currentVersion, 'test');
    res = await request(base, '/api/admin/update/download', { method: 'POST', headers: auth });
    assert.equal(res.status, 200, 'admin can request an update download');
    assert.equal((await res.json()).state, 'ready');
    res = await request(base, '/api/admin/update/install', { method: 'POST', headers: auth });
    assert.equal(res.status, 200, 'admin can install a downloaded update');
    assert.equal((await res.json()).state, 'installing');
    res = await request(base, '/api/admin/update');
    assert.equal(res.status, 401, 'updater controls remain admin-only');

    res = await request(base, '/api/admin/scan', {
      method: 'POST',
      headers: { ...auth, Origin: 'https://cross-site.invalid' },
    });
    assert.equal(res.status, 403, 'cross-site admin mutations must be rejected even with a valid session cookie');
    assert.equal((await res.json()).error, 'invalid_origin');

    res = await request(base, '/api/admin/capture/devices', { headers: auth });
    assert.equal(res.status, 200);
    const captureDevices = await res.json();
    assert.equal(captureDevices.screens[0].id, 'screen:0:0', 'capture API exposes available screens');
    assert.equal(captureDevices.windows[0].id, 'window:1:0', 'capture API exposes available windows');
    assert.equal(captureDevices.videoDevices[0].id, 'camera-device-id', 'capture API exposes browser-compatible video device ids');
    assert.equal(captureDevices.audioDevices[0].id, 'audio-device-id', 'capture API exposes browser-compatible audio device ids');

    res = await request(base, '/api/admin/capture/devices');
    assert.equal(res.status, 401, 'capture device discovery remains admin-only');

    // Storage roots: the in-app file browser lists the Agent's own disks.
    res = await request(base, '/api/admin/storage/roots', { headers: auth });
    assert.equal(res.status, 200);
    const roots = await res.json();
    assert.ok(Array.isArray(roots.roots), 'storage roots must be an array');
    assert.ok(roots.roots.length > 0, 'at least one storage root is expected');
    assert.ok(roots.roots.every((r) => typeof r.path === 'string'), 'each root has a path');

    // Browsing a known folder returns dir/file entries matching the web UI contract.
    res = await request(base, '/api/admin/storage/browse?path=' + encodeURIComponent(dir), { headers: auth });
    assert.equal(res.status, 200);
    const listing = await res.json();
    assert.equal(listing.ok, true);
    assert.ok(Array.isArray(listing.entries));
    assert.ok(listing.entries.every((e) => e.type === 'dir' || e.type === 'file'), 'entries use dir/file types');

    // Requires admin auth.
    res = await request(base, '/api/admin/storage/roots');
    assert.equal(res.status, 401);

    res = await request(base, '/api/admin/library/sources', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ path: dir, kind: 'movies' }),
    });
    assert.equal(res.status, 200);
    const addedSource = await res.json();
    assert.equal(addedSource.ok, true);
    assert.ok(addedSource.sources.some((s) => s.path === dir), 'library source add endpoint returns the new source');
    const sourceRow = addedSource.sources.find((s) => s.path === dir);
    assert.ok(sourceRow?.id, 'added library source has an id for folder browsing');

    const scannedDir = path.join(dir, 'قسم للفحص');
    const artworkVariantDir = path.join(dir, 'قسم بصيغة غلاف مختلفة');
    const emptyVisibleDir = path.join(dir, 'مجلد ظاهر بدون ملفات');
    const excludedDir = path.join(dir, 'قسم مستبعد');
    fs.mkdirSync(scannedDir, { recursive: true });
    fs.mkdirSync(artworkVariantDir, { recursive: true });
    fs.mkdirSync(emptyVisibleDir, { recursive: true });
    fs.mkdirSync(excludedDir, { recursive: true });
    fs.writeFileSync(path.join(scannedDir, 'cover.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    fs.writeFileSync(path.join(artworkVariantDir, 'Fanart.WEBP'), Buffer.from('fake webp artwork'));
    fs.writeFileSync(path.join(scannedDir, 'included-video.mp4'), Buffer.from('fake video'));
    fs.writeFileSync(path.join(artworkVariantDir, 'variant-video.mp4'), Buffer.from('fake video'));
    fs.writeFileSync(path.join(excludedDir, 'excluded-video.mp4'), Buffer.from('fake video'));

    res = await request(base, `/api/admin/library/sources/${encodeURIComponent(sourceRow.id)}/excludes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ path: excludedDir }),
    });
    assert.equal(res.status, 200);
    const excludeAdded = await res.json();
    const sourceWithExclude = excludeAdded.sources.find((s) => String(s.id) === String(sourceRow.id));
    assert.ok(sourceWithExclude.excludePaths.includes(excludedDir), 'library source stores excluded paths');

    res = await request(base, `/api/admin/library/sources/${encodeURIComponent(sourceRow.id)}/rescan`, {
      method: 'POST',
      headers: auth,
    });
    assert.equal(res.status, 200);

    res = await request(base, '/api/library');
    assert.equal(res.status, 200);
    let scannedLibraryPayload = await res.json();
    assert.ok(scannedLibraryPayload.items.some((item) => item.title === 'included-video'), 'scanner indexes media outside excluded folders');
    assert.ok(!scannedLibraryPayload.items.some((item) => item.title === 'excluded-video'), 'scanner skips excluded folders');

    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id));
    assert.equal(res.status, 200);
    let scannedBrowseSource = await res.json();
    const scannedFolderEntry = scannedBrowseSource.entries.find((entry) => entry.type === 'folder' && entry.name === 'قسم للفحص');
    assert.ok(scannedFolderEntry, 'folder browser shows included source folders');
    assert.match(scannedFolderEntry.cover || '', /^\/folder-art\//, 'folder browser exposes local folder artwork when cover files exist');
    res = await request(base, scannedFolderEntry.cover);
    assert.equal(res.status, 200, 'folder artwork route serves local cover files safely');
    assert.match(res.headers.get('content-type') || '', /image\/jpeg/, 'folder artwork route returns the image MIME type');
    const variantFolderEntry = scannedBrowseSource.entries.find((entry) => entry.type === 'folder' && entry.name === 'قسم بصيغة غلاف مختلفة');
    assert.ok(variantFolderEntry, 'folder browser shows folders with non-standard artwork names');
    assert.match(variantFolderEntry.cover || '', /^\/folder-art\//, 'folder browser exposes fallback artwork names like fanart/backdrop');
    res = await request(base, variantFolderEntry.cover);
    assert.equal(res.status, 200, 'folder artwork route serves fallback artwork files');
    assert.match(res.headers.get('content-type') || '', /image\/webp/, 'folder artwork route detects webp fallback artwork MIME');
    assert.ok(!scannedBrowseSource.entries.some((entry) => entry.type === 'folder' && entry.name === 'مجلد ظاهر بدون ملفات'), 'folder browser hides empty folders by default');
    assert.ok(!scannedBrowseSource.entries.some((entry) => entry.name === 'قسم مستبعد'), 'folder browser hides excluded source folders');

    res = await request(base, `/api/admin/library/sources/${encodeURIComponent(sourceRow.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ hideEmptyFolders: false }),
    });
    assert.equal(res.status, 200, 'admin can enable empty folder visibility');
    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id));
    scannedBrowseSource = await res.json();
    assert.ok(scannedBrowseSource.entries.some((entry) => entry.type === 'folder' && entry.name === 'مجلد ظاهر بدون ملفات'), 'folder browser shows empty folders when admin enables them');

    // Adding a single capture channel through the wizard endpoint.
    res = await request(base, '/api/admin/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({
        name: 'كاميرا القاعة',
        captureKind: 'screen',
        sourceId: 'screen:0',
        sourceName: 'الشاشة الرئيسية',
        audioId: 'audio:usb',
        audioName: 'USB Digital Audio Interface',
      }),
    });
    assert.equal(res.status, 200);
    const created = await res.json();
    assert.equal(created.name, 'كاميرا القاعة');
    assert.equal(created.source.type, 'screen');
    assert.equal(created.source.id, 'screen:0');
    assert.equal(created.source.name, 'الشاشة الرئيسية');
    assert.equal(created.audioDeviceName, 'USB Digital Audio Interface', 'broadcast channel preserves selected audio device name');
    assert.equal(created.resolution, '1920x1080', 'capture channels default to Full HD for clearer device input');
    assert.equal(Number(created.fps), 30, 'capture channels default to 30fps');
    assert.equal(Number(created.bitrateKbps), 8000, 'capture channels default to a clear 8Mbps WebRTC bitrate');
    assert.equal(Number(created.audioBitrateKbps), 256, 'capture channels default to clearer 256kbps audio');
    assert.equal(created.audioMode, 'direct', 'capture channels default to unprocessed HDMI audio');
    assert.equal(Number(created.audioGain), 1, 'capture channels default to neutral audio gain');

    res = await request(base, `/api/admin/broadcast/${encodeURIComponent(created.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({
        name: 'كاميرا القاعة HD',
        audioDeviceName: 'USB Audio Updated',
        audioMode: 'voice',
        audioGain: 1.15,
        audioBitrateKbps: 320,
        enabled: true,
      }),
    });
    assert.equal(res.status, 200);
    const updatedBroadcast = await res.json();
    assert.equal(updatedBroadcast.name, 'كاميرا القاعة HD');
    assert.equal(updatedBroadcast.audioDeviceName, 'USB Audio Updated');
    assert.equal(updatedBroadcast.resolution, '1920x1080', 'partial channel edits keep the HD capture resolution');
    assert.equal(Number(updatedBroadcast.bitrateKbps), 8000, 'partial channel edits keep the HD WebRTC bitrate');
    assert.equal(updatedBroadcast.audioMode, 'voice', 'channel edits persist audio clarity profile');
    assert.equal(Number(updatedBroadcast.audioGain), 1.15, 'channel edits persist audio gain');
    assert.equal(Number(updatedBroadcast.audioBitrateKbps), 320, 'channel edits persist audio bitrate');

    // A name is required.
    res = await request(base, '/api/admin/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ captureKind: 'screen', sourceId: 'screen:0' }),
    });
    assert.equal(res.status, 400);

    // The new channel is persisted and visible in admin state.
    res = await request(base, '/api/admin/state', { headers: auth });
    assert.equal(res.status, 200);
    const state2 = await res.json();
    assert.ok(state2.broadcast.some((c) => c.name === 'كاميرا القاعة HD'), 'updated channel appears in state');

    res = await request(base, '/api/viewer/state');
    assert.equal(res.status, 200);
    let viewerState = await res.json();
    assert.ok(viewerState.broadcast.some((c) => c.name === 'كاميرا القاعة HD'), 'viewer state exposes enabled broadcast channels');
    assert.ok(viewerState.channels.some((c) => c.name === 'كاميرا القاعة HD'), 'viewer live channels include broadcast channels');

    const demandViewer = new WebSocket(`ws://127.0.0.1:${signaling.address().port}/ws`);
    await new Promise((resolve, reject) => {
      demandViewer.once('open', resolve);
      demandViewer.once('error', reject);
    });
    const viewerRegistered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('viewer registration timed out')), 2000);
      demandViewer.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'viewer-id') {
          clearTimeout(timer);
          resolve(message);
        }
      });
    });
    demandViewer.send(JSON.stringify({ type: 'register-viewer', channelId: created.id }));
    await viewerRegistered;
    assert.ok(broadcastDemand.includes(String(created.id)), 'joining a saved capture channel starts its broadcaster on demand');
    const viewerClosed = new Promise((resolve) => demandViewer.once('close', resolve));
    demandViewer.close();
    await viewerClosed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(broadcastIdle.includes(String(created.id)), 'leaving the last capture viewer schedules broadcaster cleanup');

    const nestedDir = path.join(dir, 'قسم رئيسي', 'أفلام عربية');
    fs.mkdirSync(nestedDir, { recursive: true });
    const mediaPath = path.join(nestedDir, 'smoke-video.mp4');
    fs.writeFileSync(mediaPath, Buffer.from('fake video'));
    const mediaId = db.upsertMedia({
      path: mediaPath,
      kind: 'movie',
      title: 'فيلم smoke',
      size: 10,
      section: sourceRow.label || 'أفلام',
      folder: 'قسم رئيسي/أفلام عربية',
      source_id: sourceRow.id,
      source_path: dir,
      source_label: sourceRow.label || 'Smoke Source',
      relative_path: 'قسم رئيسي/أفلام عربية/smoke-video.mp4',
    });

    res = await request(base, '/api/library');
    assert.equal(res.status, 200);
    const libraryPayload = await res.json();
    assert.ok(Array.isArray(libraryPayload.items), 'library API exposes items for the web UI');
    assert.ok(Array.isArray(libraryPayload.media), 'library API keeps media alias for compatibility');
    assert.ok(libraryPayload.items.some((item) => item.title === 'فيلم smoke'), 'library API returns scanned media items');

    res = await request(base, '/api/library/browse');
    assert.equal(res.status, 200);
    const browseRoot = await res.json();
    assert.ok(browseRoot.entries.some((entry) => String(entry.sourceId) === String(sourceRow.id)), 'folder browser root shows added library source');

    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id));
    assert.equal(res.status, 200);
    const browseSource = await res.json();
    assert.ok(browseSource.entries.some((entry) => entry.type === 'folder' && entry.name === 'قسم رئيسي'), 'folder browser shows top-level folders');

    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id) + '&path=' + encodeURIComponent('قسم رئيسي/أفلام عربية'));
    assert.equal(res.status, 200);
    const browseNested = await res.json();
    assert.ok(browseNested.entries.some((entry) => entry.type === 'media' && entry.media?.title === 'فيلم smoke'), 'folder browser shows media files inside nested folders');

    res = await request(base, '/api/library/browse?search=' + encodeURIComponent('افلام عربيه'));
    assert.equal(res.status, 200);
    const browseSearch = await res.json();
    assert.ok(
      browseSearch.entries.some((entry) => entry.type === 'folder' && entry.name === 'أفلام عربية'),
      'library search finds nested folders across the full indexed library and normalizes Arabic spelling',
    );

    res = await request(base, '/api/library/browse?search=' + encodeURIComponent('فيلم smoke'));
    assert.equal(res.status, 200);
    const mediaSearch = await res.json();
    assert.ok(
      mediaSearch.entries.some((entry) => entry.type === 'media' && entry.media?.title === 'فيلم smoke'),
      'library search finds nested media without opening each parent folder',
    );

    res = await request(base, `/api/media/${mediaId}`);
    assert.equal(res.status, 200);
    const mediaDetails = await res.json();
    assert.equal(mediaDetails.id, mediaId, 'media details API returns the media item directly for the web player');

    // Viewer accounts are persistent LAN profiles with server-side favorites and messages.
    res = await request(base, '/api/viewer/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'مشاهد الاختبار', phone: '777000111', email: 'viewer@example.test' }),
    });
    assert.equal(res.status, 200, 'viewer can create a simple profile');
    const viewerCookies = responseCookies(res, ['manara_user', 'manara_viewer']);
    assert.match(viewerCookies, /manara_user=/, 'signup creates a persistent account session');

    res = await request(base, '/api/viewer/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'مشاهد الاختبار', phone: '777000111' }),
    });
    assert.equal(res.status, 400, 'duplicate profile registration is rejected');

    res = await request(base, '/api/viewer/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'اسم غير صحيح', phone: '777000111' }),
    });
    assert.equal(res.status, 401, 'viewer sign-in verifies both name and phone');

    res = await request(base, '/api/viewer/state', { headers: { Cookie: viewerCookies } });
    assert.equal(res.status, 200);
    let accountState = await res.json();
    assert.equal(accountState.account.name, 'مشاهد الاختبار', 'viewer state exposes the signed-in profile');
    assert.equal(accountState.permissions.manageLibrary, false, 'normal viewers never receive library management permission');

    res = await request(base, '/api/viewer/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookies },
      body: JSON.stringify({ list: 'favorites', mediaId, active: true }),
    });
    assert.equal(res.status, 200);
    accountState = await res.json();
    assert.ok(accountState.favoriteIds.includes(String(mediaId)), 'favorite id is stored server-side');
    assert.ok(accountState.favorites.some((item) => String(item.id) === String(mediaId)), 'favorite response contains playable media details');

    res = await request(base, '/api/viewer/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookies },
      body: JSON.stringify({ message: 'أرجو إضافة محتوى جديد', context: 'smoke test' }),
    });
    assert.equal(res.status, 200, 'signed-in viewer can message the network owner');
    res = await request(base, '/api/viewer/messages', { headers: { Cookie: viewerCookies } });
    assert.equal(res.status, 200);
    const ownMessages = await res.json();
    assert.equal(ownMessages.messages.length, 1, 'viewer can see their own message history');
    assert.equal(ownMessages.messages[0].message, 'أرجو إضافة محتوى جديد');
    res = await request(base, '/api/viewer/messages');
    assert.equal(res.status, 401, 'message history is private to signed-in viewers');

    res = await request(base, '/api/viewer/state', { headers: { Cookie: `${viewerCookies}; ${auth.Cookie}` } });
    assert.equal(res.status, 200);
    const adminViewerState = await res.json();
    assert.equal(adminViewerState.permissions.manageLibrary, true, 'an authenticated admin gets contextual upload permission in the viewer library');

    const uploadName = 'uploaded-smoke.mp4';
    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({
      sourceId: String(sourceRow.id),
      path: 'قسم رئيسي/أفلام عربية',
      name: uploadName,
    }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...auth },
      body: Buffer.from('uploaded smoke video'),
    });
    assert.equal(res.status, 200, 'admin can upload directly into the currently browsed folder');
    assert.ok(fs.existsSync(path.join(nestedDir, uploadName)), 'uploaded file is written inside the selected library folder');
    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id) + '&path=' + encodeURIComponent('قسم رئيسي/أفلام عربية'));
    const browseAfterUpload = await res.json();
    assert.ok(browseAfterUpload.entries.some((entry) => entry.type === 'media' && entry.media?.title === 'uploaded-smoke'), 'uploaded media appears immediately in folder browsing');

    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({
      sourceId: String(sourceRow.id),
      path: 'قسم رئيسي/أفلام عربية',
      name: 'uploaded-legacy.wmv',
    }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...auth },
      body: Buffer.from('uploaded legacy video'),
    });
    assert.equal(res.status, 200, 'admin can upload legacy Windows video formats too');
    const legacyUpload = await res.json();

    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({
      sourceId: String(sourceRow.id),
      path: 'قسم رئيسي/أفلام عربية',
      name: 'uploaded-legacy.ass',
    }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...auth },
      body: Buffer.from('Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,مرحبا'),
    });
    assert.equal(res.status, 200, 'admin can upload ASS subtitle companion files');

    const scenicImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2MsAAAAASUVORK5CYII=', 'base64');
    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({
      sourceId: String(sourceRow.id),
      path: 'قسم رئيسي/أفلام عربية',
      name: 'scenic-photo.png',
    }), {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', ...auth },
      body: scenicImage,
    });
    assert.equal(res.status, 200, 'admin can upload standalone image media');
    const scenicUpload = await res.json();
    assert.equal(scenicUpload.media?.kind, 'image', 'standalone image uploads become library media');

    res = await request(base, '/api/library/browse?sourceId=' + encodeURIComponent(sourceRow.id) + '&path=' + encodeURIComponent('قسم رئيسي/أفلام عربية'));
    const browseAfterImageUpload = await res.json();
    const scenicEntry = browseAfterImageUpload.entries.find((entry) => entry.type === 'media' && entry.media?.title === 'scenic-photo');
    assert.ok(scenicEntry, 'uploaded images appear immediately in folder browsing');

    res = await request(base, `/api/media/${scenicEntry.media.id}`);
    assert.equal(res.status, 200, 'image media items expose details to the viewer');
    const scenicDetails = await res.json();
    assert.equal(scenicDetails.kind, 'image');

    res = await request(base, `/media/${scenicDetails.id}`);
    assert.equal(res.status, 200, 'uploaded image media can be served to viewers');
    assert.match(String(res.headers.get('content-type') || ''), /^image\/png\b/, 'image media is served with the correct MIME type');

    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({
      sourceId: String(sourceRow.id),
      path: 'قسم رئيسي/أفلام عربية',
      name: 'cover.jpg',
    }), {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', ...auth },
      body: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgP/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdAAr/2Q==', 'base64'),
    });
    assert.equal(res.status, 200, 'admin can still upload cover artwork companions');
    const coverUpload = await res.json();
    assert.equal(coverUpload.media ?? null, null, 'artwork-style image names stay as companions instead of cluttering the library');

    res = await request(base, `/api/media/${legacyUpload.media.id}`);
    assert.equal(res.status, 200, 'uploaded legacy media exposes refreshed details after subtitle scans');
    const legacyUploaded = await res.json();
    assert.equal(legacyUploaded.title, 'uploaded-legacy', 'uploaded legacy media stays indexed after a follow-up scan');
    const legacySubtitle = db.listSubtitles(legacyUpload.media.id).find((sub) => String(sub.path || '').endsWith('.ass'));
    assert.ok(legacySubtitle, 'uploaded ASS companion files attach to their media item');

    res = await request(base, `/sub/${legacySubtitle.id}`);
    assert.equal(res.status, 200, 'uploaded ASS subtitles are exposed through the subtitle endpoint');
    const assBody = await res.text();
    assert.match(String(res.headers.get('content-type') || ''), /^text\/vtt\b/, 'ASS subtitles are converted to VTT for browsers');
    assert.match(assBody, /^WEBVTT/m, 'ASS subtitle delivery uses VTT output');
    assert.match(assBody, /00:00:00\.000 --> 00:00:02\.000/, 'ASS subtitle timestamps are normalized for HTML5 playback');
    assert.match(assBody, /مرحبا/, 'ASS subtitle text survives conversion');

    res = await request(base, '/api/admin/library/upload?' + new URLSearchParams({ sourceId: String(sourceRow.id), path: '', name: 'blocked.mp4' }), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('no auth'),
    });
    assert.equal(res.status, 401, 'library upload requires an authenticated admin session');
    assert.ok(Array.isArray(mediaDetails.subtitles), 'media details include subtitles array');

    res = await request(base, '/api/admin/iptv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ name: 'Smoke IPTV HD', url: 'https://example.com/live.m3u8', category: 'اختبار' }),
    });
    assert.equal(res.status, 200);
    const iptvCreated = await res.json();

    // The HTTP importer must keep a channel manifest intact, require admin
    // authentication and reject an entire invalid batch before persistence.
    const previewBody = { url: `${cloudUpstreamBase}/cloud/index.m3u8` };
    res = await request(base, '/api/admin/iptv/import/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(previewBody),
    });
    assert.equal(res.status, 401);
    res = await request(base, '/api/admin/iptv/import/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(previewBody),
    });
    assert.equal(res.status, 200);
    const streamPreview = await res.json();
    assert.equal(streamPreview.sourceType, 'stream');
    assert.equal(streamPreview.channels.length, 1);
    assert.equal(streamPreview.channels[0].url, previewBody.url);
    const channelCount = db.listIptv().length;
    res = await request(base, '/api/admin/iptv/import/commit', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ channels: [streamPreview.channels[0], { name: 'invalid', url: '/temporary.ts' }] }),
    });
    assert.equal(res.status, 400);
    assert.equal(db.listIptv().length, channelCount, 'invalid batches cannot partially import');
    res = await request(base, '/api/admin/iptv', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ name: 'invalid', url: 'file:///private/stream.ts' }),
    });
    assert.equal(res.status, 400, 'manual sources require an absolute HTTP(S) URL');

    res = await request(base, `/api/admin/iptv/${iptvCreated.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ name: 'Smoke IPTV FHD', category: 'اختبار معدل', transferLimitBytes: 4096 }),
    });
    assert.equal(res.status, 200);
    const iptvUpdated = await res.json();
    assert.equal(iptvUpdated.name, 'Smoke IPTV FHD');
    assert.equal(iptvUpdated.category, 'اختبار معدل');

    res = await request(base, `/iptv/${iptvCreated.id}/index.m3u8`);
    assert.notEqual(res.status, 404, 'IPTV proxy accepts the player /index.m3u8 route');

    res = await request(base, '/api/viewer/state');
    assert.equal(res.status, 200);
    viewerState = await res.json();
    assert.ok(viewerState.iptv.some((c) => c.name === 'Smoke IPTV FHD'), 'viewer state exposes enabled IPTV');
    assert.ok(viewerState.channels.some((c) => c.name === 'Smoke IPTV FHD'), 'viewer live channels include IPTV');

    res = await request(base, '/api/admin/state', { headers: auth });
    assert.equal(res.status, 200);
    const adminWithCloud = await res.json();
    assert.equal(adminWithCloud.cloudIptv.find((c) => c.id === 'cloud-smoke').enabled, false, 'admin state reflects local cloud IPTV override state');
    assert.equal(adminWithCloud.iptvPolicy.cloudIptvRefreshMinutes, 3, 'admin state exposes cloud IPTV refresh policy');

    res = await request(base, '/api/admin/iptv-policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({ cloudIptvRefreshMinutes: 7, iptvGlobalLimitBytes: 123456 }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).policy.cloudIptvRefreshMinutes, 7);

    res = await request(base, '/api/admin/state', { headers: auth });
    assert.equal(res.status, 200);
    const adminWithPolicy = await res.json();
    assert.equal(adminWithPolicy.iptvPolicy.cloudIptvRefreshMinutes, 7, 'updated cloud IPTV refresh policy persists in admin state');
    assert.equal(adminWithPolicy.iptvPolicy.iptvGlobalLimitBytes, 123456, 'updated global IPTV limit persists in admin state');

    res = await request(base, '/api/admin/iptv/cloud-smoke/toggle', { method: 'POST', headers: auth });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).enabled, true);

    res = await request(base, '/api/viewer/state');
    assert.equal(res.status, 200);
    viewerState = await res.json();
    assert.ok(viewerState.iptv.some((c) => c.name === 'Cloud Smoke IPTV HD'), 'viewer state exposes enabled cloud IPTV');

    const cloudPlaylistHitsBeforePlayback = cloudPlaylistHits;
    res = await request(base, '/iptv/cloud-smoke/index.m3u8');
    assert.equal(res.status, 200, 'cloud IPTV proxy accepts the player /index.m3u8 route');
    const cloudPlaylist = await res.text();
    assert.equal(cloudPlaylistHits - cloudPlaylistHitsBeforePlayback, 1, 'cloud IPTV playback fetches its playlist from upstream once');
    assert.match(cloudPlaylist, /\/iptv\/cloud-smoke\/seg\?t=/, 'cloud IPTV playlist uses local segment proxy URLs');
    assert.doesNotMatch(cloudPlaylist, /\/cloud\/seg-1\.ts/, 'cloud IPTV playlist must not expose the upstream segment path');
    assert.doesNotMatch(cloudPlaylist, new RegExp(String(cloudUpstream.address().port)), 'cloud IPTV playlist must not expose the provider host or port');

    res = await request(base, '/api/admin/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body: JSON.stringify({
        name: 'Smoke Camera',
        source: { type: 'screen', id: '' },
        audioDeviceId: 'none',
        enabled: true,
        autoStart: true,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).name, 'Smoke Camera');

    res = await request(base, '/api/admin/channels', { headers: auth });
    assert.equal(res.status, 200);
    assert.ok((await res.json()).channels.length >= 2);

    // Reports JSON exposes numeric metrics the admin dashboard renders as tiles.
    res = await request(base, '/api/admin/reports', { headers: auth });
    assert.equal(res.status, 200);
    const reports = await res.json();
    assert.equal(typeof reports.totalMedia, 'number', 'reports expose numeric metrics');
    assert.equal(typeof reports.activeSessions, 'number');
    assert.equal(typeof reports.iptvAverageUpstreamTtfbMs, 'number', 'reports expose average IPTV provider latency');
    assert.equal(typeof reports.iptvMaxUpstreamTtfbMs, 'number', 'reports expose maximum IPTV provider latency');
    assert.equal(typeof reports.iptvMaxSegmentFirstByteMs, 'number', 'reports expose IPTV first-video-byte latency');

    // Seed an access log with Arabic text so the CSV export exercises escaping
    // and UTF-8 handling exactly as a real viewing report would.
    db.addAccessLog({ ip: '10.0.0.5', action: 'media', targetType: 'media', targetId: '1', targetName: 'فيلم تجريبي', bytes: 2048, status: 200 });

    // CSV export must be Windows/Excel-safe: UTF-8 BOM + CRLF line endings so
    // Arabic report data is not garbled when opened on Windows. The BOM must be
    // asserted on the raw bytes because response.text() strips a leading BOM.
    res = await request(base, '/api/admin/reports/views.csv', { headers: auth });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/csv/);
    assert.match(res.headers.get('content-disposition') || '', /attachment/);
    const csvBytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(csvBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]), 'CSV must start with a UTF-8 BOM for Excel on Windows');
    const csv = csvBytes.toString('utf8');
    assert.ok(csv.includes('\r\n'), 'CSV must use CRLF line endings');
    assert.match(csv, /time,action,ip,targetType,targetId,targetName,bytes,status/);
    assert.ok(csv.includes('فيلم تجريبي'), 'Arabic report text must survive the CSV export intact');

    // Admin export endpoints stay behind authentication.
    res = await request(base, '/api/admin/reports/views.csv');
    assert.equal(res.status, 401);

    res = await request(base, '/api/admin/state');
    assert.equal(res.status, 401);
  } finally {
    await signaling.close();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => cloudUpstream.close(resolve));
  }
  console.log('WIVA smoke test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
