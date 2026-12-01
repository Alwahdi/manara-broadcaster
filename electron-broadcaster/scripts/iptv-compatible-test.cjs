const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const { createCompatibility } = require('../library/iptv-compatible.cjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForIdle(manager) {
  const deadline = Date.now() + 12000;
  while (manager.status().length && Date.now() < deadline) await sleep(50);
  assert.equal(manager.status().length, 0, 'workers stop after the idle deadline and cleanup timer tick');
}

async function main() {
  let probes = 0, workers = 0, kills = 0, failProbe = false;
  const children = [];
  const launch = (_exe, args, options) => {
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => { if (child.exitCode !== null) return; kills++; child.exitCode = 1; setImmediate(() => child.emit('close', 1)); };
    children.push(child);
    if (args.includes('null')) {
      probes++;
      setTimeout(() => {
        if (!failProbe) child.stderr.write(`Input #0\n Video: ${/compatible|remux/.test(args[args.indexOf('-i') + 1]) ? 'h264' : 'hevc'} (Main), yuv420p\n Audio: ${args[args.indexOf('-i') + 1].includes('remux') ? 'ac3' : 'aac'} (LC)\nStream mapping:\n`);
        child.exitCode = 0;
        child.emit('close', 0);
      }, 15);
    } else {
      workers++;
      fs.writeFileSync(path.join(options.cwd, 'index.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000\nvariant0.m3u8\n');
      for(let i=0;i<3;i++)fs.writeFileSync(path.join(options.cwd,`variant${i}.m3u8`),'#EXTM3U\n'+ '#EXTINF:2,\nsegment0_000000000.ts\n'.repeat(10));
      fs.writeFileSync(path.join(options.cwd, 'segment000000001.ts'), Buffer.alloc(188));
      assert.ok(args.includes('libx264') || args.includes('copy'), 'video is encoded or remuxed explicitly');
      assert.ok(args.includes('aac'), 'audio is normalized for browser playback');
      assert.equal(args.filter((a) => a === '-i').length, 1, 'one input per worker');
    }
    return child;
  };
  const manager = createCompatibility({ spawn: launch, executable: () => 'fake', idleMs: 5000, maxSessions: 2 });
  const channel = { id: 'owned-test', url: 'http://example.invalid/live.m3u8' };
  try {
    const sessions = await Promise.all(Array.from({ length: 200 }, () => manager.prepare(channel, 'unsupported', false)));
    assert.equal(probes, 1, 'concurrent viewers share the pending codec inspection');
    assert.equal(workers, 1, 'concurrent viewers share one conversion');
    assert.ok(sessions.every((s) => s === sessions[0]));
    const alias=await manager.prepare({...channel,id:'cloud-alias'},'unsupported',false);
    assert.equal(alias,sessions[0],'identical local/cloud sources share one worker');
    for(let i=0;i<3;i++) fs.writeFileSync(path.join(alias.dir,`variant${i}.m3u8`),'#EXTM3U\n#EXTINF:2,\nsegment0_000000000.ts\n');
    assert.equal(manager.status()[0].bufferedSeconds,2);
    let redirected=false;
    const response={destroyed:false,writableEnded:false,writeHead(code){redirected=code===302;},end(){}};
    const pending=manager.serve(channel,'playback.m3u8',{}, {socket:{localPort:8787}},response,'/iptv/owned-test',{});
    await sleep(100);
    assert.equal(redirected,false,'wait for all qualities to have the safety buffer');
    for(let i=0;i<3;i++) fs.writeFileSync(path.join(alias.dir,`variant${i}.m3u8`),'#EXTM3U\n'+'#EXTINF:2,\nsegment0_000000000.ts\n'.repeat(10));
    await pending;
    assert.equal(redirected,true,'ready local output becomes playable');
    assert.equal(workers,1,'buffering viewers reuse their worker');
    const old = sessions[0];
    const changed = await manager.prepare({ ...channel, url: 'http://example.invalid/changed.m3u8' }, 'unsupported', false);
    assert.notEqual(old.id, changed.id, 'source edits invalidate segment generations');
    assert.ok(old.disposed && kills > 0, 'the old source is stopped');
    const direct = await manager.prepare({ id: 'direct', url: 'http://example.invalid/direct.m3u8' }, 'compatible', false);
    assert.ok(direct?.transcoded, 'all sources produce a normalized adaptive relay');
    await waitForIdle(manager);
    await manager.prepare({id:'occupy',url:'http://example.invalid/occupy'},'unsupported',true);
    await manager.prepare({ id: 'second', url: 'http://example.invalid/second.m3u8' }, 'unsupported', true);
    await assert.rejects(manager.prepare({ id: 'capacity', url: 'http://example.invalid/capacity.m3u8' }, 'unsupported', true), /capacity/);
    await waitForIdle(manager);
    assert.equal(manager.status().length, 0, 'workers stop without viewer demand');
    const remuxChannel = { id: 'remux', url: 'http://example.invalid/remux.m3u8' };
    const remux = await manager.prepare(remuxChannel, 'remux', false);
    assert.equal(remux.transcoded,true,'supported codecs still normalize the media clock');
    const upgraded = await manager.prepare(remuxChannel, 'remux', true);
    assert.equal(upgraded,remux,'already normalized video reuses its worker');
    await waitForIdle(manager);
    const longOrigin = { id: 'long', url: 'http://example.invalid/long.m3u8' };
    const longSession = await manager.prepare(longOrigin, 'compatible', false, async () => 10);
    let longRedirect;
    const longResponse = { destroyed: false, writableEnded: false,
      writeHead(code, headers) { assert.equal(code, 302); longRedirect = headers.Location; }, end() {} };
    const longPending = manager.serve(longOrigin, 'playback.m3u8', {}, { socket: { localPort: 8787 } }, longResponse, '/iptv/long', {});
    await sleep(240);
    assert.equal(longRedirect, undefined, 'long live sources need more than the usual 18-second window');
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(longSession.dir, `variant${i}.m3u8`), '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' + '#EXTINF:2,\nsegment0_000000000.ts\n'.repeat(20));
    }
    await longPending;
    assert.match(longRedirect, /\/index\.m3u8$/);
    let variant;
    await manager.serve(longOrigin, `compat/${longSession.id}/variant0.m3u8`, {}, {}, {
      destroyed: false, writeHead(code) { assert.equal(code, 200); },
    }, '/iptv/long', { touch() {}, write(body) { variant = body.toString(); } });
    assert.match(variant, /^#EXT-X-START:TIME-OFFSET=-40$/m, 'viewers start farther behind the local live edge');
    failProbe = true;
    const failed = { id: 'empty', url: 'http://example.invalid/empty.m3u8' };
    await assert.rejects(manager.prepare(failed, 'unsupported', false), /no_video/);
    failProbe = false;
    const retried = await manager.prepare(failed, 'unsupported', false);
    assert.ok(retried, 'an empty/failed probe is retried instead of cached');
    assert.ok(manager.fingerprint(channel) !== manager.fingerprint({ ...channel, headers: { Referer: 'changed' } }), 'header changes invalidate the source');
    assert.equal(manager.fingerprint({...channel,headers:{Referer:'same',Accept:'video'}}),manager.fingerprint({...channel,headers:{accept:'video',referer:'same'}}),'equivalent effective headers share a source');
    assert.notEqual(manager.fingerprint(channel),manager.fingerprint({...channel,transferLimitBytes:100000}),'different channel quotas do not share an ingest');
  } finally { manager.close(); }
  await sleep(100);
  assert.ok(children.every((c) => c.exitCode !== null), 'shutdown closes all decoders');
  console.log('WIVA IPTV compatibility lifecycle tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });

