'use strict';
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const keys = 'views tiny phone medium wide portrait landscape overflow android ios other rapid jsErrors attempts starts startMs stalls waitMs watchMs dropped errors abandoned feedbackStall feedbackAV feedbackUX adminViews adminRapid adminOverflow setupViews setupRapid setupOverflow watchViews watchRapid watchOverflow viewerViews viewerRapid viewerOverflow liveStalls mediaStalls'.split(' ');
function valid(row) {
  return !!row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length > 0 && Object.entries(row).every(([k,v]) =>
      keys.includes(k) && Number.isSafeInteger(v) && v >= 0 && v <= 86400000);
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
  function record(data) {
    if (!valid(data)) return false;
    const h = hour();
    const row = latest.get(h,version);
    const sum = row ? JSON.parse(row.payload) : {};
    for (const [key,n] of Object.entries(data)) sum[key] = Math.min(1e12,(sum[key] || 0)+n);
    save.run(row?.id || randomUUID(),h,version,JSON.stringify(sum));
    return true;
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
      const token = env.WIVA_INSIGHTS_TOKEN;
      if (!env.WIVA_INSIGHTS_URL || !token || token.length < 32) return;
      const url = new URL(env.WIVA_INSIGHTS_URL);
      if (url.protocol !== 'https:' || url.pathname !== '/api/insights' || url.username || url.password || url.search || url.hash) return;
      for (const row of db.prepare('SELECT * FROM insight WHERE state<>2 ORDER BY hour, rowid LIMIT 24').all()) {
        // Freeze before I/O. A concurrent sample gets its own immutable batch.
        db.prepare('UPDATE insight SET state=1 WHERE id=?').run(row.id);
        const body = {id:row.id,hour:row.hour,version:row.version,counts:JSON.parse(row.payload)};
        const response = await post(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
        if (!response.ok || (await response.json()).id !== row.id) break;
        db.prepare('UPDATE insight SET state=2 WHERE id=?').run(row.id);
      }
    } finally { sending = false; }
  }
  prune();
  return {record,summary,sync,accept};
}

let instance;
function get(diag) {
  if (instance) return instance;
  const file = diag.adminStatePath || diag.databasePath || diag.channelsPath;
  if (!file || !path.isAbsolute(file)) throw Error('storage unavailable');
  const SQLite = require('better-sqlite3');
  instance = create(new SQLite(path.join(path.dirname(file),'insights.sqlite')),require('../package.json').version);
  const tick = () => instance.sync().catch(() => {});
  setInterval(tick,300000).unref();
  return instance;
}
async function ingest(req,diag) {
  const store = get(diag);
  if (!store.accept(req.socket.remoteAddress)) return 429;
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) return 413;
  }
  try { return store.record(JSON.parse(body)) ? 202 : 400; }
  catch { return 400; }
}
module.exports = {create,valid,get,ingest};
