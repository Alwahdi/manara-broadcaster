const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const db=require('../library/db.cjs');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wiva-telemetry-')),file=path.join(dir,'manara-admin-state.json'),rename=fs.renameSync;let writes=0;
 try {
  db.init(path.join(dir,'library.db'),{broadcast:[],iptv:[]});
  fs.renameSync=function(a,b){if(b===file)writes++;return rename.apply(this,arguments);};
  for(let i=0;i<1000;i++){const ip='fixture-'+i%200;db.touchSession({ip,targetId:'owned',targetType:'iptv'});db.addSessionBytes(ip,1000);db.addAccessLog({ip,action:'iptv',bytes:1000});}
  for(let i=0;i<200;i++)db.viewerState('owned-'+i);
  assert.equal(writes,0);assert.equal(db.listSessions().reduce((n,s)=>n+s.bytes,0),1000000);
  await new Promise(r=>setTimeout(r,1200));assert.equal(writes,1);
  db.addSessionBytes('fixture-0',7);db.addBlock({type:'ip',identifier:'owned-block'});assert.equal(writes,2);
  const saved=JSON.parse(fs.readFileSync(file));assert.equal(saved.sessions['fixture-0'].bytes,5007);assert.ok(saved.blocks.some(b=>b.identifier==='owned-block'));
  db.updateViewerList('owned-0','favorites','owned-media',true);assert.ok(JSON.parse(fs.readFileSync(file)).viewers['owned-0'].favorites.includes('owned-media'));
  console.log('WIVA batched telemetry and durable security/favorites passed');
 } finally {fs.renameSync=rename;fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
