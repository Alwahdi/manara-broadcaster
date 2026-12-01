const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const executable = process.env.FFMPEG_PATH || require('@ffmpeg-installer/ffmpeg').path;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiva-timestamp-test-'));
function run(args) {
  const result = spawnSync(executable, ['-hide_banner', '-nostdin', '-y', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr?.slice(-2000));
  return result.stderr;
}
try {
  for (const [name, offset] of [['a', 0], ['b', 7]]) run(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25',
    '-t', '2', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-g', '25', '-bf', '0',
    '-output_ts_offset', String(offset), '-f', 'mpegts', `${name}.ts`]);
  fs.writeFileSync(path.join(root, 'input.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n');
  const results = {};
  for (const [name, args] of [['copy', ['-c:v', 'copy']],
    ['normalized', ['-vf', 'setpts=N/(25*TB)', '-c:v', 'libx264', '-threads', '1', '-preset', 'ultrafast']]]) {
    run(['-i', 'input.m3u8', ...args, '-f', 'mpegts', `${name}.ts`]);
    const log = run(['-i', `${name}.ts`, '-vf', 'showinfo', '-f', 'null', '-']);
    const pts = [...log.matchAll(/pts_time:([\d.]+)/g)].map(row => Number(row[1]));
    assert.ok(pts.length >= 90, 'the fixture keeps its source frames');
    results[name] = Math.max(...pts.slice(1).map((value, i) => value - pts[i]));
  }
  assert.ok(results.copy > 1, 'fixture contains a visible source timestamp hole');
  assert.ok(results.normalized < 0.1, 'normalized frame clock removes the timestamp hole');
  console.log('WIVA timestamp-hole regression passed', results);
} finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
