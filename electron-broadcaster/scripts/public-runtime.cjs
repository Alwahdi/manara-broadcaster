'use strict';
// The legacy release workflow writes a private runtime. Keep only public client
// configuration in the installer, independently of workflow permissions.
const fs = require('node:fs');
const file = require.resolve('../library/cloud-runtime.cjs');
const config = require(file);
const safe = {};
for(const key of ['cloudUrl','sentryDsn']) {
  if (!config[key]) continue;
  const url = new URL(config[key]);
  if(url.protocol !== 'https:' || url.password || (key==='cloudUrl' && url.username) || url.search || url.hash) throw Error('Unsafe public config: '+key);
  safe[key]=config[key];
}
fs.writeFileSync(file,'module.exports = '+JSON.stringify(safe)+';\n',{encoding:'utf8'});
