// Real FFmpeg integration with owned synthetic media, including silent input.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createCompatibility } = require('../library/iptv-compatible.cjs');
const executable = process.env.FFMPEG_PATH || require('@ffmpeg-installer/ffmpeg').path;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiva-adaptive-test-'));
function run(args, cwd = root) {
  const result = spawnSync(executable, ['-hide_banner', '-nostdin', '-y', ...args], {
    cwd, windowsHide: true, encoding: 'utf8', timeout: 60000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr?.slice(-2400));
  return result.stderr;
}
async function main() {
  let manager, server;
  try {
    run(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '22', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', 'audio.ts']);
    run(['-i', 'audio.ts', '-an', '-c:v', 'copy', 'silent.ts']);
    server = http.createServer((req, res) => {
      const file = req.url === '/audio.ts' ? 'audio.ts' : req.url === '/silent.ts' ? 'silent.ts' : '';
      if (!file) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      fs.createReadStream(path.join(root, file)).pipe(res);
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    manager = createCompatibility({ idleMs: 120000, tempRoot: root });
    for (const name of ['audio', 'silent']) {
      const url = `http://127.0.0.1:${server.address().port}/${name}.ts`;
      const session = await manager.prepare({ id: name, url }, url, false);
      const [exitCode] = await once(session.child, 'close');
      assert.equal(exitCode, 0, `${name}: adaptive encoder exits successfully`);
      const master = fs.readFileSync(path.join(session.dir, 'index.m3u8'), 'utf8');
      assert.equal((master.match(/#EXT-X-STREAM-INF/g) || []).length, 3);
      for (let level = 0; level < 3; level++) {
        const variant = `variant${level}.m3u8`;
        const playlist = fs.readFileSync(path.join(session.dir, variant), 'utf8');
        assert.ok((playlist.match(/#EXTINF/g) || []).length >= 9, 'each quality has a safety window');
        const decoded = run(['-i', variant, '-t', '1', '-f', 'null', '-'], session.dir);
        assert.match(decoded, /Video: h264/);
        if (name === 'audio') assert.match(decoded, /Audio: aac/);
        else assert.doesNotMatch(decoded, /Audio:/);
      }
    }
    console.log('WIVA real adaptive H264/AAC and silent-input decode tests passed');
  } finally {
    manager?.close();
    if (server) { server.closeAllConnections(); await new Promise(r => server.close(r)); }
    // Compatibility cleanup is asynchronous on Windows; allow directory handles
    // to close before removing this test-owned temporary root.
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
