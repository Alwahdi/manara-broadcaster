'use strict';
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const keys = 'views tiny phone medium wide portrait landscape overflow android ios other rapid jsErrors attempts starts startMs stalls waitMs watchMs dropped errors abandoned feedbackStall feedbackAV feedbackUX adminViews adminRapid adminOverflow setupViews setupRapid setupOverflow watchViews watchRapid watchOverflow viewerViews viewerRapid viewerOverflow liveStalls mediaStalls frames recoveries waitFailed startFailed unknownError aborted networkError decodeError unsupported fullHD hd sd blocked jumps'.split(' ');
const hostKeys = 'samples cpuPct cpuHigh memoryPct memoryHigh rssMB totalMB cores activeStreams sourceErrors sourceRequests ttfbSum ttfbN cacheHits cacheMisses upstreamKB downstreamKB diskLow'.split(' ');
const grid = /^grid_(admin|setup|watch|viewer)_[sl]_([0-9]|1[0-9]|2[0-3])$/;
function valid(row, trusted = false) {
  return !!row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length > 0 && Object.entries(row).every(([k,v]) =>
      (keys.includes(k) || grid.test(k) || (trusted && hostKeys.includes(k))) && Number.isSafeInteger(v) && v >= 0 && v <= 86400000);
}
function create(db, version, env = process.env, post = fetch) {
  db.exec('CREATE TABLE IF NOT EXISTS insight (id TEXT PRIMARY KEY, hour INTEGER, version TEXT, payload TEXT, state INTEGER)');
  const save = db.prepare('INSERT INTO insight VALUES(?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
  const latest = db.prepare('SELECT * FROM insight WHERE hour=? AND version=? AND state=0 LIMIT 1');
  const expired = db.prepare('DELETE FROM insight WHERE hour < ?');
  const hour = () => Math.floor(Date.now()/3600000);
  const prune = () => expired.run(hour()-167);
  const limits = new Map();
  let sending = false;
  let state = 'waiting';
  const lastSent = db.prepare('SELECT count(*) n FROM insight WHERE state<>2');
  function delivery() {
    return {state, pending:Number(lastSent.get().n)};
  }
  function accept(ip) {
    const minute = Math.floor(Date.now()/60000);
    const entry = limits.get(ip);
    if (entry && entry.minute === minute) return ++entry.n <= 24;
    if (limits.size >= 4096) {
      for (const [address, rec] of limits) if (rec.minute !== minute) limits.delete(address);
      if (limits.size >= 4096) return false;
    }
    limits.set(ip, {minute,n:1});
    return true;
  }
  function record(data, trusted = false) {
    if (!valid(data, trusted)) return false;
    const h = hour();
    const row = latest.get(h,version);
    const sum = row ? JSON.parse(row.payload) : {};
    for (const [key,n] of Object.entries(data)) sum[key] = Math.min(1e12,(sum[key] || 0)+n);
    save.run(row?.id || randomUUID(),h,version,JSON.stringify(sum));
    return true;
  }
  function history() {
    prune();
    const buckets = new Map();
    for (const row of db.prepare('SELECT hour,payload FROM insight ORDER BY hour').all()) {
      const counts = buckets.get(row.hour) || {};
      for (const [k,v] of Object.entries(JSON.parse(row.payload))) counts[k] = (counts[k]||0)+v;
      buckets.set(row.hour,counts);
    }
    return [...buckets].map(([hour,counts])=>({hour,counts}));
  }
  function summary() {
    prune();
    const counts = {};
    const rows = db.prepare('SELECT payload FROM insight WHERE hour>=?').all(hour()-23);
    for (const row of rows) for (const [key,n] of Object.entries(JSON.parse(row.payload))) counts[key]=(counts[key]||0)+n;
    return counts;
  }
  async function sync() {
    if (sending) return;
    sending = true;
    try {
      prune();
      const destination = env.WIVA_INSIGHTS_URL || env.WIVA_INSIGHTS_TOKEN
        ? { url:env.WIVA_INSIGHTS_URL, token:env.WIVA_INSIGHTS_TOKEN }
        : require('./agent-api.cjs').target();
      const token = destination.token;
      if (!destination.url || !token || token.length < 32) { state='authorization'; return; }
      const url = new URL(destination.url);
      if (url.protocol !== 'https:' || url.pathname !== '/api/insights' || url.username || url.password || url.search || url.hash) { state='configuration'; return; }
      state='ready';
      for (const row of db.prepare('SELECT * FROM insight WHERE state<>2 AND hour<=? ORDER BY hour,rowid LIMIT 24').all(hour())) {
        // Freeze before I/O. A concurrent sample gets its own immutable batch.
        db.prepare('UPDATE insight SET state=1 WHERE id=?').run(row.id);
        const body = {id:row.id,hour:row.hour,version:row.version,counts:JSON.parse(row.payload)};
        const response = await post(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(25000),
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
        if (!response.ok) {
          state = response.status===401 ? 'authorization' : 'rejected';
          if (response.status===400 || response.status===413) continue;
          break;
        }
        if ((await response.json()).id !== row.id) { state='rejected'; break; }
        db.prepare('UPDATE insight SET state=2 WHERE id=?').run(row.id);
      }
    } catch (err) { state='offline'; throw err; }
    finally { sending = false; }
  }
  prune();
  return {record,summary,sync,accept,history,delivery};
}

let instance;
function get(diag) {
  if (instance) return instance;
  const file = diag.adminStatePath || diag.databasePath || diag.channelsPath;
  if (!file || !path.isAbsolute(file)) throw Error('storage unavailable');
  const location = path.join(path.dirname(file),'insights.sqlite');
  let db;
  try { db = new (require('better-sqlite3'))(location); }
  catch { db = new (require('node:sqlite').DatabaseSync)(location); }
  instance = create(db,require('../package.json').version);
  const tick = () => instance.sync().catch(() => {});
  require('./agent-api.cjs').onAuthorized(tick);
  if (process.env.WIVA_INSIGHTS_HOST !== '1') setInterval(tick,60000).unref();
  setImmediate(tick);
  return instance;
}
async function ingest(req,diag) {
  const store = get(diag);
  if (!store.accept(req.socket.remoteAddress)) return 429;
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 12288) return 413;
  }
  try { return store.record(JSON.parse(body)) ? 202 : 400; }
  catch { return 400; }
}
// Only the Agent can produce host counters. Never serialize channel names,
// addresses, raw exceptions, file paths or per-client data.
function monitor(diag, status, lifecycle) {
  const os = require('node:os');
  const fs = require('node:fs');
  const store = get(diag);
  if (process.env.WIVA_INSIGHTS_HOST !== '1') return;
  let last = new Map();
  function times() {
    return os.cpus().reduce(([idle,total],cpu) => [
      idle + cpu.times.idle, total + Object.values(cpu.times).reduce((a,b)=>a+b,0)
    ],[0,0]);
  }
  let [idle,total] = times();
  let baseline = true;
  function sample() {
    try {
      const [i,t] = times();
      const cpu = Math.min(100,Math.max(0,Math.round(100*(1-(i-idle)/Math.max(1,t-total)))));
      idle=i; total=t;
      const memory = Math.round(100*(1-os.freemem()/os.totalmem()));
      const counters = {
        samples:1, cpuPct:cpu, cpuHigh:Number(cpu>=90),memoryPct:memory,memoryHigh:Number(memory>=90),
        rssMB:Math.round(process.memoryUsage().rss/1048576),totalMB:Math.round(os.totalmem()/1048576),
        cores:os.cpus().length,activeStreams:0,sourceErrors:0,sourceRequests:0,ttfbSum:0,ttfbN:0,
        cacheHits:0,cacheMisses:0,upstreamKB:0,downstreamKB:0,diskLow:0
      };
      const next = new Map();
      for (const [id,row] of Object.entries(status())) {
        const prev=last.get(id);
        const current={};
        function delta(k) {
          const value = Math.max(0,Number(row[k])||0);
          current[k]=value;
          return !prev ? 0 : value >= prev[k] ? value-prev[k] : value;
        }
        counters.activeStreams+=Number(row.viewers)||0;
        counters.sourceErrors+=delta('errors');
        const requests = delta('upstreamRequests');
        counters.sourceRequests+=requests;
        counters.cacheHits+=delta('cacheHits');
        counters.cacheMisses+=delta('cacheMisses');
        counters.upstreamKB+=Math.round(delta('totalUpstreamBytes')/1024);
        counters.downstreamKB+=Math.round(delta('totalDownstreamBytes')/1024);
        if(requests && row.lastUpstreamTtfbMs>0) {
          counters.ttfbSum+=Math.round(row.lastUpstreamTtfbMs); counters.ttfbN++;
        }
        next.set(id,current);
      }
      last = next;
      try {
        const disk=fs.statfsSync(path.dirname(diag.adminStatePath || diag.databasePath));
        counters.diskLow=Number(disk.blocks>0 && disk.bavail/disk.blocks < 0.05);
      } catch { /* optional filesystem metric */ }
      if (baseline) { baseline=false; return; }
      store.record(counters,true);
    } catch { /* diagnostics must not interrupt playback */ }
  }
  // Establish the baseline immediately. A later sample measures the delta.
  sample();
  const timer = setInterval(() => {
    sample();
    store.sync().catch(()=>{});
  },60000);
  timer.unref();
  lifecycle.once('before-quit',()=>clearInterval(timer));
}
module.exports = {create,valid,get,ingest,monitor};
