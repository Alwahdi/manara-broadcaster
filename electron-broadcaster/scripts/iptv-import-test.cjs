const assert=require('node:assert/strict');
const {parseM3U,parseM3UStream,httpUrl}=require('../library/iptv-import.cjs');
const source='http://example.invalid/channel.m3u8';
for(const text of ['#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n/hls/temporary.ts','#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8']){
 const rows=parseM3U(text,{sourceUrl:source,baseUrl:'http://redirect.invalid/live/main.m3u8'});assert.equal(rows.length,1);assert.equal(rows[0].url,source);assert.throws(()=>parseM3U(text),e=>e.statusCode===400);
}
const rows=parseM3U('#EXTM3U\n#EXTINF:-1 group-title="Owned",Channel\n../channel.m3u8',{baseUrl:'http://example.invalid/lists/catalog.m3u'});assert.equal(rows[0].url,source);assert.equal(rows[0].group,'Owned');
for(const u of ['/hls/temp.ts','file:///private','javascript:alert(1)'])assert.throws(()=>httpUrl(u),e=>e.statusCode===400);
async function* splitBytes(text) {
 const bytes = Buffer.from(text, 'utf8');
 for (let i = 0; i < bytes.length; i += 3) yield bytes.subarray(i, i + 3);
}
(async () => {
 const content = '#EXTM3U\r\n#EXT-X-SESSION-DATA:DATA-ID="fixture.catalog"\r\n#EXTINF:-1 group-title="رياضة, مباشر",قناة ١\r\n/live/1.ts\r\n#EXTINF:-1,فيلم\r\n/movie/2.mp4\r\n#EXTINF:-1,حلقة\r\n/series/3.mp4';
 assert.equal(parseM3U(content, { sourceUrl: source }).length, 3, 'catalog session metadata does not make the list a single stream');
 const preview = await parseM3UStream(splitBytes(content), { sourceUrl: source, liveOnly: true, maxRows: 1 });
 assert.equal(preview.sourceType, 'catalog');
 assert.equal(preview.skippedOnDemand, 2);
 assert.equal(preview.channels[0].group, 'رياضة, مباشر');
 assert.equal(preview.channels[0].name, 'قناة ١');
 assert.equal(preview.channels[0].url, 'http://example.invalid/live/1.ts');
 await assert.rejects(parseM3UStream(splitBytes(content), { sourceUrl: source, maxRows: 1 }), e => e.code === 'catalog_too_large');
 await assert.rejects(parseM3UStream(splitBytes('<html>login</html>'), { sourceUrl: source }), e => e.code === 'invalid_playlist');
 const live = await parseM3UStream(splitBytes('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant.m3u8'), { sourceUrl: source });
 assert.equal(live.sourceType, 'stream');
 assert.equal(live.channels[0].url, source);
 console.log('WIVA HLS versus catalog imports, streaming filters, and URL validation passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
