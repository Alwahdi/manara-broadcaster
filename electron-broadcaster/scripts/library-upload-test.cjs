const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const db = require('../library/db.cjs');
const { createHandler } = require('../library/media-server.cjs');
const { startSignalingServer } = require('../server/signaling.cjs');

async function until(check) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (check()) return;
    await sleep(25);
  }
  assert.fail('Timed out waiting for upload state');
}

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wiva-upload-test-'));
  const source = path.join(work, 'library');
  const nestedName = 'ملفات جديدة';
  const nested = path.join(source, nestedName);
  const excluded = path.join(source, 'excluded');
  const outside = path.join(work, 'outside');
  for (const dir of [nested, excluded, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(source, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  db.init(path.join(work, 'test.db'), { broadcast: [], iptv: [] });
  db.addPath(source, 'mixed', 0, { excludePaths: [excluded] });
  const sourceId = String(db.listPaths()[0].id);
  const token = Buffer.from('upload-test:owned-fixture').toString('base64');
  const auth = { Authorization: `Basic ${token}` };
  const handler = createHandler({
    getPlatformStatus: () => ({ state: 'active', features: { media: true, webAdmin: true } }),
    verifyAdminCredentials: ({ username, password }) => username === 'upload-test' && password === 'owned-fixture',
    startLibraryScan: () => { throw new Error('fixture scan unavailable'); },
  });
  const server = startSignalingServer({ port: 0, mediaHandler: handler });
  await until(() => server.address());
  const base = `http://127.0.0.1:${server.port}`;
  const uploadUrl = (name, destination = '') => `${base}/api/admin/library/upload?${new URLSearchParams({ sourceId, path: destination, name })}`;
  const post = (name, body, destination = '', headers = auth) => fetch(uploadUrl(name, destination), { method: 'POST', headers, body });
  const browse = (params, headers) => fetch(`${base}/api/library/browse?${new URLSearchParams(params)}`, { headers }).then(r => r.json());
  try {
    const managed = await browse({ sourceId, manage: '1' }, auth);
    assert.ok(managed.entries.some(row => row.path === nestedName), 'admins can find empty upload folders');
    assert.ok((await browse({ manage: '1' }, auth)).entries.some(row => row.path === nestedName), 'empty folders are reachable directly from the admin landing page');
    const viewers = await browse({ sourceId, manage: '1' });
    assert.ok(viewers.entries.every(row => row.path !== nestedName), 'admin folders are not shared with viewers or through the browse cache');
    assert.equal((await post('visitor.txt', 'no', '', {})).status, 401);
    assert.equal((await post('foreign.txt', 'no', '', { ...auth, Origin: 'http://example.invalid' })).status, 403);
    assert.equal((await post('excluded.txt', 'no', 'excluded')).status, 403);
    assert.equal((await post('outside.txt', 'no', 'outside-link')).status, 403);
    assert.equal((await post('outside.txt', 'no', '../outside')).status, 403);
    assert.equal((await post('missing.txt', 'no', 'missing')).status, 404);
    assert.equal((await post('unapproved.exe', 'no')).status, 400);
    assert.equal((await post('NUL.txt', 'no')).status, 400);
    assert.equal((await post('empty.txt', '')).status, 400);

    const scanStarted = Date.now();
    const uploaded = await post('ملف الاستراحة.txt', 'محتوى محفوظ', '', { ...auth, Origin: base });
    assert.equal(uploaded.status, 200);
    const result = await uploaded.json();
    assert.equal(result.scan, null, 'a failed optional rescan does not turn a saved file into an upload failure');
    assert.equal(db.deleteMissingForSource(sourceId, [], scanStarted), 0);
    assert.ok((await browse({})).entries.some(row => row.media?.id === result.media.id));
    assert.equal(await (await fetch(`${base}/media/${result.media.id}`)).text(), 'محتوى محفوظ');

    const payload = Buffer.alloc(16 * 1024 * 1024, 0x51);
    const video = await post('مقطع.mp4', payload, nestedName);
    assert.equal(video.status, 200);
    const videoResult = await video.json();
    assert.equal(videoResult.bytes, payload.length);
    const chunk = await fetch(`${base}/media/${videoResult.media.id}`, { headers: { Range: 'bytes=0-127' } });
    assert.equal(chunk.status, 206);
    assert.deepEqual(Buffer.from(await chunk.arrayBuffer()), payload.subarray(0, 128));
    assert.ok((await browse({ sourceId, path: nestedName })).entries.some(row => row.media?.id === videoResult.media.id));

    const clashes = await Promise.all([post('same.txt', 'first'), post('same.txt', 'second')]);
    assert.deepEqual(clashes.map(response => response.status).sort(), [200, 409]);
    const savedIndex = clashes.findIndex(response => response.status === 200);
    assert.equal(fs.readFileSync(path.join(source, 'same.txt'), 'utf8'), ['first', 'second'][savedIndex]);
    const subtitle = await post('مقطع.srt', '1\n00:00:00,000 --> 00:00:01,000\nترجمة', nestedName);
    assert.equal(subtitle.status, 200);
    assert.equal((await subtitle.json()).media, null, 'sidecar files do not appear as standalone media');

    const unfinished = http.request(uploadUrl('incomplete.mp4', nestedName), {
      method: 'POST', headers: { ...auth, 'Content-Length': 1024 * 1024 },
    });
    unfinished.on('error', () => {});
    unfinished.write(Buffer.alloc(64 * 1024));
    const hasTemp = () => fs.readdirSync(nested).some(name => name.startsWith('.wiva-upload-'));
    await until(hasTemp);
    unfinished.destroy();
    await until(() => !hasTemp());
    assert.ok(!fs.existsSync(path.join(nested, 'incomplete.mp4')));
    assert.deepEqual(fs.readdirSync(outside), []);
    console.log('WIVA library upload passed: auth, destinations, 16 MiB streaming, immediate visibility, ranges, duplicates, sidecars and interruption');
  } finally {
    await server.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
