// Channel catalogs and HLS media/master manifests are different kinds of M3U.
// Never persist the expiring segment URLs of a live channel as new channels.
function importError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 400;
  return error;
}

function httpUrl(value, base) {
  try {
    const url = new URL(String(value || '').trim(), base || undefined);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    return url.href;
  } catch {
    throw importError('invalid_iptv_url', 'أدخل رابط بث كاملًا يبدأ بـ http:// أو https://، وليس رابط مقطع مؤقت أو مسارًا نسبيًا.');
  }
}

// SESSION-DATA, VERSION and other metadata also appear in provider catalogs.
// Only tags that describe actual media playback or variants identify HLS.
const HLS_STRUCTURE = /^\s*#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF|MEDIA|TARGETDURATION|MEDIA-SEQUENCE|ENDLIST|PART|PART-INF|MAP)(?=[:\s]|$)/m;
function isHlsManifest(content) { return HLS_STRUCTURE.test(String(content || '')); }

function singleStream(options) {
  if (!options.sourceUrl) {
    throw importError('hls_source_required', 'هذا محتوى بث HLS لقناة واحدة. أدخل رابط M3U8 الأصلي في تبويب الرابط، أو أضفه قناةً مباشرة؛ لا تستورد مقاطعه كقنوات.');
  }
  return [{ id: 1, name: String(options.name || '').trim() || 'بث مباشر',
    group: '', logo: '', url: httpUrl(options.sourceUrl) }];
}

function catalogReader(options) {
  const channels = [];
  let pending = null, skippedOnDemand = 0, hls = false;
  return {
    accept(raw) {
      const line = raw.trim();
      if (!line || hls) return;
      if (isHlsManifest(line)) { hls = true; return; }
      if (line.startsWith('#EXTINF')) {
        const attrs = {};
        const metadata = /^((?:"[^"]*"|[^",])*)(?:,(.*))?$/.exec(line);
        for (const match of (metadata?.[1] || '').matchAll(/([\w-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
        pending = { name: metadata?.[2]?.trim() || attrs['tvg-name'] || 'قناة',
          group: attrs['group-title'] || '', logo: attrs['tvg-logo'] || '' };
        return;
      }
      if (line.startsWith('#')) return;
      const url = httpUrl(line, options.baseUrl || options.sourceUrl);
      const onDemand = options.liveOnly && /^\/(movie|series)\//i.test(new URL(url).pathname);
      if (onDemand) skippedOnDemand++;
      else {
        if (options.maxRows && channels.length >= options.maxRows) {
          throw importError('catalog_too_large', 'تجاوزت القائمة الحد الأقصى للقنوات في معاينة واحدة. جرّب خيار «القنوات المباشرة فقط» أو قائمة أصغر.');
        }
        channels.push({ id: channels.length + 1, ...(pending || { name: 'قناة', group: '', logo: '' }), url });
      }
      pending = null;
    },
    result() {
      return hls
        ? { channels: singleStream(options), sourceType: 'stream', skippedOnDemand: 0 }
        : { channels, sourceType: 'catalog', skippedOnDemand };
    },
  };
}

function parseM3UPreview(content, options = {}) {
  const text = String(content || '').replace(/^\uFEFF/, '');
  if (isHlsManifest(text)) return { channels: singleStream(options), sourceType: 'stream', skippedOnDemand: 0 };
  const catalog = catalogReader(options);
  for (const line of text.split(/\r?\n/)) catalog.accept(line);
  return catalog.result();
}

function parseM3U(content, options) { return parseM3UPreview(content, options).channels; }

async function parseM3UStream(body, options) {
  const maxBytes = 160 * 1024 * 1024;
  const maxLine = 64 * 1024;
  const decoder = new TextDecoder();
  const catalog = catalogReader(options);
  let size = 0, partial = '', headerSeen = false;
  const accept = line => {
    if (line.length > maxLine) throw importError('invalid_playlist', 'تحتوي القائمة على سطر يتجاوز الحد المسموح.');
    if (!headerSeen) {
      if (!line.trim()) return;
      if (!/^#EXTM3U(?:\s|$)/i.test(line.trim())) throw importError('invalid_playlist', 'الرابط لم يرجع قائمة M3U أو بث M3U8.');
      headerSeen = true;
    }
    catalog.accept(line);
  };
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw importError('catalog_too_large', 'حجم قائمة IPTV كبير. استخدم قائمة القنوات المباشرة أو قسّم القائمة إلى مجموعات.');
    const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
    partial = lines.pop();
    if (partial.length > maxLine) throw importError('invalid_playlist', 'تحتوي القائمة على سطر يتجاوز الحد المسموح.');
    for (const line of lines) accept(line);
  }
  accept(partial + decoder.decode());
  if (!headerSeen) throw importError('invalid_playlist', 'لم يرجع الرابط قائمة قنوات.');
  return catalog.result();
}

module.exports = { parseM3U, parseM3UPreview, parseM3UStream, httpUrl, isHlsManifest };
