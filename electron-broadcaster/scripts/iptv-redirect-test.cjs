const assert=require('node:assert/strict'),http=require('node:http');
const compatibility=require('../library/iptv-compatible.cjs');
const create=compatibility.createCompatibility;
let manager;
compatibility.createCompatibility=options=>(manager=create(options));
const iptv=require('../library/iptv.cjs');
compatibility.createCompatibility=create;
(async()=>{
 const servers=[];const start=async fn=>{const s=http.createServer(fn);servers.push(s);await new Promise(r=>s.listen(0,'127.0.0.1',r));return s;};let hits=0;
 try {
  const edge=await start((req,res)=>{
   if(req.url==='/deep/master.m3u8')return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nlevel.m3u8\n');
   if(req.url==='/deep/level.m3u8'){res.writeHead(302,{Location:'/deeper/level.m3u8'});return res.end();}
   if(req.url==='/deeper/level.m3u8')return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n');
   if(req.url==='/deeper/segment.ts'){hits++;res.setHeader('Content-Type','video/mp2t');return res.end(Buffer.alloc(188,0x47));}
   if(req.url.startsWith('/private/denied.m3u8')){res.writeHead(403);return res.end();}
   if(req.url.startsWith('/short.m3u8'))return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nvideo.ts\n#EXT-X-ENDLIST\n');
   res.writeHead(404);res.end();
  });
  const origin=await start((req,res)=>{res.writeHead(302,{Location:`http://127.0.0.1:${edge.address().port}/deep/master.m3u8`});res.end();});
  const channel={id:'owned-redirect',url:`http://127.0.0.1:${origin.address().port}/start.m3u8`};
  const proxy=await start((req,res)=>{const u=new URL(req.url,'http://localhost');const sub=u.pathname.endsWith('/seg')?'seg':u.pathname.endsWith('/playback.m3u8')?'playback.m3u8':'';iptv.handleRequest(channel,sub,Object.fromEntries(u.searchParams),req,res,`http://${req.headers.host}/iptv/test`,{});});
  let url=`http://127.0.0.1:${proxy.address().port}/iptv/test/index.m3u8`;
  for(let i=0;i<3;i++){const r=await fetch(url);assert.equal(r.status,200);const b=Buffer.from(await r.arrayBuffer());if(i===2){assert.equal(b.length,188);break;}url=new URL(b.toString().split('\n').find(s=>s&&!s.startsWith('#')),url).href;}
  assert.equal(hits,1);console.log('WIVA redirected-host and nested-path HLS passed');
  const bridge=`bridge=${manager.bridgeToken}&source=${manager.fingerprint(channel)}`;
  const internal=`http://127.0.0.1:${proxy.address().port}/iptv/test/index.m3u8?${bridge}`;
  const playlist=await (await fetch(internal)).text();
  const nested=playlist.split('\n').find(s=>s&&!s.startsWith('#'));
  assert.equal(new URL(nested).searchParams.get('source'),manager.fingerprint(channel),'nested requests retain the source fence');
  channel.url='http://example.invalid/new.m3u8';
  for(const stale of [internal,nested])assert.equal((await fetch(stale)).status,409,'old decoders cannot follow a newly edited source');
  assert.equal(hits,1,'stale source requests do not fetch any new segments');
  console.log('WIVA decoder source-generation fencing passed');
  for(const [suffix,code,reason] of [['/missing.m3u8?secret=fixture',404,'source_missing'],['/private/denied.m3u8?secret=fixture',403,'source_forbidden'],['/short.m3u8',422,'source_empty']]){
   channel.url=`http://127.0.0.1:${edge.address().port}${suffix}`;
   const target=`http://127.0.0.1:${proxy.address().port}/iptv/test/playback.m3u8`;
   const stopped=await fetch(target,{signal:AbortSignal.timeout(4000)});
   assert.equal(stopped.status,code,'provider refusal or truncated playback is reported before decoder startup');
   assert.equal(stopped.headers.get('x-wiva-playback-error'),reason);
   assert.doesNotMatch(await stopped.text(),/secret=fixture|127\.0\.0\.1/);
  }
  console.log('WIVA missing, forbidden and short playlists fail early with safe status codes');
 } finally {iptv.closeCompatibility();for(const s of servers.reverse()){s.closeAllConnections();await new Promise(r=>s.close(r));}}
})().catch(e=>{console.error(e);process.exitCode=1;});
