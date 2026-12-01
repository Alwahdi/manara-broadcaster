const assert=require('node:assert/strict');
const {parseM3U,httpUrl}=require('../library/iptv-import.cjs');
const source='http://example.invalid/channel.m3u8';
for(const text of ['#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n/hls/temporary.ts','#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8']){
 const rows=parseM3U(text,{sourceUrl:source,baseUrl:'http://redirect.invalid/live/main.m3u8'});assert.equal(rows.length,1);assert.equal(rows[0].url,source);assert.throws(()=>parseM3U(text),e=>e.statusCode===400);
}
const rows=parseM3U('#EXTM3U\n#EXTINF:-1 group-title="Owned",Channel\n../channel.m3u8',{baseUrl:'http://example.invalid/lists/catalog.m3u'});assert.equal(rows[0].url,source);assert.equal(rows[0].group,'Owned');
for(const u of ['/hls/temp.ts','file:///private','javascript:alert(1)'])assert.throws(()=>httpUrl(u),e=>e.statusCode===400);
console.log('WIVA HLS versus catalog imports and URL validation passed');
