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

function isHlsManifest(content) { return /^\s*#EXT-X-/m.test(String(content || '')); }

function parseM3U(content, options = {}) {
  const text = String(content || '').replace(/^\uFEFF/, '');
  if (isHlsManifest(text)) {
    if (!options.sourceUrl) {
      throw importError('hls_source_required', 'هذا محتوى بث HLS لقناة واحدة. أدخل رابط M3U8 الأصلي في تبويب الرابط، أو أضفه قناةً مباشرة؛ لا تستورد مقاطعه كقنوات.');
    }
    return [{ id: 1, name: String(options.name || '').trim() || 'بث مباشر',
      group: '', logo: '', url: httpUrl(options.sourceUrl) }];
  }
  const channels = [];
  let pending = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const attrs = {};
      for (const match of line.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
      pending = { name: line.split(',').slice(1).join(',').trim() || attrs['tvg-name'] || 'قناة',
        group: attrs['group-title'] || '', logo: attrs['tvg-logo'] || '' };
    } else if (!line.startsWith('#')) {
      const url = httpUrl(line, options.baseUrl || options.sourceUrl);
      channels.push({ id: channels.length + 1, ...(pending || { name: 'قناة', group: '', logo: '' }), url });
      pending = null;
    }
  }
  return channels;
}

module.exports = { parseM3U, httpUrl, isHlsManifest };
