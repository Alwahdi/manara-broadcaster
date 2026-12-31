import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { playback } from '../webui/src/insights/collect.ts';
import { batch,metrics } from '../../wiva-cloud/src/insights/validate.ts';
import store from '../library/insights.cjs';

test('client and admin copies stay identical',()=>{
  for (const name of ['Choice.tsx','Summary.tsx','collect.ts','Pulse.tsx','analysis.ts']) {
    const read = p => readFileSync(new URL(p+name,import.meta.url),'utf8');
    assert.equal(read('../webui/src/insights/'),read('../../wiva-cloud/src/insights/'));
  }
});
test('opening, interruption, pause, seek and background',()=>{
  const sum={};
  const event=playback((key,n=1)=>sum[key]=(sum[key]||0)+n);
  event('play',0); event('waiting',10); event('tick',20); event('playing',800);
  event('waiting',1800); event('waiting',1950); event('tick',2000); event('playing',2200);
  event('seeking',2300); event('waiting',2400); event('playing',2900); event('pause',3000);
  event('play',5000); event('playing',5100); event('hidden',5200); event('tick',9000);
  assert.deepEqual(sum,{attempts:1,starts:1,startMs:800,watchMs:1300,waitMs:400,stalls:1,recoveries:1});
});
test('only bounded counters, no raw user data',()=>{
  for(const v of [{},null,[],{url:'secret'},{views:-1},{views:1.2},{views:1e10},{views:1,email:1}]) {
    assert.equal(store.valid(v),false);
    assert.equal(metrics(v,86400000),false);
  }
});
test('offline retry, concurrent sample, duplicate ACK, reboot and expiry',async()=>{
  const db = new DatabaseSync(':memory:');
  const env={WIVA_INSIGHTS_URL:'https://example.invalid/api/insights',WIVA_INSIGHTS_TOKEN:'a'.repeat(32)};
  const now=Math.floor(Date.now()/3600000);
  const saved=new Map();
  let attempts=0;
  const post=async (_,options)=>{
    const row=JSON.parse(options.body);
    assert.ok(batch(row,now));
    assert.equal(batch({...row,network:'injected'},now),null);
    assert.equal(batch(row,now+168),null);
    if (saved.has(row.id)) assert.deepEqual(saved.get(row.id),row);
    saved.set(row.id,row);
    if (++attempts===1) { agent.record({views:3}); throw Error('ack lost'); }
    return Response.json({id:row.id});
  };
  let agent=store.create(db,'2.6.71',env,post);
  agent.record({views:2});
  await assert.rejects(agent.sync(),/ack lost/);
  agent=store.create(db,'2.6.71',env,post);
  await Promise.all([agent.sync(),agent.sync()]);
  await agent.sync();
  assert.equal(attempts,3);
  assert.equal(saved.size,2);
  assert.equal(agent.summary().views,5);
  db.exec('UPDATE insight SET hour=0');
  assert.deepEqual(agent.summary(),{});
  assert.equal(db.prepare('SELECT count(*) n FROM insight').get().n,0);
  db.close();
});
test('rate limit and local only operation',async()=>{
  const db=new DatabaseSync(':memory:');
  const a=store.create(db,'2.6.71',{},()=>assert.fail('unexpected upload'));
  for(let i=0;i<24;i++) assert.ok(a.accept('client'));
  assert.equal(a.accept('client'),false);
  a.record({starts:1});
  await a.sync();
  assert.equal(a.summary().starts,1);
  db.close();
});

import {analyze} from '../webui/src/insights/analysis.ts';
test('separate server-only fields and coarse grids from arbitrary payloads',()=>{
  for (const row of [{cpuPct:1},{samples:2},{grid_admin_s_24:1},{grid_admin_s_01:2},{password:3}]) {
    assert.equal(metrics(row,86400000),false);
    assert.equal(store.valid(row),false);
  }
  assert.ok(store.valid({grid_watch_l_23:2,decodeError:1}));
  assert.ok(metrics({grid_watch_l_23:2,decodeError:1},86400000));
  assert.ok(metrics({samples:1,cpuPct:13},1e12,true));
});
test('hourly baseline and source correlation are evidence-based',()=>{
  const rows = Array.from({length:12},(_,hour)=>({hour,counts:{watchMs:99000,waitMs:1000}}));
  assert.deepEqual(analyze(rows),[]);
  rows.push({hour:13,counts:{watchMs:91000,waitMs:9000,stalls:2,sourceErrors:1}});
  assert.equal(analyze(rows).length,3);
  assert.equal(analyze(rows.slice(-1)).length,2);
});
test('host sampling does not accept browser-supplied host counters',()=>{
  const db = new DatabaseSync(':memory:');
  const s=store.create(db,'2.6.71',{});
  assert.equal(s.record({samples:1}),false);
  assert.equal(s.record({samples:1,cpuPct:22},true),true);
  assert.equal(s.record({views:3}),true);
  assert.equal(s.history().length,1);
  assert.equal(s.summary().cpuPct,22);
  assert.equal(s.history()[0].counts.views,3);
  db.close();
});
