'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'wiva-insights-'));
const db = require('../library/db.cjs');
const media = require('../library/media-server.cjs');
const telemetry = require('../library/insights.cjs');
const { startSignalingServer } = require('../server/signaling.cjs');

async function test() {
  process.env.WIVA_INSIGHTS_ENABLED='1';
  process.env.WIVA_INSIGHTS_HOST='1';
  process.env.WIVA_INSIGHTS_URL='invalid';
  delete process.env.WIVA_INSIGHTS_TOKEN;
  db.init(path.join(dir,'test.db'),{broadcast:[],iptv:[]});
  const diag=db.diagnostics();
  const lifecycle = new EventEmitter();
  const original=global.setInterval;
  let sample;
  global.setInterval=(fn,ms,...args)=>{
    if(ms===60000) sample=fn;
    return original(fn,ms,...args);
  };
  let bytes=0;
  try {
    telemetry.monitor(diag,()=>({channel:{totalUpstreamBytes:bytes,totalDownstreamBytes:2*bytes,viewers:1}}),lifecycle);
  } finally {global.setInterval=original;}
  const live=startSignalingServer({port:0,mediaHandler:media.createHandler()});
  let separate;
  try {
    for(let i=0;i<50 && !live.address();i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(live.address());
    async function check(port) {
      const origin='http://127.0.0.1:'+port;
      const url=origin+'/api/insights';
      assert.equal((await (await fetch(url)).json()).enabled,true);
      const send=(source,body)=>fetch(url,{method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(body)});
      assert.equal((await send('https://other.invalid',{views:1})).status,403);
      assert.equal((await send(origin,{cpuPct:10})).status,400);
      assert.equal((await send(origin,{views:1,stalls:1,waitMs:1300})).status,202);
    }
    await check(live.port);
    bytes=4096;
    await sample();
    const store=telemetry.get(diag);
    assert.equal(store.summary().upstreamKB,4);
    assert.equal(store.summary().downstreamKB,8);
    assert.equal(store.summary().samples,1);
    separate=media.start(0);
    if (!separate.server.listening) await once(separate.server,'listening');
    await check(separate.server.address().port);
    assert.equal(store.summary().views,2);
    assert.equal(store.summary().waitMs,2600);
    assert.equal(store.summary().samples,1);
    assert.equal(store.delivery().pending,1);
    assert.equal(store.delivery().state,'authorization');
    console.log('Both layouts passed; one host sampler, two viewer reports, queued offline.');
  } finally {
    lifecycle.emit('before-quit');
    await live.close();
    if(separate) await separate.close();
    try { fs.rmSync(dir,{recursive:true,force:true}); } catch {}
  }
}
test().catch(error=>{console.error(error);process.exitCode=1;});
