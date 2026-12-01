// Browser compatibility sessions. Inputs go through the existing accounted IPTV
// proxy; the provider URL/headers never appear in playlists or viewer errors.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

function executable() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  return require('@ffmpeg-installer/ffmpeg').path.replace(
    `${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`,
  );
}

function createCompatibility(options = {}) {
  const launch = options.spawn || spawn;
  const getExecutable = options.executable || executable;
  const idleMs = options.idleMs || 60000;
  const waitMs = options.waitMs || 75000;
  const startupBufferSeconds = options.startupBufferSeconds ?? 18;
  const maxSessions = options.maxSessions || 4;
  const sessions = new Map();
  const probes = new Map();
  const probeChildren = new Set();
  const generations = new Map();
  const root = fs.mkdtempSync(path.join(options.tempRoot || os.tmpdir(), 'wiva-iptv-'));
  const bridgeToken = crypto.randomBytes(32).toString('hex');
  let stopped = false;
  let checkingSources = 0;
  const profiles = [
    { height: 360, width: 640, videoKbps: 200, maxKbps: 260, audioKbps: 48 },
    { height: 480, width: 854, videoKbps: 750, maxKbps: 900, audioKbps: 96 },
    { height: 720, width: 1280, videoKbps: 1800, maxKbps: 2200, audioKbps: 128 },
  ];

  function localWindow(session) {
    if (session.window && Date.now() - session.window.at < 200) return session.window;
    const levels = profiles.map((profile, index) => {
      try {
        const file = path.join(session.dir, `variant${index}.m3u8`);
        const text = fs.readFileSync(file, 'utf8');
        const seconds = [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, row) => sum + Number(row[1]), 0);
        return { height: profile.height, seconds, ageMs: Date.now() - fs.statSync(file).mtimeMs };
      } catch { return { height: profile.height, seconds: 0, ageMs: null }; }
    });
    session.window = { at: Date.now(), levels, bufferedSeconds: Math.min(...levels.map(level => level.seconds)),
      outputAgeMs: levels[0].ageMs, ready: fs.existsSync(path.join(session.dir, 'index.m3u8')) };
    return session.window;
  }

  function fingerprint(channel) {
    const headers = options.headers ? options.headers(channel) : (channel.headers || {});
    return crypto.createHash('sha256').update(JSON.stringify([
      channel.url, Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]).sort(([a], [b]) => a.localeCompare(b)),
      Math.max(0, Number(channel.transferLimitBytes) || 0),
    ])).digest('hex').slice(0, 24);
  }

  function dispose(session) {
    if (sessions.get(session.key) === session) sessions.delete(session.key);
    clearInterval(session.timer);
    session.disposed = true;
    if (session.child && session.child.exitCode === null) session.child.kill();
    const remove = () => fs.rm(session.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }, () => {});
    if (session.child && session.child.exitCode === null) session.child.once('close', remove);
    else remove();
  }

  function inspect(key, input, checkSource) {
    const cached = probes.get(key);
    if (cached && cached.until > Date.now()) return cached.promise;
    if (checkingSources + probeChildren.size + sessions.size >= maxSessions) return Promise.reject(new Error('capacity'));
    // Bound metadata as well as worker count. Failed/empty probes are not cached.
    for (const [id, row] of probes) if (row.until <= Date.now()) probes.delete(id);
    if (probes.size >= 256) probes.delete(probes.keys().next().value);
    const promise = (async () => {
      let sourceTargetSeconds = 0;
      if (checkSource) {
        checkingSources++;
        try { sourceTargetSeconds = await checkSource(startupBufferSeconds) || 0; }
        finally { checkingSources--; }
      }
      if (stopped) throw new Error('closed');
      return { ...await probeInput(input), sourceTargetSeconds };
    })();
    probes.set(key, { promise, until: Date.now() + 5 * 60 * 1000 });
    promise.catch(() => { if (probes.get(key)?.promise === promise) probes.delete(key); });
    return promise;
  }

  function probeInput(input) {
    return new Promise((resolve, reject) => {
      let log = '', done = false, child;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (error) reject(error); else resolve(value);
      };
      const timeout = setTimeout(() => { child?.kill(); finish(new Error('probe_timeout')); }, 20000);
      try {
        child = launch(getExecutable(), ['-hide_banner', '-nostdin', '-rw_timeout', '12000000',
          '-analyzeduration', '3000000', '-probesize', '3000000', '-i', input,
          '-t', '0', '-f', 'null', '-'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        probeChildren.add(child);
        child.stderr.on('data', (chunk) => { log = (log + chunk).slice(-24000); });
        child.once('error', () => finish(new Error('decoder_unavailable')));
        child.once('close', () => {
          probeChildren.delete(child);
          const inputLog = log.split('Stream mapping:')[0];
          const video = inputLog.match(/Video:\s*([\w]+)/i)?.[1]?.toLowerCase();
          const audio = inputLog.match(/Audio:\s*([\w]+)/i)?.[1]?.toLowerCase();
          if (!video) finish(new Error('no_video'));
          else {
            const detected = Number(inputLog.match(/Video:[^\r\n]*?([\d.]+) fps/i)?.[1]);
            finish(null, { video, audio, frameRate: detected >= 1 && detected <= 120 ? detected : 25 });
          }
        });
      } catch { finish(new Error('decoder_unavailable')); }
    });
  }

  async function prepare(channel, input, force, checkSource) {
    if (stopped) throw new Error('closed');
    const key = fingerprint(channel);
    generations.set(String(channel.id), key);
    if (generations.size > 256) generations.delete(generations.keys().next().value);
    // A changed source is a different generation, including when the channel ID
    // stays the same. Never allow an old worker to overwrite a new playlist.
    for (const session of sessions.values()) {
      if (session.channelIds.has(String(channel.id)) && session.key !== key) {
        session.channelIds.delete(String(channel.id));
        if (!session.channelIds.size || session.channelId === String(channel.id)) dispose(session);
      }
    }
    const existing = sessions.get(key);
    if (existing && !existing.failed && (!force || existing.transcoded)) { existing.channelIds.add(String(channel.id)); existing.lastHit = Date.now(); return existing; }
    if (existing) dispose(existing);
    const codecs = await inspect(key, input, checkSource);
    if (stopped) throw new Error('closed');
    if (generations.get(String(channel.id)) !== key) throw new Error('source_changed');
    // Every viewer uses one local ingest and a retained segment window, even
    // when the source codec already works in the browser.
    const raced = sessions.get(key);
    if (raced && !raced.failed && (!force || raced.transcoded)) { raced.channelIds.add(String(channel.id)); raced.lastHit = Date.now(); return raced; }
    if (raced) dispose(raced);
    if (sessions.size >= maxSessions) throw new Error('capacity');
    const id = crypto.randomBytes(12).toString('hex');
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    const session = { key, id, dir, channelId: String(channel.id), channelIds: new Set([String(channel.id)]), createdAt: Date.now(), lastHit: Date.now(), failed: false, disposed: false, child: null };
    // Longer origin segments arrive in bursts. Start farther back in the
    // shared 60-second window so viewers can ride through those gaps.
    const originHeadroom = Math.min(codecs.sourceTargetSeconds * 4, 42);
    session.liveStartOffset = originHeadroom > startupBufferSeconds && originHeadroom >= 24 ? originHeadroom : 0;
    // Rebuild a continuous frame clock: supported codecs can still contain
    // multi-second source timestamp holes that a stream copy preserves.
    const transcode = true;
    session.transcoded = transcode;
    session.files = new Map();
    session.cacheBytes = 0;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'warning', '-rw_timeout', '45000000',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2',
      '-fflags', '+genpts+discardcorrupt', '-dts_delta_threshold', '1',
      '-threads', '2', '-i', input];
    const split = `[0:v:0]setpts=N/(${codecs.frameRate}*TB),fps=25,split=3[low][mid][high]`;
    const scales = profiles.map((profile, index) => `[${['low', 'mid', 'high'][index]}]scale=${profile.width}:${profile.height}:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2[v${index}]`);
    args.push('-filter_complex_threads', '1', '-filter_complex', [split, ...scales].join(';'));
    for (let index = 0; index < profiles.length; index++) {
      args.push('-map', `[v${index}]`);
      if (codecs.audio) args.push('-map', '0:a:0');
    }
    args.push('-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0');
    profiles.forEach((profile, index) => {
      args.push(`-b:v:${index}`, `${profile.videoKbps}k`, `-maxrate:v:${index}`, `${profile.maxKbps}k`,
        `-bufsize:v:${index}`, `${profile.maxKbps * 2}k`);
      if (codecs.audio) args.push(`-b:a:${index}`, `${profile.audioKbps}k`);
    });
    if (codecs.audio) args.push('-af', 'asetpts=N/SR/TB', '-c:a', 'aac', '-ac', '2');
    args.push('-max_muxing_queue_size', '1024',
      '-f', 'hls', '-hls_time', '2', '-hls_list_size', '30', '-hls_delete_threshold', '10',
      '-hls_flags', 'delete_segments+temp_file+independent_segments',
      '-var_stream_map', profiles.map((_, index) => codecs.audio ? `v:${index},a:${index}` : `v:${index}`).join(' '),
      '-master_pl_name', 'index.m3u8', '-hls_segment_filename', 'segment%v_%09d.ts', 'variant%v.m3u8');
    try {
      session.child = launch(getExecutable(), args, { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      // Drain stderr without retaining provider URLs or unbounded logs.
      session.child.stderr.on('data', () => {});
      session.child.once('error', () => { session.failed = true; });
      session.child.once('close', () => { session.failed = true; });
    } catch { fs.rmSync(dir, { recursive: true, force: true }); throw new Error('decoder_unavailable'); }
    session.timer = setInterval(() => {
      let lastOutput = session.createdAt;
      try { lastOutput = fs.statSync(path.join(session.dir, 'variant0.m3u8')).mtimeMs; } catch {}
      if (session.failed || Date.now() - session.lastHit >= idleMs || Date.now() - lastOutput > 90000) dispose(session);
    }, Math.min(idleMs, 5000));
    session.timer.unref?.();
    sessions.set(key, session);
    return session;
  }

  function error(res, code = 503, reason = 'unavailable') {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
      'Retry-After': '3', 'X-Wiva-Playback-Error': reason });
    res.end({
      capacity: 'خادم البث مشغول مؤقتًا. أعد المحاولة.',
      source_missing: 'المزوّد لا يجد بث هذه القناة الآن.',
      source_forbidden: 'المزوّد رفض تشغيل هذه القناة.',
      source_empty: 'المزوّد لم يرسل بثًا قابلًا للتشغيل لهذه القناة.',
    }[reason] || 'تعذّر تجهيز صورة البث الآن. نحاول إعادة الاتصال.');
  }

  async function serve(channel, sub, query, req, res, base, hooks) {
    if (sub === 'playback.m3u8') {
      try {
        const input = `http://127.0.0.1:${req.socket.localPort}/iptv/${encodeURIComponent(channel.id)}/index.m3u8?bridge=${bridgeToken}&source=${fingerprint(channel)}`;
        const session = await prepare(channel, input, query.compat === '1', hooks.checkSource);
        if (res.destroyed) return;
        if (!session) return hooks.direct();
        const deadline = Date.now() + waitMs;
        const minimumSeconds = Math.max(startupBufferSeconds, session.liveStartOffset);
        while (!session.failed && !session.disposed && !res.destroyed && Date.now() < deadline) {
          session.lastHit = Date.now();
          const window = localWindow(session);
          if (window.bufferedSeconds >= minimumSeconds && window.ready) {
            // A unique URL isolates segment caches and late events on reconnect.
            res.writeHead(302, { Location: `${base}/compat/${session.id}/index.m3u8`, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        error(res);
      } catch (e) {
        const sourceStatus = { source_missing: 404, source_forbidden: 403, source_empty: 422 }[e.code];
        if (sourceStatus) error(res, sourceStatus, e.code);
        else error(res, 503, e.message === 'capacity' ? 'capacity' : 'unavailable');
      }
      return;
    }
    const match = /^compat\/([a-f0-9]{24})\/(index\.m3u8|variant[0-2]\.m3u8|segment[0-2]_\d{9}\.ts)$/.exec(sub);
    const session = match && [...sessions.values()].find((row) => row.id === match[1] && row.key === fingerprint(channel));
    if (!session || session.failed || session.disposed) { error(res, 503); return; }
    session.lastHit = Date.now();
    try {
      const file = path.join(session.dir, match[2]);
      const stat = await fs.promises.stat(file);
      if (stat.size > 32 * 1024 * 1024) { error(res); return; }
      let body;
      if (match[2].endsWith('.ts')) {
        let cached = session.files.get(match[2]);
        if (!cached) {
          // Coalesce disk reads and share immutable segment buffers across LAN
          // viewers. Retain at most 24 segments (32 MB) across three qualities.
          cached = { promise: fs.promises.readFile(file), bytes: stat.size };
          session.files.set(match[2], cached);
          session.cacheBytes += stat.size;
          cached.promise.catch(() => {
            const failed = session.files.get(match[2]);
            if (failed) { session.cacheBytes -= failed.bytes; session.files.delete(match[2]); }
          });
          while (session.files.size > 24 || session.cacheBytes > 32 * 1024 * 1024) {
            const oldest = session.files.keys().next().value;
            session.cacheBytes -= session.files.get(oldest).bytes;
            session.files.delete(oldest);
          }
        }
        body = await cached.promise;
      } else {
        body = await fs.promises.readFile(file);
        if (session.liveStartOffset && match[2].startsWith('variant')) {
          body = Buffer.from(body.toString('utf8').replace(/^#EXTM3U\r?\n/,
            `#EXTM3U\n#EXT-X-START:TIME-OFFSET=-${session.liveStartOffset}\n`));
        }
      }
      if (res.destroyed) return;
      hooks.touch();
      res.writeHead(200, { 'Content-Type': match[2].endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl',
        'Content-Length': body.length, 'Cache-Control': 'no-store' });
      await hooks.write(body);
    } catch { error(res); }
  }

  function close() {
    stopped = true;
    for (const session of sessions.values()) dispose(session);
    for (const child of probeChildren) child.kill();
    probeChildren.clear();
    probes.clear();
    generations.clear();
    fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }, () => {});
  }
  return { serve, close, bridgeToken, fingerprint, prepare,
    status: () => [...sessions.values()].flatMap((s) => {
      const window = localWindow(s);
      return [...s.channelIds].map(channelId => ({ channelId, ingestId: s.id, sharedChannels: s.channelIds.size, failed: s.failed, transcoded: s.transcoded,
        bufferedSeconds: window.bufferedSeconds, outputAgeMs: window.outputAgeMs, qualities: window.levels, idleMs: Date.now() - s.lastHit }));
    }) };
}

module.exports = { createCompatibility };
