// WIVA — local HTTP media server with Range support + IPTV proxy
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const db = require('./db.cjs');
const iptv = require('./iptv.cjs');
const { parseM3UPreview, parseM3UStream, httpUrl: validateIptvUrl } = require('./iptv-import.cjs');
const cloudIptv = require('./cloud-iptv.cjs');
const scanner = require('./scanner.cjs');
const webui = require('./webui.cjs');
const { formatDataBytes, formatTransferLimit, formatDuration } = require('./format.cjs');
const adminLoginAttempts = new Map();
const ADMIN_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_LOGIN_MAX_ATTEMPTS = 8;

const MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mkv': 'video/x-matroska',
  '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t', '.flv': 'video/x-flv', '.wmv': 'video/x-ms-wmv',
  '.srt': 'text/plain; charset=utf-8', '.ass': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.aac': 'audio/aac',
  '.opus': 'audio/ogg', '.wma': 'audio/x-ms-wma',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jpe': 'image/jpeg',
  '.jfif': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.pdf': 'application/pdf', '.epub': 'application/epub+zip',
  '.mobi': 'application/x-mobipocket-ebook', '.azw': 'application/vnd.amazon.ebook',
  '.azw3': 'application/vnd.amazon.ebook', '.cbz': 'application/vnd.comicbook+zip',
  '.cbr': 'application/vnd.comicbook-rar', '.djvu': 'image/vnd.djvu',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.rtf': 'application/rtf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, body) {
  send(res, status, JSON.stringify(body), {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

// Offline-safe font stack for the few standalone HTML responses the server still
// renders (admin login, feature-gate notice, UI-not-built fallback). WIVA runs on
// isolated LANs, so we must never pull fonts from a CDN. Cairo is preferred and
// falls back to system fonts when it is not installed on the viewing device.
const HTML_FONT_STACK = '"Cairo","Tajawal",system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif';

// Minimal notice shown only when the built web UI (webui/dist) is missing — i.e.
// a broken/dev build. In normal production the SPA is always packaged and served,
// so this should never appear to end users. Kept tiny and offline-safe on purpose.
function uiUnavailable(res) {
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WIVA</title><style>:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#05070d;color:#eef2ff;font-family:${HTML_FONT_STACK};text-align:center;padding:24px;line-height:1.7}main{max-width:520px}h1{font-size:22px;margin:0 0 10px}p{color:#9aa6c7;margin:0}</style></head><body><main><h1>واجهة WIVA غير مبنية بعد</h1><p>لم يتم العثور على واجهة الويب المبنية. شغّل <code>npm run build:webui</code> ثم أعد تشغيل الوكيل.</p></main></body></html>`;
  return send(res, 503, html, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 300 * 1024 * 1024) req.destroy(new Error('body too large'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function parseJsonBody(req) {
  return readBody(req).then((body) => body ? JSON.parse(body) : {});
}

function parseCookies(req) {
  return String(req.headers.cookie || '').split(';').reduce((acc, part) => {
    const i = part.indexOf('=');
    if (i > -1) acc[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    return acc;
  }, {});
}

function randomId(prefix = 'id') {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function appendCookie(res, cookie) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) return res.setHeader('Set-Cookie', cookie);
  if (Array.isArray(existing)) return res.setHeader('Set-Cookie', [...existing, cookie]);
  return res.setHeader('Set-Cookie', [existing, cookie]);
}

function getViewerId(req, res) {
  const cookies = parseCookies(req);
  const existing = cookies.manara_viewer;
  if (existing) return existing;
  const id = randomId('viewer');
  appendCookie(res, `manara_viewer=${encodeURIComponent(id)}; Path=/; SameSite=Lax; Max-Age=31536000`);
  return id;
}

function getViewerContext(req, res) {
  const cookies = parseCookies(req);
  const account = db.viewerAccountBySession(cookies.manara_user || '');
  if (account?.viewerId) {
    appendCookie(res, `manara_viewer=${encodeURIComponent(account.viewerId)}; Path=/; SameSite=Lax; Max-Age=31536000`);
    return { viewerId: account.viewerId, account, signedIn: true };
  }
  const viewerId = getViewerId(req, res);
  return { viewerId, account: null, signedIn: false };
}

function viewerAuthErrorMessage(code) {
  return {
    name_required: 'اكتب الاسم أولاً.',
    phone_required: 'اكتب رقم الهاتف أولاً.',
    account_disabled: 'هذا الحساب غير متاح حالياً.',
    email_required: 'أدخل بريداً إلكترونياً صحيحاً.',
    password_too_short: 'كلمة المرور يجب أن تكون 4 أحرف على الأقل.',
    account_exists: 'يوجد حساب بهذا الرقم بالفعل. اختر تسجيل الدخول.',
    invalid_credentials: 'الاسم أو رقم الهاتف غير صحيح.',
    signin_required: 'سجّل الدخول أولاً.',
    message_required: 'اكتب الرسالة أولاً.',
  }[code] || 'تعذر تنفيذ الطلب حالياً.';
}

function setViewerAccountCookies(res, token, viewerId) {
  appendCookie(res, `manara_user=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
  appendCookie(res, `manara_viewer=${encodeURIComponent(viewerId)}; Path=/; SameSite=Lax; Max-Age=31536000`);
}

function adminRateKey(req) {
  return clientIp(req);
}

function adminRateStatus(req) {
  const key = adminRateKey(req);
  const now = Date.now();
  const entry = adminLoginAttempts.get(key) || { count: 0, firstAt: now, lockedUntil: 0 };
  if (entry.lockedUntil && entry.lockedUntil > now) return { locked: true, retryAfterMs: entry.lockedUntil - now };
  if (now - entry.firstAt > ADMIN_LOGIN_WINDOW_MS) return { locked: false, count: 0, firstAt: now, key };
  return { locked: false, count: entry.count || 0, firstAt: entry.firstAt || now, key };
}

function recordAdminLogin(req, ok) {
  const status = adminRateStatus(req);
  if (ok) {
    adminLoginAttempts.delete(adminRateKey(req));
    return;
  }
  const count = Number(status.count || 0) + 1;
  const entry = {
    count,
    firstAt: status.firstAt || Date.now(),
    lockedUntil: count >= ADMIN_LOGIN_MAX_ATTEMPTS ? Date.now() + ADMIN_LOGIN_WINDOW_MS : 0,
  };
  adminLoginAttempts.set(adminRateKey(req), entry);
}

function verifyAdminCredentials(options, username, password) {
  if (typeof options.verifyAdminCredentials === 'function') {
    return !!options.verifyAdminCredentials({ username, password });
  }
  const auth = typeof options.getAdminAuth === 'function' ? options.getAdminAuth() : {};
  return String(username || '') === String(auth.username || 'admin') && String(password || '') === String(auth.password || 'admin');
}

function requireAdmin(req, res, options = {}, basePath = '/admin') {
  if (isAdminRequest(req, options)) return true;
  if (String(req.headers.accept || '').includes('text/html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(adminLoginPage('', basePath));
    return false;
  }
  res.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="WIVA LAN Admin"',
    'Content-Type': 'text/plain; charset=utf-8',
  });
  res.end('تسجيل الدخول مطلوب');
  return false;
}

function isAdminRequest(req, options = {}) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Basic ') ? header.slice(6) : '';
  const cookieToken = parseCookies(req).manara_admin || '';
  let provided = '';
  try { provided = Buffer.from(token, 'base64').toString('utf8'); } catch {}
  const sep = provided.indexOf(':');
  const basicOk = sep > -1 && verifyAdminCredentials(options, provided.slice(0, sep), provided.slice(sep + 1));
  const sessionOk = cookieToken && typeof options.verifyAdminSession === 'function' && options.verifyAdminSession(cookieToken);
  return !!(basicOk || sessionOk);
}

function adminLoginPage(error = '', basePath = '/admin') {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#080b12"><title>دخول إدارة WIVA</title><style>
:root{color-scheme:dark;--bg:#080b12;--panel:rgba(17,23,34,.78);--line:rgba(255,255,255,.1);--text:#f6f8fb;--muted:#a7b0bd;--brand:#d8c69e;--brand-soft:#f3e7ca;--teal:#7edbd3}
*{box-sizing:border-box}html,body{margin:0;min-height:100%}body{min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));overflow-x:hidden;color:var(--text);font-family:"Cairo",system-ui,-apple-system,Segoe UI,Tahoma,sans-serif;background:radial-gradient(64rem 48rem at 90% -12%,rgba(126,219,211,.11),transparent 60%),radial-gradient(48rem 40rem at -10% 18%,rgba(174,185,236,.08),transparent 64%),linear-gradient(180deg,#080b12,#070a10)}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.13;background-image:linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.025) 1px,transparent 1px);background-size:56px 56px;mask-image:linear-gradient(to bottom,#000,transparent 76%)}
.login{position:relative;width:min(420px,100%)}.mark{display:flex;align-items:center;gap:12px;margin:0 4px 14px}.mark img{width:44px;height:44px;border-radius:13px;object-fit:contain;box-shadow:0 0 0 1px rgba(255,255,255,.13),0 16px 34px -24px rgba(216,198,158,.8)}.brand b{display:block;font-size:17px}.brand span{display:block;margin-top:1px;color:var(--muted);font-size:12px}
.card{padding:clamp(20px,6vw,28px);border:1px solid var(--line);border-radius:22px;background:linear-gradient(145deg,rgba(22,30,43,.8),rgba(12,17,26,.76));box-shadow:inset 0 1px rgba(255,255,255,.055),0 32px 90px -44px #000;backdrop-filter:blur(24px) saturate(135%);-webkit-backdrop-filter:blur(24px) saturate(135%)}h1{margin:0 0 7px;font-size:clamp(24px,7vw,30px);letter-spacing:-.02em}.lead{margin:0 0 20px;color:#c3cad3;font-size:13px;line-height:1.8}label{display:block;margin-top:13px;color:#e5e9ef;font-size:12px;font-weight:900}input{width:100%;min-height:48px;margin:7px 0 2px;padding:12px 14px;border:1px solid rgba(255,255,255,.14);border-radius:13px;outline:none;color:#fff;background:rgba(7,11,18,.72);box-shadow:inset 0 1px rgba(255,255,255,.03);font:inherit;transition:border-color .16s ease,box-shadow .16s ease}input:focus{border-color:var(--teal);box-shadow:0 0 0 3px rgba(126,219,211,.2)}button{width:100%;min-height:48px;margin-top:18px;padding:12px;border:0;border-radius:13px;cursor:pointer;color:#0b1018;background:linear-gradient(135deg,var(--brand-soft),var(--brand) 60%,#ad9262);box-shadow:0 18px 42px -28px rgba(216,198,158,.82),inset 0 1px rgba(255,255,255,.5);font:inherit;font-weight:900}.err{padding:10px 12px;border:1px solid rgba(248,113,113,.34);border-radius:12px;color:#fecaca;background:rgba(127,29,29,.24);font-size:13px;line-height:1.6}.note{margin:14px 0 0;color:var(--muted);font-size:11px;line-height:1.7;text-align:center}@media(max-width:360px){body{padding-inline:12px}.card{padding:18px 16px;border-radius:18px}.lead{font-size:12px}}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){.card{background:#111722}}
</style></head><body><main class="login"><div class="mark"><img src="/wiva-logo.png" alt="WIVA"><div class="brand"><b>WIVA</b><span>إدارة الشبكة المحلية</span></div></div><form class="card" method="post" action="${escapeHtml(basePath)}/login"><h1>تسجيل الدخول</h1><p class="lead">ادخل ببيانات الإدارة لإدارة القنوات، IPTV، المكتبة، المشاهدين، والتقارير.</p>${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}<label>اسم المستخدم<input name="username" autocomplete="username" placeholder="admin" required autofocus></label><label>كلمة المرور<input name="password" type="password" autocomplete="current-password" placeholder="كلمة المرور" required></label><button>دخول إلى اللوحة</button><p class="note">الجلسة محفوظة على هذا الجهاز لمدة أسبوع.</p></form></main></body></html>`;
}

function mediaTitle(item) {
  if (!item) return '';
  const ep = item.season ? ` S${String(item.season).padStart(2, '0')}E${String(item.episode || 1).padStart(2, '0')}` : '';
  return `${item.title || 'بدون عنوان'}${ep}`;
}

function mediaType(item) {
  const ext = path.extname(item?.path || '').toLowerCase();
  if (['.mp3', '.m4a', '.wav', '.flac', '.ogg', '.aac', '.wma', '.opus'].includes(ext) || item?.kind === 'audio') return 'audio';
  if (['.mp4', '.m4v', '.mkv', '.webm', '.mov', '.avi', '.ts', '.flv', '.wmv'].includes(ext)) return 'video';
  if (ARTWORK_EXT.includes(ext) || item?.kind === 'image') return 'image';
  if (['.pdf', '.epub', '.mobi', '.azw', '.azw3', '.cbz', '.cbr', '.djvu'].includes(ext) || item?.kind === 'book') return 'book';
  if (['.txt', '.md', '.rtf', '.doc', '.docx', '.odt', '.ppt', '.pptx', '.xls', '.xlsx', '.csv'].includes(ext) || item?.kind === 'document') return 'document';
  return 'unsupported';
}

const ARTWORK_EXT = ['.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.avif', '.gif', '.bmp'];
const FOLDER_ARTWORK_NAMES = [
  'poster', 'cover', 'folder', 'thumbnail', 'thumb',
  'fanart', 'backdrop', 'background', 'landscape', 'banner',
  'art', 'artwork', 'preview', 'screenshot', 'screen',
  'front', 'frontcover', 'front-cover', 'default', 'movie', 'movies',
  'series', 'show', 'tv', 'season', 'season01', 'season 01',
  'folder-poster', 'folder-cover', 'cover-front', 'poster-large',
  'بوستر', 'غلاف', 'صورة', 'خلفية', 'ملصق',
];
const FOLDER_ARTWORK_NAME_SET = new Set(FOLDER_ARTWORK_NAMES.map((name) => String(name || '').toLowerCase()));

function normalizeArtworkBasename(value = '') {
  return String(value || '').toLowerCase().replace(/[_\-.]+/g, ' ').trim();
}

function isArtworkCompanionFile(filePath = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (!ARTWORK_EXT.includes(ext)) return false;
  const base = normalizeArtworkBasename(path.basename(String(filePath || ''), ext));
  return FOLDER_ARTWORK_NAME_SET.has(base);
}
const artworkDiscoveryCache = new Map();
const ARTWORK_CACHE_MAX = 3000;
const ARTWORK_HIT_TTL_MS = 10 * 60 * 1000;
const ARTWORK_MISS_TTL_MS = 30 * 1000;

function cachedArtwork(cacheKey, discover) {
  const cached = artworkDiscoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = discover();
  artworkDiscoveryCache.delete(cacheKey);
  artworkDiscoveryCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + (value ? ARTWORK_HIT_TTL_MS : ARTWORK_MISS_TTL_MS),
  });
  while (artworkDiscoveryCache.size > ARTWORK_CACHE_MAX) artworkDiscoveryCache.delete(artworkDiscoveryCache.keys().next().value);
  return value;
}

function artworkMime(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.avif') return 'image/avif';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

function bundledAssetMime(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'image/png';
}

function findArtworkFile(item) {
  const source = String(item?.path || '');
  if (!source || /^https?:\/\//i.test(source)) return '';
  return cachedArtwork(`media:${source}`, () => {
    const dir = path.dirname(source);
    const base = path.basename(source, path.extname(source));
    const candidates = [];
    for (const ext of ARTWORK_EXT) candidates.push(path.join(dir, base + ext), path.join(dir, base + '-poster' + ext), path.join(dir, base + '.poster' + ext));
    for (const name of FOLDER_ARTWORK_NAMES) for (const ext of ARTWORK_EXT) candidates.push(path.join(dir, name + ext));
    const exact = candidates.find((candidate) => {
      try { return fs.existsSync(candidate) && fs.statSync(candidate).isFile(); } catch { return false; }
    }) || '';
    if (exact) return exact;
    try {
      const images = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && ARTWORK_EXT.includes(path.extname(entry.name).toLowerCase()))
        .slice(0, 300)
        .map((entry) => path.join(dir, entry.name));
      images.sort((a, b) => {
        const scoreA = folderArtworkScore(a, base) + artworkSizeScore(a);
        const scoreB = folderArtworkScore(b, base) + artworkSizeScore(b);
        if (scoreA !== scoreB) return scoreB - scoreA;
        return path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true });
      });
      return images[0] || '';
    } catch {
      return '';
    }
  });
}

function findFolderArtworkFile(folderPath) {
  const dir = String(folderPath || '');
  if (!dir) return '';
  return cachedArtwork(`folder:${path.resolve(dir)}`, () => {
    const candidates = [];
    const folderBase = path.basename(dir.replace(/[\\/]+$/g, ''));
    const names = [...FOLDER_ARTWORK_NAMES, folderBase].filter(Boolean);
    for (const name of names) {
      for (const variant of [name, `.${name}`, `_${name}`]) {
        for (const ext of ARTWORK_EXT) candidates.push(path.join(dir, variant + ext));
      }
    }
    const exact = candidates.find((candidate) => {
      try { return fs.existsSync(candidate) && fs.statSync(candidate).isFile(); } catch { return false; }
    }) || '';
    if (exact) return exact;
    try {
      const images = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && ARTWORK_EXT.includes(path.extname(entry.name).toLowerCase()))
        .slice(0, 300)
        .map((entry) => path.join(dir, entry.name));
      images.sort((a, b) => {
        const scoreA = folderArtworkScore(a, folderBase) + artworkSizeScore(a);
        const scoreB = folderArtworkScore(b, folderBase) + artworkSizeScore(b);
        if (scoreA !== scoreB) return scoreB - scoreA;
        return path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true });
      });
      return images[0] || '';
    } catch {
      return '';
    }
  });
}

function artworkSizeScore(filePath) {
  try {
    const bytes = fs.statSync(filePath).size;
    if (bytes < 1024) return -300;
    return Math.min(90, Math.round(Math.log2(Math.max(1, bytes / 1024)) * 10));
  } catch {
    return -500;
  }
}

function folderArtworkScore(filePath, folderBase = '') {
  const base = path.basename(filePath, path.extname(filePath)).toLowerCase().replace(/[_\-.]+/g, ' ').trim();
  const folder = String(folderBase || '').toLowerCase().replace(/[_\-.]+/g, ' ').trim();
  if (folder && base === folder) return 1000;
  const exactIndex = FOLDER_ARTWORK_NAMES.findIndex((name) => base === String(name).toLowerCase().replace(/[_\-.]+/g, ' ').trim());
  if (exactIndex >= 0) return 900 - exactIndex;
  if (/poster|cover|folder|بوستر|غلاف|ملصق/i.test(base)) return 760;
  if (/fanart|backdrop|background|landscape|خلفية/i.test(base)) return 650;
  if (/thumb|thumbnail|preview|screenshot|screen|صورة/i.test(base)) return 520;
  if (/logo|banner/i.test(base)) return 420;
  return 100;
}

function mediaPosterUrl(item) {
  if (findArtworkFile(item)) return `/media-art/${item.id}/poster`;
  return item?.poster_url ? localizeTmdbArtwork(item.poster_url) : '';
}

function mediaBackdropUrl(item) {
  if (findArtworkFile(item)) return `/media-art/${item.id}/poster`;
  return item?.backdrop_url ? localizeTmdbArtwork(item.backdrop_url) : '';
}

function localizeTmdbArtwork(value) {
  const source = String(value || '');
  const match = /^https:\/\/image\.tmdb\.org\/t\/p\/(w\d+|original)\/([A-Za-z0-9._-]+)$/i.exec(source);
  return match ? `/tmdb-art/${match[1]}/${match[2]}` : source;
}

const tmdbArtworkInflight = new Map();

async function fetchTmdbArtwork(size, fileName, cacheRoot) {
  const key = `${size}/${fileName}`;
  const cacheFile = cacheRoot ? path.join(cacheRoot, 'tmdb', size, fileName) : '';
  try {
    if (cacheFile && fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 512) return fs.readFileSync(cacheFile);
  } catch {}
  if (tmdbArtworkInflight.has(key)) return tmdbArtworkInflight.get(key);
  const pending = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(`https://image.tmdb.org/t/p/${size}/${fileName}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`tmdb_artwork_${response.status}`);
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length < 512) throw new Error('tmdb_artwork_empty');
      if (cacheFile) {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        const temp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temp, body);
        fs.renameSync(temp, cacheFile);
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  })();
  tmdbArtworkInflight.set(key, pending);
  try {
    return await pending;
  } finally {
    tmdbArtworkInflight.delete(key);
  }
}

function mediaOnline(item) {
  const source = String(item?.remote_url || item?.path || '');
  if (!source || /^https?:\/\//i.test(source)) return true;
  try { return fs.existsSync(source); } catch { return false; }
}

function mediaPayload(item) {
  if (!item) return item;
  const poster = mediaPosterUrl(item);
  const backdrop = mediaBackdropUrl(item);
  return {
    ...item,
    poster,
    posterUrl: poster,
    backdrop,
    backdropUrl: backdrop,
    durationSec: Number(item.duration || item.durationSec || 0) || 0,
    format: path.extname(String(item.path || '')).toLowerCase(),
    online: mediaOnline(item),
  };
}

function listLibraryItems(query = {}) {
  return db.listMedia({
    q: query.q || '',
    kind: query.kind || '',
    limit: Math.min(100000, Math.max(1, Number(query.limit) || 800)),
  }).map(mediaPayload);
}

function uniqueByPath(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = String(row.path || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function storageRoots() {
  const roots = [];
  const add = (label, rootPath, type = 'folder') => {
    try {
      if (!rootPath || !fs.existsSync(rootPath)) return;
      const st = fs.statSync(rootPath);
      roots.push({ label, path: rootPath, type, readable: true, isDirectory: st.isDirectory() });
    } catch {
      roots.push({ label, path: rootPath, type, readable: false, isDirectory: true });
    }
  };
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code += 1) {
      const drive = String.fromCharCode(code) + ':\\';
      add(drive, drive, 'drive');
    }
  } else {
    add('الجهاز', '/', 'drive');
    add('الأقراص الخارجية', '/Volumes', 'drive');
  }
  add('المجلد الشخصي', os.homedir(), 'home');
  add('سطح المكتب', path.join(os.homedir(), 'Desktop'), 'folder');
  add('التنزيلات', path.join(os.homedir(), 'Downloads'), 'folder');
  return uniqueByPath(roots);
}

function browseStoragePath(rawPath) {
  const requested = String(rawPath || '').trim();
  const target = requested || os.homedir();
  let stat;
  try {
    stat = fs.statSync(target);
    if (!stat.isDirectory()) {
      return { ok: false, path: target, message: 'المسار المحدد ليس مجلداً. اختر مجلداً يحتوي على ملفات الوسائط.' };
    }
  } catch {
    return { ok: false, path: target, message: 'لا يمكن فتح هذا المسار. تأكد أن القرص متصل وأن الصلاحيات متاحة.' };
  }
  let rows = [];
  try {
    rows = fs.readdirSync(target, { withFileTypes: true }).slice(0, 500).map((entry) => {
      const fullPath = path.join(target, entry.name);
      let childStat = null;
      try { childStat = fs.statSync(fullPath); } catch {}
      const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && !!childStat?.isDirectory?.());
      return {
        name: entry.name,
        path: fullPath,
        // 'dir' | 'file' — matches the web UI StorageEntry contract.
        type: isDirectory ? 'dir' : 'file',
        readable: !!childStat,
        size: childStat?.size || 0,
        modifiedAt: childStat?.mtimeMs || 0,
      };
    }).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'dir' ? -1 : 1));
  } catch {
    return { ok: false, path: target, message: 'لا توجد صلاحية لقراءة هذا المجلد.' };
  }
  return {
    ok: true,
    path: target,
    parent: path.dirname(target) !== target ? path.dirname(target) : '',
    entries: rows,
    folders: rows.filter((entry) => entry.type === 'dir').length,
    files: rows.filter((entry) => entry.type === 'file').length,
  };
}

function validateLibraryPath(rawPath) {
  const target = String(rawPath || '').trim();
  if (!target) return { ok: false, message: 'اختر مجلداً أولاً.' };
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) return { ok: false, message: 'هذا المسار ليس مجلداً.' };
    fs.accessSync(target, fs.constants.R_OK);
    const preview = browseStoragePath(target);
    return {
      ok: true,
      path: target,
      message: 'المجلد جاهز للإضافة.',
      folders: preview.folders || 0,
      files: preview.files || 0,
    };
  } catch {
    return { ok: false, path: target, message: 'لا يمكن قراءة هذا المجلد. تحقق من توصيل القرص أو صلاحيات الوصول.' };
  }
}

function libraryPathStatus(row) {
  const result = validateLibraryPath(row.path);
  const items = db.listMedia({ limit: 100000 }).filter((item) => String(item.path || '').startsWith(String(row.path || '')));
  return {
    ...row,
    status: result.ok ? 'connected' : 'disconnected',
    message: result.message,
    fileCount: items.length,
    lastScanAt: items.reduce((max, item) => Math.max(max, Number(item.scanned_at || 0)), 0),
  };
}

// Library sources for the modern web UI. A disconnected drive keeps its media
// records and simply reports online:false (media is never deleted on unplug).
function librarySourcesPayload() {
  return db.listPaths().map((row) => {
    const info = libraryPathStatus(row);
    const excludePaths = Array.isArray(row.exclude_paths) ? row.exclude_paths : Array.isArray(row.excludePaths) ? row.excludePaths : [];
    return {
      id: row.id,
      label: row.label || info.message || String(row.path || ''),
      path: row.path,
      kind: row.kind || 'movies',
      online: info.status === 'connected',
      mediaCount: info.fileCount,
      lastScan: info.lastScanAt || row.last_scan_at || null,
      message: info.message,
      excludePaths,
      exclude_paths: excludePaths,
      hideEmptyFolders: row.hideEmptyFolders !== false,
      hide_empty_folders: row.hideEmptyFolders !== false ? 1 : 0,
    };
  });
}

function normalizeExcludePaths(value, rootPath = '') {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n|,/) : [];
  const root = String(rootPath || '').trim();
  const seen = new Set();
  return raw
    .map((entry) => String(entry || '').trim())
    .filter(Boolean)
    .map((entry) => {
      if (!root || path.isAbsolute(entry)) return entry;
      return path.join(root, entry);
    })
    .map((entry) => path.normalize(entry).replace(/[\\/]+$/g, ''))
    .filter((entry) => {
      const key = entry.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 200);
}

// Aggregated service/system diagnostics for the admin diagnostics page.
function diagnosticsPayload(options) {
  const health = serviceHealth(options);
  let dbDiag = {};
  try { dbDiag = db.diagnostics(); } catch { dbDiag = {}; }
  const services = [
    { name: 'خادم الوسائط', ok: true, detail: 'يعمل' },
    { name: 'قنوات IPTV', ok: !!iptv.status, detail: 'وكيل البث' },
    { name: 'قاعدة البيانات', ok: !!dbDiag, detail: dbDiag.driver || (dbDiag.mediaFallbackPath ? 'JSON' : 'SQLite') },
    { name: 'البث المباشر', ok: webui.clientCount() >= 0, detail: `${webui.clientCount()} متصل` },
  ];
  return {
    health,
    services,
    system: {
      platform: os.platform(),
      arch: os.arch(),
      uptimeSec: Math.round(process.uptime()),
      memory: process.memoryUsage().rss,
      liveClients: webui.clientCount(),
      node: process.version,
    },
  };
}


function librarySections(items = listLibraryItems({ limit: 5000 })) {
  const sections = new Map();
  for (const item of items) {
    const section = item.section || (item.kind === 'episode' ? 'مسلسلات' : item.kind === 'audio' ? 'صوتيات' : item.kind === 'image' ? 'صور' : 'أفلام');
    const folder = item.folder || section;
    if (!sections.has(section)) sections.set(section, { name: section, count: 0, cover: '', folders: new Map() });
    const sec = sections.get(section);
    sec.count += 1;
    if (!sec.cover) sec.cover = mediaBackdropUrl(item) || mediaPosterUrl(item);
    const current = sec.folders.get(folder) || { name: folder, count: 0, cover: '' };
    current.count += 1;
    if (!current.cover) current.cover = mediaPosterUrl(item) || mediaBackdropUrl(item);
    sec.folders.set(folder, current);
  }
  return Array.from(sections.values()).map((sec) => ({
    name: sec.name,
    count: sec.count,
    cover: sec.cover || '',
    folders: Array.from(sec.folders.values()),
  }));
}

function normalizeRelativePath(value = '') {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/');
}

function isHiddenOrSystemEntry(name = '') {
  const lower = String(name || '').toLowerCase();
  return !lower || lower.startsWith('.') ||
    lower === '$recycle.bin' ||
    lower === 'system volume information' ||
    lower === '@eadir' ||
    lower === 'node_modules';
}

function isDirectoryLikeEntry(entry, parentPath) {
  if (!entry) return false;
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try { return fs.statSync(path.join(parentPath, entry.name)).isDirectory(); }
  catch { return false; }
}

function isWithinPath(rootPath, targetPath) {
  const relative = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

const UPLOAD_KIND_BY_EXT = new Map([
  ['.mp4', 'movie'], ['.m4v', 'movie'], ['.mkv', 'movie'], ['.webm', 'movie'],
  ['.mov', 'movie'], ['.avi', 'movie'], ['.ts', 'movie'], ['.flv', 'movie'], ['.wmv', 'movie'],
  ['.mp3', 'audio'], ['.m4a', 'audio'], ['.wav', 'audio'], ['.flac', 'audio'],
  ['.ogg', 'audio'], ['.aac', 'audio'], ['.opus', 'audio'], ['.wma', 'audio'],
  ['.jpg', 'image'], ['.jpeg', 'image'], ['.jpe', 'image'], ['.jfif', 'image'],
  ['.png', 'image'], ['.webp', 'image'], ['.avif', 'image'], ['.gif', 'image'], ['.bmp', 'image'],
  ['.pdf', 'book'], ['.epub', 'book'], ['.mobi', 'book'], ['.azw', 'book'], ['.azw3', 'book'],
  ['.cbz', 'book'], ['.cbr', 'book'], ['.djvu', 'book'],
  ['.txt', 'document'], ['.md', 'document'], ['.rtf', 'document'], ['.doc', 'document'],
  ['.docx', 'document'], ['.odt', 'document'], ['.ppt', 'document'], ['.pptx', 'document'],
  ['.xls', 'document'], ['.xlsx', 'document'], ['.csv', 'document'],
]);
const UPLOAD_COMPANION_EXT = new Set([...ARTWORK_EXT, '.srt', '.vtt', '.ass']);
const MAX_LIBRARY_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024;

function safeUploadName(value = '') {
  const base = path.basename(String(value || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  if (!base || base.startsWith('.') || base.length > 240 || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*(?:\.|$)/i.test(base)) return '';
  return base;
}

function sameOriginMutation(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  try { return new URL(origin).host === String(req.headers.host || ''); }
  catch { return false; }
}

async function receiveLibraryUpload(req, targetPath) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_LIBRARY_UPLOAD_BYTES) throw new Error('upload_too_large');
  const tempPath = path.join(path.dirname(targetPath), `.wiva-upload-${crypto.randomBytes(12).toString('hex')}.part`);
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > MAX_LIBRARY_UPLOAD_BYTES) return callback(new Error('upload_too_large'));
      callback(null, chunk);
    },
  });
  const abort = (error) => limiter.destroy(error);
  const onClose = () => { if (!req.complete) abort(new Error('upload_interrupted')); };
  req.on('error', abort);
  req.on('close', onClose);
  try {
    const writing = pipeline(limiter, fs.createWriteStream(tempPath, { flags: 'wx' }));
    req.pipe(limiter);
    await writing;
    if (!received) throw new Error('empty_upload');
    if (!req.complete || (declared > 0 && declared !== received)) throw new Error('upload_interrupted');
    if (fs.existsSync(targetPath)) throw new Error('file_exists');
    fs.renameSync(tempPath, targetPath);
    return received;
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  } finally {
    req.unpipe(limiter);
    req.off('error', abort);
    req.off('close', onClose);
  }
}

function sourceExcludeMatcher(source) {
  const root = path.resolve(String(source?.path || ''));
  const excludes = normalizeExcludePaths(source?.excludePaths || source?.exclude_paths || [], root)
    .map((entry) => path.resolve(entry).replace(/[\\/]+$/g, '').toLowerCase());
  return (targetPath) => {
    if (!excludes.length) return false;
    const target = path.resolve(String(targetPath || '')).replace(/[\\/]+$/g, '').toLowerCase();
    return excludes.some((entry) => target === entry || target.startsWith(entry + path.sep));
  };
}

function folderArtworkPathForSource(source, relPath = '') {
  if (!source) return '';
  const root = path.resolve(String(source.path || ''));
  const rel = normalizeRelativePath(relPath || '');
  const target = path.resolve(root, rel);
  const excluded = sourceExcludeMatcher(source);
  if (!isWithinPath(root, target) || excluded(target)) return '';
  return findFolderArtworkFile(target);
}

function folderCoverUrl(source, relPath = '') {
  const art = folderArtworkPathForSource(source, relPath);
  if (!art) return '';
  const query = relPath ? `?path=${encodeURIComponent(normalizeRelativePath(relPath))}` : '';
  return `/folder-art/${encodeURIComponent(String(source.id))}${query}`;
}

const LIBRARY_BROWSE_CACHE_LIMIT = 160;
const LIBRARY_BROWSE_CACHE_TTL_MS = 10 * 60 * 1000;
let libraryBrowseVersion = 1;
const libraryBrowseCache = new Map();
let libraryBrowseIndexCache = null;

function invalidateLibraryBrowseCache() {
  libraryBrowseVersion += 1;
  libraryBrowseCache.clear();
  libraryBrowseIndexCache = null;
  artworkDiscoveryCache.clear();
}

function notifyLibraryChanged() {
  invalidateLibraryBrowseCache();
  webui.broadcast('library', { changed: true });
}

async function requestLibraryScan(options, request = {}) {
  if (typeof options.startLibraryScan === 'function') {
    return options.startLibraryScan(request);
  }
  const cfg = typeof options.getLibraryConfig === 'function' ? options.getLibraryConfig() : {};
  const result = await scanner.scanAll({
    tmdbKey: cfg.tmdbKey || '',
    tmdbLang: cfg.tmdbLang || 'ar',
    thumbnailDir: cfg.thumbnailDir || '',
    sourceId: request.sourceId || null,
    force: Boolean(request.force),
  });
  notifyLibraryChanged();
  return { accepted: true, completed: true, status: { state: 'complete', active: false, result } };
}

function cachedLibraryBrowsePayload(query = {}) {
  const key = JSON.stringify({
    version: libraryBrowseVersion,
    mediaRevision: typeof db.mediaRevision === 'function' ? db.mediaRevision() : 0,
    sourceId: query.sourceId ? String(query.sourceId) : '',
    path: normalizeRelativePath(query.path || ''),
    search: normalizeLibrarySearchText(query.search || ''),
    manage: query.manage === true,
  });
  const cached = libraryBrowseCache.get(key);
  if (cached && Date.now() - cached.at < LIBRARY_BROWSE_CACHE_TTL_MS) {
    return cached.payload;
  }
  const payload = libraryBrowsePayload(query);
  libraryBrowseCache.set(key, { at: Date.now(), payload });
  if (libraryBrowseCache.size > LIBRARY_BROWSE_CACHE_LIMIT) {
    const firstKey = libraryBrowseCache.keys().next().value;
    if (firstKey) libraryBrowseCache.delete(firstKey);
  }
  return payload;
}

function libraryBrowseSources() {
  return db.listPaths().map((source) => {
    let online = source.status !== 'missing';
    try { online = online && fs.existsSync(source.path) && fs.statSync(source.path).isDirectory(); } catch { online = false; }
    return {
      id: source.id,
      name: source.label || path.basename(String(source.path || '').replace(/[\\/]+$/g, '')) || source.path,
      path: source.path,
      online,
      excludePaths: Array.isArray(source.excludePaths) ? source.excludePaths : Array.isArray(source.exclude_paths) ? source.exclude_paths : [],
      hideEmptyFolders: source.hideEmptyFolders !== false,
    };
  });
}

function emptyBrowseBucket() {
  return { folders: new Map(), files: [] };
}

function parentFolderPath(relPath = '') {
  const parts = normalizeRelativePath(relPath).split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

function cloneBrowseEntry(entry) {
  return {
    ...entry,
    media: entry.media ? { ...entry.media } : entry.media,
  };
}

function normalizeLibrarySearchText(value = '') {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase('ar')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function searchLibraryBrowseEntries(index, term) {
  const normalizedTerm = normalizeLibrarySearchText(term);
  if (!normalizedTerm) return [];
  const tokens = normalizedTerm.split(/\s+/).filter(Boolean);
  const results = [];
  const seen = new Set();

  for (const source of index.sources) {
    const sourceId = String(source.id);
    const sourceBuckets = index.bucketsBySource.get(sourceId);
    if (!sourceBuckets) continue;
    for (const bucket of sourceBuckets.values()) {
      for (const entry of [...bucket.folders.values(), ...bucket.files]) {
        const resultKey = `${sourceId}:${entry.type}:${entry.path}`;
        if (seen.has(resultKey)) continue;
        const media = entry.media || {};
        const haystack = normalizeLibrarySearchText([
          entry.name,
          entry.path,
          media.title,
          media.name,
          media.category,
          media.kind,
          media.format,
        ].filter(Boolean).join(' '));
        if (!tokens.every((token) => haystack.includes(token))) continue;
        seen.add(resultKey);
        results.push(cloneBrowseEntry(entry));
      }
    }
  }

  return results.sort((a, b) => {
    const aName = normalizeLibrarySearchText(a.name);
    const bName = normalizeLibrarySearchText(b.name);
    const aExact = aName === normalizedTerm ? 0 : aName.startsWith(normalizedTerm) ? 1 : 2;
    const bExact = bName === normalizedTerm ? 0 : bName.startsWith(normalizedTerm) ? 1 : 2;
    return aExact - bExact || a.name.localeCompare(b.name, undefined, { numeric: true });
  }).slice(0, 500);
}

function buildLibraryBrowseIndex() {
  const revision = typeof db.mediaRevision === 'function' ? db.mediaRevision() : 0;
  const sources = libraryBrowseSources();
  const sourceSignature = sources.map((source) => [
    source.id,
    source.path,
    source.online,
    (source.excludePaths || []).join('|'),
    source.hideEmptyFolders !== false ? 'hide-empty' : 'show-empty',
  ].join(':')).join('||');
  const key = `${revision}:${sourceSignature}`;
  if (libraryBrowseIndexCache?.key === key) return libraryBrowseIndexCache.index;

  const media = listLibraryItems({ limit: 100000 });
  const bucketsBySource = new Map();
  const itemsBySource = new Map();

  function bucket(sourceId, parentPath = '') {
    const sourceKey = String(sourceId);
    if (!bucketsBySource.has(sourceKey)) bucketsBySource.set(sourceKey, new Map());
    const sourceBuckets = bucketsBySource.get(sourceKey);
    const parentKey = normalizeRelativePath(parentPath);
    if (!sourceBuckets.has(parentKey)) sourceBuckets.set(parentKey, emptyBrowseBucket());
    return sourceBuckets.get(parentKey);
  }

  function upsertFolder(sourceId, parentPath, folderName, folderPath, item) {
    const b = bucket(sourceId, parentPath);
    const keyPath = normalizeRelativePath(folderPath);
    const current = b.folders.get(keyPath) || {
      type: 'folder',
      sourceId: String(sourceId),
      name: folderName,
      path: keyPath,
      count: 0,
      cover: '',
      online: true,
    };
    current.count += 1;
    if (!current.cover) current.cover = item?.backdrop || item?.poster || '';
    if (item?.online === false) current.online = false;
    b.folders.set(keyPath, current);
  }

  for (const item of media) {
    const sourceId = String(item.source_id || '');
    if (!sourceId) continue;
    if (!itemsBySource.has(sourceId)) itemsBySource.set(sourceId, []);
    itemsBySource.get(sourceId).push(item);

    const rel = normalizeRelativePath(item.relative_path || path.basename(item.path || item.title || ''));
    if (!rel) continue;
    const parts = rel.split('/').filter(Boolean);
    for (let index = 0; index < parts.length - 1; index += 1) {
      const parent = parts.slice(0, index).join('/');
      const folderPath = parts.slice(0, index + 1).join('/');
      upsertFolder(sourceId, parent, parts[index], folderPath, item);
    }
    const fileParent = parentFolderPath(rel);
    bucket(sourceId, fileParent).files.push({
      type: 'media',
      sourceId,
      name: item.title || parts.at(-1) || path.basename(item.path || ''),
      path: rel,
      media: item,
      cover: item.poster || item.backdrop || '',
      online: item.online !== false,
    });
  }

  const index = { sources, bucketsBySource, itemsBySource };
  libraryBrowseIndexCache = { key, index };
  return index;
}

function entriesForSource(source, currentPath = '', index = buildLibraryBrowseIndex(), manage = false) {
  const folders = new Map();
  const files = [];
  const sourceId = String(source.id);
  const sourceBuckets = index.bucketsBySource.get(sourceId);
  const indexed = sourceBuckets?.get(normalizeRelativePath(currentPath)) || emptyBrowseBucket();
  for (const [key, value] of indexed.folders) folders.set(key, cloneBrowseEntry(value));
  for (const value of indexed.files) files.push(cloneBrowseEntry(value));

  if (source?.online) {
    const root = path.resolve(String(source.path || ''));
    const target = path.resolve(root, normalizeRelativePath(currentPath));
    const excluded = sourceExcludeMatcher(source);
    if (isWithinPath(root, target) && !excluded(target)) {
      try {
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
          if (!isDirectoryLikeEntry(entry, target) || isHiddenOrSystemEntry(entry.name)) continue;
          const fullPath = path.join(target, entry.name);
          if (excluded(fullPath)) continue;
          const rel = normalizeRelativePath(path.relative(root, fullPath));
          if (!rel || folders.has(rel) || (!manage && source.hideEmptyFolders !== false)) continue;
          folders.set(rel, {
            type: 'folder',
            sourceId,
            name: entry.name,
            path: rel,
            count: 0,
            cover: folderCoverUrl(source, rel),
            online: true,
          });
        }
      } catch {}
    }
  }

  for (const folder of folders.values()) {
    const localCover = folderCoverUrl(source, folder.path);
    if (localCover) folder.cover = localCover;
  }
  return [
    ...Array.from(folders.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
    ...files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
  ];
}

function libraryBrowsePayload(query = {}) {
  const index = buildLibraryBrowseIndex();
  const sources = index.sources;
  const sourceId = query.sourceId ? String(query.sourceId) : '';
  const currentPath = normalizeRelativePath(query.path || '');
  const search = String(query.search || '').trim();

  if (search) {
    return {
      sourceId: '',
      source: null,
      path: '',
      breadcrumbs: [],
      entries: searchLibraryBrowseEntries(index, search),
      sources,
      search,
    };
  }

  if (!sourceId) {
    const entries = sources.flatMap((source) => {
      const sourceItems = index.itemsBySource.get(String(source.id)) || [];
      const directEntries = entriesForSource(source, '', index, query.manage);
      if (directEntries.length) return directEntries;
      if (source.online !== false) return [];
      const coverItem = sourceItems.find((item) => item.poster || item.backdrop) || sourceItems[0] || null;
      const localCover = folderCoverUrl(source, '');
      return [{
        type: 'folder',
        sourceId: source.id,
        name: source.name,
        path: '',
        fullPath: source.path,
        count: sourceItems.length,
        cover: localCover || coverItem?.backdrop || coverItem?.poster || '',
        online: source.online,
      }];
    });
    return { sourceId: '', path: '', breadcrumbs: [], entries, sources };
  }

  const source = sources.find((row) => String(row.id) === sourceId) || null;
  const crumbs = [];
  const crumbParts = currentPath ? currentPath.split('/').filter(Boolean) : [];
  for (let i = 0; i < crumbParts.length; i += 1) {
    crumbs.push({ name: crumbParts[i], path: crumbParts.slice(0, i + 1).join('/') });
  }
  return {
    sourceId,
    source,
    path: currentPath,
    breadcrumbs: crumbs,
    entries: source ? entriesForSource(source, currentPath, index, query.manage) : [],
    sources,
  };
}

function srtToVtt(text) {
  return 'WEBVTT\n\n' + String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2')
    .replace(/^\d+\n/gm, '');
}

function assTimeToVtt(value = '') {
  const match = /^(\d+):(\d{1,2}):(\d{1,2})[.](\d{1,2})$/.exec(String(value || '').trim());
  if (!match) return '';
  const [, hh, mm, ss, cs] = match;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(Number(cs) * 10).padStart(3, '0')}`;
}

function assToVtt(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const cues = [];
  for (const line of lines) {
    if (!line.startsWith('Dialogue:')) continue;
    const fields = line.slice('Dialogue:'.length).split(',');
    if (fields.length < 10) continue;
    const start = assTimeToVtt(fields[1]);
    const end = assTimeToVtt(fields[2]);
    if (!start || !end) continue;
    const body = fields.slice(9).join(',')
      .replace(/\{[^}]+\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .trim();
    if (!body) continue;
    cues.push(`${start} --> ${end}\n${body}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}`.trim() + '\n';
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// UTF-8 byte-order mark. Excel on Windows opens a BOM-less UTF-8 file with the
// legacy ANSI code page, which turns Arabic report text into mojibake. Prefixing
// the BOM makes Excel, LibreOffice, and Numbers detect UTF-8 correctly.
const CSV_BOM = '\uFEFF';

function reportCsv(rows) {
  const header = ['time', 'action', 'ip', 'targetType', 'targetId', 'targetName', 'bytes', 'status'];
  // CRLF line endings are the CSV standard and what Windows/Excel expect.
  const body = [header.join(',')]
    .concat((rows || []).map((row) => header.map((key) => csvEscape(key === 'time' ? new Date(row.at).toISOString() : row[key])).join(',')))
    .join('\r\n');
  return CSV_BOM + body + '\r\n';
}

function healthDiagnostics() {
  const items = db.listMedia({ limit: 100000 });
  const subs = items.flatMap((item) => db.listSubtitles(item.id).map((sub) => ({ ...sub, mediaTitle: item.title })));
  return {
    generatedAt: Date.now(),
    missingFiles: items.filter((item) => !item.remote_url && !fs.existsSync(item.path)).map((item) => ({ id: item.id, title: item.title, path: item.path })),
    unsupportedFormats: items.filter((item) => mediaType(item) === 'unsupported').map((item) => ({ id: item.id, title: item.title, path: item.path })),
    brokenSubtitles: subs.filter((sub) => !fs.existsSync(sub.path)).map((sub) => ({ id: sub.id, mediaId: sub.media_id, title: sub.mediaTitle, path: sub.path })),
  };
}

function serviceHealth(options = {}) {
  const state = typeof options.getSetupState === 'function' ? options.getSetupState() : {};
  const mediaStats = (() => { try { return db.mediaStats(); } catch { return null; } })();
  const iptvStatus = (() => { try { return iptv.status(); } catch { return {}; } })();
  const activeIptvStreams = Object.values(iptvStatus || {}).filter((stream) => (
    !!stream?.upstreamOpen || Number.isFinite(stream?.lastHitMs)
  )).length;
  return {
    ok: true,
    ready: true,
    app: 'WIVA',
    version: state.version || '',
    setupCompleted: !!state.setupCompleted,
    uptimeSeconds: Math.round(process.uptime()),
    ports: state.ports || {},
    urls: state.urls || {},
    services: {
      agent: { status: 'running' },
      library: { status: 'running', totalItems: mediaStats?.total ?? 0 },
      iptv: { status: 'ready', activeStreams: activeIptvStreams },
    },
    update: state.update || {},
    subscription: state.subscription ? {
      state: state.subscription.state,
      online: !!state.subscription.online,
      checkedAt: state.subscription.checkedAt,
      error: state.subscription.error || '',
    } : null,
    checkedAt: new Date().toISOString(),
  };
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = forwarded || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '') || 'unknown';
}

function isLoopbackRequest(req) {
  const ip = clientIp(req);
  return ip === '127.0.0.1' || ip === '::1';
}

function attachRequestAccounting(req, res, meta = {}) {
  const ip = clientIp(req);
  const userAgent = req.headers['user-agent'] || '';
  db.touchSession({
    ip,
    userAgent,
    path: req.url,
    targetType: meta.targetType,
    targetId: meta.targetId,
    targetName: meta.targetName,
  });
  let sent = 0;
  const originalWrite = res.write;
  const originalEnd = res.end;
  res.write = function writeWithAccounting(chunk, encoding, cb) {
    if (chunk) sent += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), encoding);
    return originalWrite.call(this, chunk, encoding, cb);
  };
  res.end = function endWithAccounting(chunk, encoding, cb) {
    if (chunk) sent += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), encoding);
    return originalEnd.call(this, chunk, encoding, cb);
  };
  res.once('finish', () => {
    db.addSessionBytes(ip, sent);
    db.addAccessLog({
      ip,
      userAgent,
      action: meta.action || 'stream',
      targetType: meta.targetType,
      targetId: meta.targetId,
      targetName: meta.targetName,
      bytes: sent,
      status: res.statusCode,
    });
  });
}

function denyIfBlocked(req, res, meta = {}) {
  const ip = clientIp(req);
  const userAgent = req.headers['user-agent'] || '';
  const block = db.isBlocked({ ip, userAgent });
  if (!block) return false;
  db.touchSession({
    ip,
    userAgent,
    path: req.url,
    targetType: meta.targetType,
    targetId: meta.targetId,
    targetName: meta.targetName,
  });
  db.addAccessLog({
    ip,
    userAgent,
    action: 'blocked',
    targetType: meta.targetType,
    targetId: meta.targetId,
    targetName: meta.targetName,
    status: 403,
    message: block.reason || 'blocked',
  });
  send(res, 403, `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>البث غير متاح</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080d1f;color:#e5e7eb;font-family:"Cairo",system-ui,-apple-system,Segoe UI,Tahoma,sans-serif;text-align:center;padding:24px}main{max-width:520px}h1{font-size:24px;margin:0 0 10px}p{color:#cbd5e1;line-height:1.7}</style></head><body><main><h1>البث غير متاح حالياً</h1><p>${escapeHtml(db.blockedMessage())}</p></main></body></html>`, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  return true;
}

function safeCloudIptvList(options = {}) {
  try {
    if (typeof options.getCloudIptv === 'function') return options.getCloudIptv() || [];
    if (typeof options.getCloudIptvChannels === 'function') return options.getCloudIptvChannels() || [];
    return cloudIptv.list();
  }
  catch { return []; }
}

function normalizeCloudIptvId(id) {
  return String(id || '').replace(/^cloud-/i, '');
}

function findCloudIptvChannel(rawId, options = {}) {
  const id = String(rawId || '');
  const normalized = normalizeCloudIptvId(id);
  const candidates = [id, normalized, `cloud-${normalized}`].filter(Boolean);
  if (typeof options.getCloudIptvChannel === 'function') {
    for (const candidate of candidates) {
      try {
        const channel = options.getCloudIptvChannel(candidate);
        if (channel) return channel;
      } catch {}
    }
  }
  for (const channel of safeCloudIptvList(options)) {
    const channelId = String(channel?.id || '');
    const channelNormalized = normalizeCloudIptvId(channelId);
    if (candidates.includes(channelId) || candidates.includes(channelNormalized) || candidates.includes(`cloud-${channelNormalized}`)) {
      return channel;
    }
  }
  try { return cloudIptv.getById(normalized); }
  catch { return null; }
}

function channelEnabled(ch) {
  const value = ch?.enabled;
  if (value === false || value === 0) return false;
  const text = String(value ?? 'true').trim().toLowerCase();
  return !['false', '0', 'off', 'disabled', 'no'].includes(text);
}

function liveChannelsPayload(options = {}) {
  const broadcastAllowed = featureAllowed(options, 'channels');
  const iptvAllowed = featureAllowed(options, 'iptv');
  const broadcast = broadcastAllowed && typeof options.getBroadcastChannels === 'function'
    ? options.getBroadcastChannels()
    : [];
  const iptv = iptvAllowed && typeof options.getIptvChannels === 'function'
    ? options.getIptvChannels()
    : [];
  const safeBroadcast = (Array.isArray(broadcast) ? broadcast : [])
    .filter((ch) => ch && channelEnabled(ch))
    .map((ch) => ({
      ...ch,
      id: String(ch.id),
      type: ch.type || 'broadcast',
      group: ch.group || ch.category || 'البث المحلي',
      enabled: true,
      playUrl: `/watch?ch=${encodeURIComponent(String(ch.id))}`,
    }));
  const safeIptv = (Array.isArray(iptv) ? iptv : [])
    .filter((ch) => ch && channelEnabled(ch))
    .map((ch) => ({
      ...ch,
      id: String(ch.id),
      type: 'iptv',
      group: ch.group || ch.category || 'IPTV',
      enabled: true,
      url: undefined,
      headers: undefined,
      playUrl: `/iptv/${encodeURIComponent(String(ch.id))}/index.m3u8`,
    }));
  return { broadcast: safeBroadcast, iptv: safeIptv, channels: [...safeBroadcast, ...safeIptv] };
}

function viewerStatePayload(req, res, options = {}) {
  const ctx = getViewerContext(req, res);
  const state = db.viewerState(ctx.viewerId);
  const favoriteIds = (Array.isArray(state.favorites) ? state.favorites : []).map(String);
  const watchLaterIds = (Array.isArray(state.watchLater) ? state.watchLater : []).map(String);
  const mediaForIds = (ids) => ids
    .map((id) => mediaPayload(db.getMedia(parseInt(id, 10))))
    .filter(Boolean);
  const history = (Array.isArray(state.history) ? state.history : []).map((row) => ({
    ...row,
    media: mediaPayload(db.getMedia(parseInt(row.mediaId, 10))),
  })).filter((row) => row.media);
  return {
    ...state,
    favorites: mediaForIds(favoriteIds),
    favoriteIds,
    watchLater: mediaForIds(watchLaterIds),
    watchLaterIds,
    history,
    account: ctx.account,
    signedIn: ctx.signedIn,
    permissions: { manageLibrary: isAdminRequest(req, options) },
    libraryPolicy: db.libraryPolicy(),
    ...liveChannelsPayload(options),
  };
}

function platformStatus(options = {}) {
  try {
    return typeof options.getPlatformStatus === 'function' ? options.getPlatformStatus() : null;
  } catch {
    return null;
  }
}

function featureAllowed(options = {}, feature) {
  if (typeof options.getPlatformStatus !== 'function') return true;
  const status = platformStatus(options);
  if (!status) return false;
  if (status.state === 'active' && status.features?.[feature]) return true;
  return false;
}

function platformGateMessage(status, feature) {
  const label = {
    channels: 'القنوات',
    iptv: 'IPTV',
    media: 'مكتبة الوسائط',
    webAdmin: 'إدارة الشبكة',
    analytics: 'التقارير',
    branding: 'التخصيص',
  }[feature] || feature;
  if (!status || status.state === 'unregistered') return `ميزة ${label} غير مفعلة بعد.`;
  if (status.state === 'pending') return `ميزة ${label} بانتظار موافقة مالك المنصة.`;
  if (status.state === 'expired') return `ميزة ${label} غير متاحة لأن الاشتراك منتهي.`;
  if (status.state === 'suspended') return `ميزة ${label} متوقفة مؤقتاً.`;
  return `ميزة ${label} غير موجودة في خطة الاشتراك الحالية.`;
}

function denyFeature(req, res, options, feature) {
  const status = platformStatus(options);
  const message = platformGateMessage(status, feature);
  if (String(req.headers.accept || '').includes('text/html')) {
    send(res, 402, `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>الميزة غير متاحة</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#080d1f;color:#e5e7eb;font-family:"Cairo",system-ui,-apple-system,Segoe UI,Tahoma,sans-serif;text-align:center;padding:24px}main{max-width:560px}h1{font-size:24px;margin:0 0 10px}p{color:#cbd5e1;line-height:1.7}</style></head><body><main><h1>الميزة غير متاحة حالياً</h1><p>${escapeHtml(message)}</p></main></body></html>`, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Manara-Error': encodeURIComponent(message),
    });
    return true;
  }
  sendJson(res, 402, {
    error: 'feature_unavailable',
    feature,
    message,
    platform: status ? { state: status.state, activationId: status.activationId || '' } : null,
  });
  return true;
}

function downloadRateLimiter(bytesPerSecond) {
  const rate = Math.max(1, Number(bytesPerSecond) || 1);
  const startedAt = Date.now();
  let sent = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      sent += chunk.length;
      const expectedElapsed = (sent / rate) * 1000;
      const delay = Math.max(0, expectedElapsed - (Date.now() - startedAt));
      if (delay > 2) setTimeout(() => callback(null, chunk), delay);
      else callback(null, chunk);
    },
  });
}

function pipeFileResponse(stream, res, { throttleBytesPerSecond = 0 } = {}) {
  const stages = throttleBytesPerSecond > 0
    ? [stream, downloadRateLimiter(throttleBytesPerSecond), res]
    : [stream, res];
  pipeline(...stages).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end();
  });
}

function streamFile(req, res, filePath, { download = false, downloadRateBytesPerSecond = 0 } = {}) {
  fs.stat(filePath, (err, stat) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d+)?/.exec(range);
      if (!m) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      const start = parseInt(m[1], 10);
      const end = Math.min(m[2] ? parseInt(m[2], 10) : stat.size - 1, stat.size - 1);
      if (start >= stat.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': type,
        ...(download ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}` } : {}),
      });
      pipeFileResponse(fs.createReadStream(filePath, { start, end }), res, { throttleBytesPerSecond: download ? downloadRateBytesPerSecond : 0 });
    } else {
      res.writeHead(200, {
        'Content-Length': stat.size,
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        ...(download ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}` } : {}),
      });
      pipeFileResponse(fs.createReadStream(filePath), res, { throttleBytesPerSecond: download ? downloadRateBytesPerSecond : 0 });
    }
  });
}

async function streamRemote(req, res, remoteUrl) {
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(remoteUrl, { headers });
  if (!upstream.ok && upstream.status !== 206) {
    res.writeHead(upstream.status || 502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Remote media failed: ${upstream.status} ${upstream.statusText}`);
    return;
  }
  const outHeaders = {
    'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
  };
  for (const h of ['content-length', 'content-range']) {
    const v = upstream.headers.get(h);
    if (v) outHeaders[h.replace(/(^|-)([a-z])/g, (m) => m.toUpperCase())] = v;
  }
  res.writeHead(upstream.status, outHeaders);
  Readable.fromWeb(upstream.body).pipe(res);
}

function createHandler(options = {}) {
  return async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const u = { pathname: parsedUrl.pathname, query: Object.fromEntries(parsedUrl.searchParams.entries()) };
    const configuredAdminPath = '/' + String(typeof options.getAdminPath === 'function' ? options.getAdminPath() : 'admin')
      .replace(/^\/+|\/+$/g, '')
      .replace(/[^\w\-./]/g, '');
    const adminBase = configuredAdminPath === '/' ? '/admin' : configuredAdminPath;
    const adminRouteBases = [...new Set(['/admin', adminBase])];
    const isAdminBase = adminRouteBases.some((base) => u.pathname === base || u.pathname.startsWith(`${base}/`));
    const isAdminApi = u.pathname === '/api/admin' || u.pathname.startsWith('/api/admin/');
    const isAdminLogin = u.pathname === '/admin/login' || u.pathname === `${adminBase}/login`;
    const isAdminLogout = u.pathname === '/admin/logout' || u.pathname === `${adminBase}/logout`;
    const isAdminRecovery = u.pathname === '/admin/recovery' || u.pathname === `${adminBase}/recovery`;
    setSecurityHeaders(res);
    if (u.pathname === '/api/insights') {
      if (process.env.WIVA_INSIGHTS_ENABLED !== '1') return sendJson(res, 404, {});
      if (req.method === 'GET') return sendJson(res, 200, { enabled: true });
      if (req.method !== 'POST' || !req.headers.origin || !sameOriginMutation(req) ||
          req.headers['content-type'] !== 'application/json') return sendJson(res, 403, {});
      try {
        const code = await require('./insights.cjs').ingest(req, db.diagnostics());
        return sendJson(res, code, { ok: code === 202 });
      } catch { return sendJson(res, 503, {}); }
    }
    if (u.pathname === '/api/admin/insights' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      res.setHeader('Cache-Control', 'no-store');
      if (process.env.WIVA_INSIGHTS_ENABLED !== '1') return sendJson(res, 200, { enabled: false });
      try {
        const store = require('./insights.cjs').get(db.diagnostics());
        return sendJson(res, 200, { enabled: true, counts: store.summary(), history: store.history() });
      }
      catch { return sendJson(res, 503, {}); }
    }
    if (!isAdminBase && !isAdminApi) res.setHeader('Access-Control-Allow-Origin', '*');
    if (isAdminApi && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase()) && !sameOriginMutation(req)) {
      return sendJson(res, 403, { ok: false, error: 'invalid_origin', message: 'تعذر التحقق من مصدر الطلب.' });
    }
    if (u.pathname === '/favicon.ico' || u.pathname === '/wiva-logo.png') {
      const asset = path.join(__dirname, '..', 'assets', u.pathname === '/favicon.ico' ? 'icon.png' : 'wiva.png');
      try {
        if (fs.existsSync(asset)) {
          return send(res, 200, fs.readFileSync(asset), {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400',
          });
        }
      } catch {}
      return send(res, 204, '', { 'Cache-Control': 'public, max-age=86400' });
    }
    if (u.pathname === '/hls.min.js') {
      const asset = path.join(__dirname, '..', 'renderer', 'hls.min.js');
      try {
        if (fs.existsSync(asset)) {
          return send(res, 200, fs.readFileSync(asset), {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
          });
        }
      } catch {}
      return send(res, 404, 'hls.js not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    let assetMatch = /^\/library-assets\/([a-z0-9_.-]+)$/.exec(u.pathname);
    if (assetMatch) {
      const asset = path.join(__dirname, '..', 'assets', 'library', assetMatch[1]);
      try {
        if (fs.existsSync(asset) && fs.statSync(asset).isFile()) {
          return send(res, 200, fs.readFileSync(asset), {
            'Content-Type': bundledAssetMime(asset),
            'Cache-Control': 'public, max-age=604800',
          });
        }
      } catch {}
      return send(res, 404, 'Asset not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    // Modern web UI: serve hashed static assets (JS/CSS/fonts) from webui/dist.
    if ((req.method === 'GET' || req.method === 'HEAD') && webui.isAvailable() && webui.serveStatic(req, res, u.pathname)) {
      return;
    }
    // Live status stream (Server-Sent Events) for the web UI.
    if (u.pathname === '/api/live') {
      return webui.liveHandler(req, res);
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      });
      res.end();
      return;
    }
    if (u.pathname === '/health' || u.pathname === '/ready' || u.pathname === '/api/agent/health') {
      return sendJson(res, 200, serviceHealth(options));
    }
    if (u.pathname === '/setup' || u.pathname === '/agent' || u.pathname.startsWith('/setup/')) {
      const state = typeof options.getSetupState === 'function' ? options.getSetupState() : {};
      // Once setup is complete, the setup entry point redirects to admin.
      if (state.setupCompleted && (u.pathname === '/setup' || u.pathname === '/agent')) {
        return send(res, 302, '', {
          Location: adminBase,
          'Cache-Control': 'no-store',
        });
      }
      // Modern setup wizard (single-page app).
      if ((req.method === 'GET' || req.method === 'HEAD') && webui.isAvailable() && webui.serveApp(req, res)) {
        return;
      }
      return uiUnavailable(res);
    }
    if (u.pathname === '/api/agent/state' || u.pathname === '/api/setup/state') {
      const state = typeof options.getSetupState === 'function' ? options.getSetupState() : {};
      return sendJson(res, 200, state);
    }
    if (u.pathname === '/api/platform/activation' && req.method === 'POST') {
      try {
        if (typeof options.requestPlatformActivation !== 'function') {
          return sendJson(res, 503, { ok: false, error: 'platform_activation_unavailable', message: 'Platform activation is not available in this build.' });
        }
        const body = await parseJsonBody(req);
        const status = await options.requestPlatformActivation(body);
        return sendJson(res, 200, { ok: true, subscription: status });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message || 'activation_failed' });
      }
    }
    if (u.pathname === '/api/platform/refresh' && (req.method === 'POST' || req.method === 'GET')) {
      try {
        const status = typeof options.refreshPlatformStatus === 'function'
          ? await options.refreshPlatformStatus()
          : platformStatus(options);
        return sendJson(res, 200, { ok: true, subscription: status || null });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || 'platform_refresh_failed' });
      }
    }
    if (u.pathname === '/api/setup/port-check') {
      const result = typeof options.checkPort === 'function'
        ? options.checkPort(u.query.port)
        : { ok: false, available: false, message: 'Port check is not available.' };
      return sendJson(res, 200, result);
    }
    if (u.pathname === '/api/setup/save' && req.method === 'POST') {
      try {
        const state = typeof options.getSetupState === 'function' ? options.getSetupState() : {};
        const recoveryToken = parseCookies(req).manara_admin_recovery || '';
        const recoveryOk = isLoopbackRequest(req)
          && recoveryToken
          && typeof options.verifyAdminRecoverySession === 'function'
          && options.verifyAdminRecoverySession(recoveryToken);
        if (state.setupCompleted && recoveryToken && !recoveryOk) {
          return sendJson(res, 403, { ok: false, error: 'invalid_recovery', message: 'رابط إعادة التعيين غير صالح أو انتهت صلاحيته.' });
        }
        if (state.setupCompleted && !recoveryOk && !requireAdmin(req, res, options, adminBase)) return;
        const body = await parseJsonBody(req);
        if (recoveryOk) {
          if (!body.adminPassword) {
            return sendJson(res, 400, { ok: false, error: 'adminPassword is required', message: 'أدخل كلمة مرور جديدة للمشرف.' });
          }
          const next = typeof options.applySetup === 'function'
            ? await options.applySetup({
              adminRecovery: true,
              adminUsername: body.adminUsername,
              adminPassword: body.adminPassword,
            })
            : state;
          if (typeof options.clearAdminRecoverySession === 'function') options.clearAdminRecoverySession(recoveryToken);
          return send(res, 200, JSON.stringify({ ok: true, state: next }), {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': 'manara_admin_recovery=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
            'Cache-Control': 'no-store',
          });
        }
        if (!body.networkName && !body.brandName) return sendJson(res, 400, { ok: false, error: 'networkName is required' });
        const next = typeof options.applySetup === 'function' ? await options.applySetup(body) : state;
        return sendJson(res, 200, { ok: true, state: next });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }
    if (isAdminLogin && typeof options.getPlatformStatus === 'function') {
      const status = platformStatus(options);
      if (!status || status.state !== 'active') {
        if ((req.method === 'GET' || req.method === 'HEAD') && webui.isAvailable() && webui.serveApp(req, res)) return;
        return sendJson(res, 403, {
          error: 'registration_required',
          message: platformGateMessage(status, 'webAdmin'),
          platform: status ? { state: status.state, activationId: status.activationId || '' } : null,
        });
      }
    }
    if (isAdminLogin && req.method === 'GET') {
      return send(res, 200, adminLoginPage('', adminBase), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    if (isAdminLogout) {
      const cookieToken = parseCookies(req).manara_admin || '';
      if (cookieToken && typeof options.clearAdminSession === 'function') options.clearAdminSession(cookieToken);
      return send(res, 302, '', {
        'Location': `${adminBase}/login`,
        'Set-Cookie': 'manara_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      });
    }
    if (isAdminRecovery && req.method === 'GET') {
      if (!isLoopbackRequest(req)) {
        return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      const token = String(parsedUrl.searchParams.get('token') || '');
      const ok = token && typeof options.verifyAdminRecoverySession === 'function' && options.verifyAdminRecoverySession(token);
      if (!ok) {
        return send(res, 403, 'Recovery link is invalid or expired.', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
      return send(res, 302, '', {
        'Location': '/setup/admin-account?recovery=1',
        'Set-Cookie': `manara_admin_recovery=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=900`,
        'Cache-Control': 'no-store',
      });
    }
    if (isAdminLogin && req.method === 'POST') {
      const rate = adminRateStatus(req);
      if (rate.locked) {
        const minutes = Math.max(1, Math.ceil(rate.retryAfterMs / 60000));
        return send(res, 429, adminLoginPage(`تم إيقاف محاولات الدخول مؤقتاً. حاول مرة أخرى بعد ${minutes} دقيقة.`, adminBase), {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Retry-After': String(Math.ceil(rate.retryAfterMs / 1000)),
        });
      }
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      const username = String(params.get('username') || '');
      const password = String(params.get('password') || '');
      if (verifyAdminCredentials(options, username, password)) {
        recordAdminLogin(req, true);
        const token = typeof options.issueAdminSession === 'function'
          ? options.issueAdminSession({ username })
          : Buffer.from(`${username}:${password}`).toString('base64');
        return send(res, 302, '', {
          'Location': adminBase,
          'Set-Cookie': `manara_admin=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`,
        });
      }
      recordAdminLogin(req, false);
      return send(res, 401, adminLoginPage('اسم المستخدم أو كلمة المرور غير صحيحة.', adminBase), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    }
    // Modern admin web app: official UI for /admin and every /admin/* route.
    const isAdminNav = isAdminBase
      || u.pathname.startsWith('/admin/')
      || u.pathname.startsWith(`${adminBase}/`);
    if (isAdminNav && (req.method === 'GET' || req.method === 'HEAD') && !u.pathname.startsWith('/api/')) {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (!featureAllowed(options, 'webAdmin')) return denyFeature(req, res, options, 'webAdmin');
      if (webui.isAvailable() && webui.serveApp(req, res)) return;
      return uiUnavailable(res);
    }
    if (/^\/api\/admin\//.test(u.pathname) && !featureAllowed(options, 'webAdmin')) {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return denyFeature(req, res, options, 'webAdmin');
    }
    if (u.pathname === '/live' || u.pathname.startsWith('/live/') || u.pathname.startsWith('/watch/channel/')) {
      if (!featureAllowed(options, 'channels') && !featureAllowed(options, 'iptv')) return denyFeature(req, res, options, 'iptv');
      if ((req.method === 'GET' || req.method === 'HEAD') && webui.isAvailable() && webui.serveApp(req, res)) {
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        return uiUnavailable(res);
      }
    }
    if (u.pathname === '/library' || u.pathname.startsWith('/library/')
        || u.pathname.startsWith('/watch/media/') || u.pathname === '/search'
        || u.pathname === '/favorites' || u.pathname === '/account') {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      if ((req.method === 'GET' || req.method === 'HEAD') && webui.isAvailable() && webui.serveApp(req, res)) {
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        return uiUnavailable(res);
      }
    }
    if (u.pathname === '/api/library') {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const media = listLibraryItems(u.query);
      return sendJson(res, 200, {
        media,
        items: media,
        sections: librarySections(media),
        theme: db.mediaTheme(),
        viewer: db.viewerState(getViewerId(req, res)),
      });
    }
    if (u.pathname === '/api/library/browse') {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const manage = u.query.manage === '1' && isAdminRequest(req, options);
      return sendJson(res, 200, cachedLibraryBrowsePayload({ ...u.query, manage }));
    }
    // --- Modern web UI admin API: library sources ---
    if (u.pathname === '/api/admin/library/sources' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, { sources: librarySourcesPayload() });
    }
    if (u.pathname === '/api/admin/library/sources' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const validation = validateLibraryPath(body.path);
        if (!validation.ok) return sendJson(res, 400, { error: 'invalid_path', message: validation.message });
        db.addPath(validation.path, body.kind || 'movies', 0, {
          excludePaths: normalizeExcludePaths(body.excludePaths || body.exclude_paths || [], validation.path),
          hideEmptyFolders: body.hideEmptyFolders !== false && body.hide_empty_folders !== false,
        });
        const source = db.listPaths().find((row) => String(row.path) === String(validation.path));
        const scan = await requestLibraryScan(options, { reason: 'source-added', sourceId: source?.id || null });
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { path: validation.path, scanStarted: true });
        return sendJson(res, 200, { ok: true, scan, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    let sourceMatch = /^\/api\/admin\/library\/sources\/(\d+)$/.exec(u.pathname);
    if (sourceMatch && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const id = parseInt(sourceMatch[1], 10);
        const current = db.listPaths().find((row) => String(row.id) === String(id));
        if (!current) return sendJson(res, 404, { error: 'not_found', message: 'مصدر المكتبة غير موجود.' });
        const body = await parseJsonBody(req);
        const updated = db.updatePath(id, {
          kind: body.kind || current.kind,
          label: body.label,
          excludePaths: body.excludePaths !== undefined || body.exclude_paths !== undefined
            ? normalizeExcludePaths(body.excludePaths || body.exclude_paths || [], current.path)
            : current.exclude_paths,
          hideEmptyFolders: body.hideEmptyFolders !== undefined || body.hide_empty_folders !== undefined
            ? Boolean(body.hideEmptyFolders ?? body.hide_empty_folders)
            : current.hideEmptyFolders !== false,
        });
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { sourceId: id, updated: true });
        return sendJson(res, 200, { ok: true, source: updated, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    sourceMatch = /^\/api\/admin\/library\/sources\/(\d+)$/.exec(u.pathname);
    if (sourceMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const id = parseInt(sourceMatch[1], 10);
        const current = db.listPaths().find((row) => String(row.id) === String(id));
        if (!current) return sendJson(res, 404, { error: 'not_found', message: 'مصدر المكتبة غير موجود.' });
        if (Number(current.locked || 0)) return sendJson(res, 403, { error: 'locked_source', message: 'لا يمكن حذف هذا المصدر.' });
        db.deleteMissingForSource(id, []);
        db.removePath(id);
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { sourceId: id, deleted: true });
        return sendJson(res, 200, { ok: true, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    sourceMatch = /^\/api\/admin\/library\/sources\/(\d+)\/excludes$/.exec(u.pathname);
    if (sourceMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const id = parseInt(sourceMatch[1], 10);
        const current = db.listPaths().find((row) => String(row.id) === String(id));
        if (!current) return sendJson(res, 404, { error: 'not_found', message: 'مصدر المكتبة غير موجود.' });
        const body = await parseJsonBody(req);
        const excludePath = normalizeExcludePaths([body.path || body.excludePath], current.path)[0];
        if (!excludePath) return sendJson(res, 400, { error: 'invalid_path', message: 'اختر مساراً لاستثنائه.' });
        const updated = db.addPathExclude(id, excludePath);
        const scan = await requestLibraryScan(options, { reason: 'exclude-added', sourceId: id });
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { sourceId: id, excluded: true });
        return sendJson(res, 200, { ok: true, scan, source: updated, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    if (sourceMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const id = parseInt(sourceMatch[1], 10);
        const current = db.listPaths().find((row) => String(row.id) === String(id));
        if (!current) return sendJson(res, 404, { error: 'not_found', message: 'مصدر المكتبة غير موجود.' });
        const excludePath = normalizeExcludePaths([u.query.path || ''], current.path)[0];
        if (!excludePath) return sendJson(res, 400, { error: 'invalid_path', message: 'اختر مساراً لحذف الاستثناء.' });
        const updated = db.removePathExclude(id, excludePath);
        const scan = await requestLibraryScan(options, { reason: 'exclude-removed', sourceId: id });
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { sourceId: id, included: true });
        return sendJson(res, 200, { ok: true, scan, source: updated, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    sourceMatch = /^\/api\/admin\/library\/sources\/(\d+)\/rescan$/.exec(u.pathname);
    if (sourceMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const sourceId = Number(sourceMatch[1]);
        const scan = await requestLibraryScan(options, { reason: 'source-rescan', sourceId });
        webui.broadcast('library', { sourceId, scanStarted: true });
        return sendJson(res, 200, { ok: true, scan, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    sourceMatch = /^\/api\/admin\/library\/sources\/(\d+)\/relink$/.exec(u.pathname);
    if (sourceMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const validation = validateLibraryPath(body.path);
        if (!validation.ok) return sendJson(res, 400, { error: 'invalid_path', message: validation.message });
        const id = parseInt(sourceMatch[1], 10);
        const existing = db.listPaths().find((row) => String(row.id) === String(id));
        const samePath = existing && String(existing.path) === String(body.path);
        if (samePath) {
          // Same drive came back online — just mark it connected again.
          db.updatePathStatus(id, { status: 'connected' });
        } else {
          // Drive re-mounted at a new location: repoint without deleting media.
          const kind = existing ? existing.kind : 'movies';
          db.deleteMissingForSource(id, []);
          db.removePath(id);
          db.addPath(body.path, kind || 'movies', 0);
        }
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { sourceId: id, relinked: true });
        return sendJson(res, 200, { ok: true, sources: librarySourcesPayload() });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    // --- Modern web UI admin API: IPTV list + two-phase import ---
    if (u.pathname === '/api/admin/iptv' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      let cloud = [];
      try {
        cloud = safeCloudIptvList(options);
      } catch { cloud = []; }
      const local = db.listIptv().map((ch) => ({ ...ch, sourceKind: 'local' }));
      return sendJson(res, 200, { channels: [...cloud, ...local] });
    }
    if (u.pathname === '/api/admin/iptv/import/preview' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const sourceUrl = body.url ? validateIptvUrl(body.url) : '';
        const opts = { sourceUrl, name: body.name, liveOnly: body.liveOnly === true, maxRows: 50000 };
        let preview;
        if (!body.content && sourceUrl) {
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          const resp = await fetch(sourceUrl, { redirect: 'follow', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]) });
          if (!resp.ok || !resp.body) {
            await resp.body?.cancel();
            return sendJson(res, 400, { error: 'fetch_failed', message: `تعذر جلب القائمة (${resp.status}).` });
          }
          preview = await parseM3UStream(resp.body, { ...opts, baseUrl: resp.url || sourceUrl });
        } else preview = parseM3UPreview(body.content || '', opts);
        return sendJson(res, 200, { ...preview, count: preview.channels.length });
      } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.code || 'import_failed', message: e.message }); }
    }
    if (u.pathname === '/api/admin/iptv/import/commit' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const channels = (Array.isArray(body.channels) ? body.channels : [])
          .filter((ch) => ch && ch.url)
          .map((ch) => ({ ...ch, url: validateIptvUrl(ch.url) }));
        if (channels.length > 50000) return sendJson(res, 400, { error: 'catalog_too_large', message: 'حد الاستيراد 50 ألف قناة في الدفعة الواحدة.' });
        const existing = new Set(db.listIptv().map(channel => channel.url));
        const fresh = channels.filter(ch => {
          if (existing.has(ch.url)) return false;
          existing.add(ch.url);
          return true;
        }).map(ch => ({ name: ch.name || 'قناة', url: ch.url, category: ch.group || ch.category || '', logo: ch.logo || '', enabled: true }));
        const added = db.addIptvBatch(fresh).length;
        if (added) {
          if (options.onChannelsChanged) options.onChannelsChanged();
          webui.broadcast('iptv', { added });
        }
        return sendJson(res, 200, { ok: true, added, skipped: channels.length - added });
      } catch (e) { return sendJson(res, e.statusCode || 500, { ok: false, error: e.code || e.message, message: e.message }); }
    }
    // --- Modern web UI admin API: viewers / messages / reports / diagnostics ---
    if (u.pathname === '/api/admin/viewers' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const viewers = typeof db.listViewerAccounts === 'function' ? db.listViewerAccounts() : [];
      const sessions = typeof db.listSessions === 'function' ? db.listSessions() : [];
      return sendJson(res, 200, { viewers, sessions });
    }
    if (u.pathname === '/api/admin/messages' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const messages = typeof db.listViewerMessages === 'function' ? db.listViewerMessages() : [];
      return sendJson(res, 200, { messages });
    }
    if (u.pathname === '/api/admin/reports' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const stats = typeof db.mediaStats === 'function' ? db.mediaStats() : {};
      const sessions = typeof db.listSessions === 'function' ? db.listSessions() : [];
      const viewers = typeof db.listViewerAccounts === 'function' ? db.listViewerAccounts() : [];
      const logs = typeof db.listAccessLogs === 'function' ? db.listAccessLogs(1000) : [];
      const iptvRows = Object.values(iptv.status() || {});
      const iptvTotals = iptvRows.reduce((acc, row) => {
        acc.activeIptvViewers += Number(row.viewers) || 0;
        acc.peakIptvViewers = Math.max(acc.peakIptvViewers, Number(row.peakViewers) || 0);
        acc.iptvUpstreamBytes += Number(row.totalUpstreamBytes) || 0;
        acc.iptvDownstreamBytes += Number(row.totalDownstreamBytes) || 0;
        acc.iptvProviderRequests += Number(row.upstreamRequests) || 0;
        acc.iptvErrors += Number(row.errors) || 0;
        acc.iptvCacheHits += Number(row.cacheHits) || 0;
        acc.iptvCacheMisses += Number(row.cacheMisses) || 0;
        const ttfb = Number(row.lastUpstreamTtfbMs) || 0;
        const firstByte = Number(row.lastSegmentFirstByteMs) || 0;
        if (ttfb > 0) {
          acc.iptvMeasuredChannels += 1;
          acc.iptvUpstreamTtfbTotalMs += ttfb;
          acc.iptvMaxUpstreamTtfbMs = Math.max(acc.iptvMaxUpstreamTtfbMs, ttfb);
        }
        if (firstByte > 0) acc.iptvMaxSegmentFirstByteMs = Math.max(acc.iptvMaxSegmentFirstByteMs, firstByte);
        return acc;
      }, {
        activeIptvViewers: 0,
        peakIptvViewers: 0,
        iptvUpstreamBytes: 0,
        iptvDownstreamBytes: 0,
        iptvProviderRequests: 0,
        iptvErrors: 0,
        iptvCacheHits: 0,
        iptvCacheMisses: 0,
        iptvMeasuredChannels: 0,
        iptvUpstreamTtfbTotalMs: 0,
        iptvMaxUpstreamTtfbMs: 0,
        iptvMaxSegmentFirstByteMs: 0,
      });
      const cacheTotal = iptvTotals.iptvCacheHits + iptvTotals.iptvCacheMisses;
      const iptvAverageUpstreamTtfbMs = iptvTotals.iptvMeasuredChannels
        ? Math.round(iptvTotals.iptvUpstreamTtfbTotalMs / iptvTotals.iptvMeasuredChannels)
        : 0;
      delete iptvTotals.iptvUpstreamTtfbTotalMs;
      delete iptvTotals.iptvMeasuredChannels;
      return sendJson(res, 200, {
        totalMedia: stats.total || stats.count || 0,
        totalMovies: stats.movies || 0,
        totalEpisodes: stats.episodes || 0,
        totalViewers: viewers.length,
        activeSessions: sessions.length,
        totalRequests: logs.length,
        sources: librarySourcesPayload().length,
        ...iptvTotals,
        iptvAverageUpstreamTtfbMs,
        iptvCacheHitRate: cacheTotal ? Math.round((iptvTotals.iptvCacheHits / cacheTotal) * 100) : 0,
        stats,
        iptv: iptvRows,
      });
    }
    if (u.pathname === '/api/admin/diagnostics' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, diagnosticsPayload(options));
    }
    if (u.pathname === '/api/admin/update' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const update = typeof options.getUpdateStatus === 'function' ? options.getUpdateStatus() : {};
      return sendJson(res, 200, { ok: true, update });
    }
    if (u.pathname === '/api/admin/update/check' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (typeof options.checkForUpdate !== 'function') return sendJson(res, 503, { ok: false, error: 'Update service is unavailable.' });
      return sendJson(res, 200, await options.checkForUpdate());
    }
    if (u.pathname === '/api/admin/update/download' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (typeof options.downloadUpdate !== 'function') return sendJson(res, 503, { ok: false, error: 'Update service is unavailable.' });
      return sendJson(res, 200, await options.downloadUpdate());
    }
    if (u.pathname === '/api/admin/update/install' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (typeof options.installUpdate !== 'function') return sendJson(res, 503, { ok: false, error: 'Update service is unavailable.' });
      return sendJson(res, 200, await options.installUpdate());
    }
    let m = /^\/media-art\/(\d+)\/poster$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const item = db.getMedia(parseInt(m[1], 10));
      const art = findArtworkFile(item);
      if (!art) return send(res, 404, 'Artwork not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return send(res, 200, fs.readFileSync(art), {
        'Content-Type': artworkMime(art),
        'Cache-Control': 'public, max-age=86400',
      });
    }
    m = /^\/media-thumb\/([a-f0-9]{40}\.jpg)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const cfg = typeof options.getLibraryConfig === 'function' ? options.getLibraryConfig() : {};
      const thumbnailDir = String(cfg.thumbnailDir || '');
      const thumb = thumbnailDir ? path.join(thumbnailDir, m[1]) : '';
      try {
        if (!thumb || !fs.existsSync(thumb) || !fs.statSync(thumb).isFile()) {
          return send(res, 404, 'Thumbnail not found', { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        return send(res, 200, fs.readFileSync(thumb), {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'public, max-age=604800',
        });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }
    m = /^\/tmdb-art\/(w\d+|original)\/([A-Za-z0-9._-]+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      try {
        const cfg = typeof options.getLibraryConfig === 'function' ? options.getLibraryConfig() : {};
        const body = await fetchTmdbArtwork(m[1], m[2], String(cfg.thumbnailDir || ''));
        return send(res, 200, body, {
          'Content-Type': artworkMime(m[2]),
          'Cache-Control': 'public, max-age=2592000, immutable',
        });
      } catch {
        return send(res, 404, 'Artwork not available', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      }
    }
    m = /^\/folder-art\/(\d+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const source = db.listPaths().find((row) => String(row.id) === String(m[1]));
      const art = folderArtworkPathForSource(source, u.query.path || '');
      if (!art) return send(res, 404, 'Folder artwork not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return send(res, 200, fs.readFileSync(art), {
        'Content-Type': artworkMime(art),
        'Cache-Control': 'public, max-age=86400',
      });
    }
    m = /^\/player\/(\d+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      // Legacy player URL: redirect to the modern SPA watch route.
      return send(res, 302, '', {
        Location: `/watch/media/${m[1]}`,
        'Cache-Control': 'no-store',
      });
    }
    if (u.pathname === '/api/admin/state') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, {
        broadcast: db.listBroadcastChannels(),
        iptv: db.listIptv(),
        cloudIptv: safeCloudIptvList(options),
        iptvPolicy: typeof options.getIptvPolicy === 'function' ? options.getIptvPolicy() : {},
        cloudIptvStatus: cloudIptv.status(),
        iptvStatus: iptv.status(),
        media: db.listMedia({ limit: 500 }),
        mediaStats: db.mediaStats(),
        sessions: db.listSessions(),
        viewerAccounts: db.listViewerAccounts(),
        viewerMessages: db.listViewerMessages(200),
        blocks: db.listBlocks(),
        logs: db.listAccessLogs(200),
        blockedMessage: db.blockedMessage(),
      });
    }
    if (u.pathname === '/api/admin/capture-sources' || u.pathname === '/api/admin/capture/devices' || u.pathname === '/api/admin/capture/screens' || u.pathname === '/api/admin/capture/windows' || u.pathname === '/api/admin/capture/audio-devices') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const sources = typeof options.listCaptureSources === 'function'
          ? await options.listCaptureSources()
          : {};
        const payload = {
          screens: Array.isArray(sources.screens) ? sources.screens : [],
          windows: Array.isArray(sources.windows) ? sources.windows : [],
          videoDevices: Array.isArray(sources.videoDevices) ? sources.videoDevices : [],
          audioDevices: Array.isArray(sources.audioDevices) ? sources.audioDevices : [],
          message: sources.message || '',
        };
        if (u.pathname === '/api/admin/capture/screens') return sendJson(res, 200, { screens: payload.screens });
        if (u.pathname === '/api/admin/capture/windows') return sendJson(res, 200, { windows: payload.windows });
        if (u.pathname === '/api/admin/capture/audio-devices') return sendJson(res, 200, { audioDevices: payload.audioDevices });
        return sendJson(res, 200, payload);
      } catch (e) {
        return sendJson(res, 200, { screens: [], windows: [], videoDevices: [], audioDevices: [], message: e.message || 'تعذر قراءة الأجهزة.' });
      }
    }
    if (u.pathname === '/api/admin/capture/probe' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        if (typeof options.probeCaptureSource === 'function') {
          const result = await options.probeCaptureSource(body);
          return sendJson(res, 200, { ok: result.ok !== false, message: result.message || '', ...result });
        }
        // Fallback: validate that a source selection was provided.
        const hasSelection = !!(body.deviceId || body.screenId || body.windowId || body.source || body.kind);
        return sendJson(res, 200, {
          ok: hasSelection,
          message: hasSelection ? 'المصدر جاهز للمعاينة.' : 'اختر مصدر التقاط أولاً.',
        });
      } catch (e) { return sendJson(res, 500, { ok: false, message: e.message }); }
    }
    if (u.pathname === '/api/admin/storage/roots' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      // Disks/drives of the *Agent* machine (not the browser device), so the
      // in-app file browser can list sources without a manual path. An
      // unreadable drive is reported as offline instead of being hidden.
      const roots = storageRoots().map((r) => ({ ...r, online: r.readable !== false }));
      return sendJson(res, 200, { roots });
    }
    if (u.pathname === '/api/admin/storage/browse' || u.pathname === '/api/admin/files') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, browseStoragePath(u.query.path || ''));
    }
    if (u.pathname === '/api/admin/storage/validate' || u.pathname === '/api/admin/files/validate') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const pathFromBody = req.method === 'POST' ? (await parseJsonBody(req)).path : u.query.path;
      return sendJson(res, 200, validateLibraryPath(pathFromBody || ''));
    }
    if (u.pathname === '/api/admin/iptv' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        if (!body.name || !body.url) return sendJson(res, 400, { error: 'name and url are required' });
        const id = db.addIptv({ ...body, url: validateIptvUrl(body.url), enabled: true });
        if (options.onChannelsChanged) options.onChannelsChanged();
        return sendJson(res, 200, db.getIptv(id));
      } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.code || 'import_failed', message: e.message }); }
    }
    if (u.pathname === '/api/admin/iptv-policy' && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const current = typeof options.getIptvPolicy === 'function' ? options.getIptvPolicy() : {};
        const fallback = {
          iptvGlobalLimitBytes: Math.max(0, Number(body.iptvGlobalLimitBytes ?? current.iptvGlobalLimitBytes ?? 0) || 0),
          cloudIptvRefreshMinutes: Math.max(1, Math.min(1440, Number(body.cloudIptvRefreshMinutes ?? current.cloudIptvRefreshMinutes ?? 3) || 3)),
        };
        const policy = typeof options.updateIptvPolicy === 'function' ? options.updateIptvPolicy(fallback) : fallback;
        return sendJson(res, 200, { ok: true, policy, cloudIptvStatus: cloudIptv.status() });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    let adminMatch = /^\/api\/admin\/iptv\/(\d+)(?:\/toggle)?$/.exec(u.pathname);
    if (adminMatch && (req.method === 'PUT' || req.method === 'PATCH')) {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const ch = db.getIptv(adminMatch[1]);
        if (!ch) return sendJson(res, 404, { error: 'not found' });
        const body = await parseJsonBody(req);
        const updated = db.updateIptv(adminMatch[1], {
          ...ch,
          ...body,
          name: String(body.name ?? ch.name ?? '').trim() || ch.name,
          url: validateIptvUrl(String(body.url ?? ch.url ?? '').trim() || ch.url),
          category: String(body.category ?? ch.category ?? '').trim(),
          logo: String(body.logo ?? ch.logo ?? '').trim(),
          enabled: body.enabled == null ? ch.enabled : body.enabled,
        });
        if (options.onChannelsChanged) options.onChannelsChanged();
        webui.broadcast('iptv', { updated: adminMatch[1] });
        return sendJson(res, 200, updated);
      } catch (e) { return sendJson(res, e.statusCode || 500, { error: e.code || e.message, message: e.message }); }
    }
    if (adminMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      db.removeIptv(adminMatch[1]);
      if (options.onChannelsChanged) options.onChannelsChanged();
      return sendJson(res, 200, { ok: true });
    }
    adminMatch = /^\/api\/admin\/iptv\/(\d+)\/toggle$/.exec(u.pathname);
    if (adminMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const ch = db.getIptv(adminMatch[1]);
      if (!ch) return sendJson(res, 404, { error: 'not found' });
      const updated = db.updateIptv(adminMatch[1], { ...ch, enabled: !ch.enabled });
      if (options.onChannelsChanged) options.onChannelsChanged();
      return sendJson(res, 200, updated);
    }
    adminMatch = /^\/api\/admin\/iptv\/(cloud-[^/]+)\/toggle$/i.exec(u.pathname);
    if (adminMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const current = safeCloudIptvList(options).find((ch) => String(ch.id) === String(adminMatch[1]));
        if (!current) return sendJson(res, 404, { error: 'not found' });
        if (typeof options.setCloudIptvEnabled !== 'function') {
          return sendJson(res, 501, { error: 'cloud_iptv_toggle_unavailable' });
        }
        const updated = options.setCloudIptvEnabled(adminMatch[1], current.enabled === false || current.enabled === 0);
        if (options.onChannelsChanged) options.onChannelsChanged();
        return sendJson(res, 200, updated);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    const broadcastApiPaths = ['/api/admin/broadcast', '/api/admin/channels', '/api/admin/broadcast-channels'];
    if (broadcastApiPaths.includes(u.pathname) && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, { channels: db.listBroadcastChannels() });
    }
    if (broadcastApiPaths.includes(u.pathname) && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      // Add a single broadcast channel. The modern "add channel" wizard sends a
      // flat payload (captureKind + sourceId + audioId); a pre-built `source`
      // object is also accepted. This avoids the client having to replace the
      // whole channel list (PUT) just to append one channel.
      try {
        const body = await parseJsonBody(req);
        const name = String(body.name || '').trim();
        if (!name) return sendJson(res, 400, { error: 'name_required', message: 'أدخل اسم القناة قبل الحفظ.' });
        let source = body.source && typeof body.source === 'object' ? body.source : null;
        if (!source) {
          const type = String(body.captureKind || body.sourceType || 'screen').trim();
          const sourceId = String(body.sourceId || '').trim();
          const sourceName = String(body.sourceName || '').trim();
          source = type === 'url'
            ? { type: 'url', url: sourceId, name: sourceName, matchName: sourceName }
            : { type, id: sourceId, name: sourceName, matchName: sourceName };
        } else {
          source = {
            ...source,
            matchName: String(source.matchName || source.name || body.sourceName || '').trim(),
          };
        }
        const channel = db.upsertBroadcastChannel({
          id: body.id || ('ch_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex')),
          name,
          description: body.description || '',
          source,
          audioDeviceId: String(body.audioId || body.audioDeviceId || 'none').trim() || 'none',
          audioDeviceName: String(body.audioName || body.audioDeviceName || '').trim(),
          audioDeviceMatchName: String(body.audioDeviceMatchName || body.audioName || body.audioDeviceName || '').trim(),
          resolution: body.resolution || '1920x1080',
          fps: body.fps || 30,
          bitrateKbps: body.bitrateKbps || 8000,
          audioBitrateKbps: body.audioBitrateKbps || 256,
          audioMode: body.audioMode || 'direct',
          audioGain: body.audioGain || 1,
          autoStart: !!body.autoStart,
          enabled: body.enabled !== false,
        });
        if (options.onChannelsChanged) options.onChannelsChanged();
        webui.broadcast('channels', { added: channel.id });
        return sendJson(res, 200, channel);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (broadcastApiPaths.includes(u.pathname) && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        let nextChannels = Array.isArray(body.channels) ? body.channels : null;
        if (!nextChannels && (body.channel || body.name)) {
          const existing = db.listBroadcastChannels();
          nextChannels = [...existing, body.channel || body];
        }
        if (!Array.isArray(nextChannels)) return sendJson(res, 400, { error: 'channels must be an array' });
        const channels = db.setBroadcastChannels(nextChannels);
        if (options.onChannelsChanged) options.onChannelsChanged();
        return sendJson(res, 200, { channels });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    adminMatch = /^\/api\/admin\/(?:broadcast|channels|broadcast-channels)\/([^/]+)$/.exec(u.pathname);
    if (adminMatch && (req.method === 'PUT' || req.method === 'PATCH')) {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const id = decodeURIComponent(adminMatch[1]);
        const current = db.listBroadcastChannels().find((ch) => String(ch.id) === String(id));
        if (!current) return sendJson(res, 404, { error: 'not found' });
        const body = await parseJsonBody(req);
        let source = body.source && typeof body.source === 'object' ? body.source : current.source || {};
        if (body.sourceId || body.captureKind || body.sourceName) {
          const type = String(body.captureKind || body.sourceType || source.type || 'screen').trim();
          source = {
            ...source,
            type,
            id: String(body.sourceId || source.id || '').trim(),
            name: String(body.sourceName || source.name || '').trim(),
            matchName: String(body.sourceMatchName || body.sourceName || source.matchName || source.name || '').trim(),
          };
        }
        const channel = db.upsertBroadcastChannel({
          ...current,
          ...body,
          id,
          name: String(body.name ?? current.name ?? '').trim() || current.name,
          description: body.description ?? current.description ?? '',
          source,
          audioDeviceId: String(body.audioId ?? body.audioDeviceId ?? current.audioDeviceId ?? 'none').trim() || 'none',
          audioDeviceName: String(body.audioName ?? body.audioDeviceName ?? current.audioDeviceName ?? '').trim(),
          audioDeviceMatchName: String(body.audioDeviceMatchName ?? body.audioName ?? body.audioDeviceName ?? current.audioDeviceMatchName ?? current.audioDeviceName ?? '').trim(),
          enabled: body.enabled == null ? current.enabled !== false : body.enabled !== false && body.enabled !== 0,
        });
        if (options.onChannelsChanged) options.onChannelsChanged();
        webui.broadcast('channels', { updated: channel.id });
        return sendJson(res, 200, channel);
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (adminMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const id = decodeURIComponent(adminMatch[1]);
      const channels = db.setBroadcastChannels(db.listBroadcastChannels().filter((ch) => String(ch.id) !== String(id)));
      if (options.onChannelsChanged) options.onChannelsChanged();
      return sendJson(res, 200, { channels });
    }
    if (u.pathname === '/api/admin/blocklist' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        if (!body.identifier) return sendJson(res, 400, { error: 'identifier is required' });
        const block = db.addBlock(body);
        return sendJson(res, 200, { block });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    adminMatch = /^\/api\/admin\/blocklist\/([^/]+)$/.exec(u.pathname);
    if (adminMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      db.removeBlock(decodeURIComponent(adminMatch[1]));
      return sendJson(res, 200, { ok: true });
    }
    if (u.pathname === '/api/admin/block-message' && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        return sendJson(res, 200, { message: db.setBlockedMessage(body.message) });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    adminMatch = /^\/api\/admin\/viewer-messages\/([^/]+)\/status$/.exec(u.pathname);
    if (adminMatch && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const message = db.updateViewerMessageStatus(decodeURIComponent(adminMatch[1]), body.status);
        if (!message) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, { message });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    adminMatch = /^\/api\/admin\/media\/(\d+)$/.exec(u.pathname);
    if (adminMatch && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const media = db.updateMedia(parseInt(adminMatch[1], 10), body);
        if (!media) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, { media });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (adminMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        db.removeMedia(parseInt(adminMatch[1], 10), { deleteFile: u.query.deleteFile === '1' });
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (u.pathname === '/api/admin/media-stats') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, db.mediaStats());
    }
    if (u.pathname === '/api/admin/health') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, healthDiagnostics());
    }
    if (u.pathname === '/api/admin/iptv-analytics') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, { status: iptv.status() });
    }
    if (u.pathname === '/api/admin/reports/views.json') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, { stats: db.mediaStats(), logs: db.listAccessLogs(600) });
    }
    if (u.pathname === '/api/admin/reports/views.csv') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return send(res, 200, reportCsv(db.listAccessLogs(600)), {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="manara-media-report.csv"',
      });
    }
    if (u.pathname === '/api/admin/media-theme' && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        return sendJson(res, 200, { theme: db.setMediaTheme(body) });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (u.pathname === '/api/admin/library/policy' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      return sendJson(res, 200, { policy: db.libraryPolicy() });
    }
    if (u.pathname === '/api/admin/library/policy' && req.method === 'PUT') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (!sameOriginMutation(req)) return sendJson(res, 403, { ok: false, error: 'invalid_origin', message: 'تعذر التحقق من مصدر الطلب.' });
      try {
        const body = await parseJsonBody(req);
        return sendJson(res, 200, { ok: true, policy: db.setLibraryPolicy(body) });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    if (u.pathname === '/api/admin/library-paths' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        const validation = validateLibraryPath(body.path);
        if (!validation.ok) return sendJson(res, 400, { error: 'invalid_path', message: validation.message });
        db.addPath(body.path, body.kind || 'movies', 0);
        invalidateLibraryBrowseCache();
        webui.broadcast('library', { path: validation.path, added: true });
        return sendJson(res, 200, { paths: db.listPaths() });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    adminMatch = /^\/api\/admin\/library-paths\/(\d+)$/.exec(u.pathname);
    if (adminMatch && req.method === 'DELETE') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const id = parseInt(adminMatch[1], 10);
      const current = db.listPaths().find((row) => String(row.id) === String(id));
      if (current && Number(current.locked || 0)) return sendJson(res, 403, { error: 'locked_source', message: 'لا يمكن حذف هذا المصدر.' });
      db.deleteMissingForSource(id, []);
      db.removePath(id);
      invalidateLibraryBrowseCache();
      webui.broadcast('library', { sourceId: id, deleted: true });
      return sendJson(res, 200, { paths: db.listPaths() });
    }
    if (u.pathname === '/api/admin/scan' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const scan = await requestLibraryScan(options, { reason: 'admin-full-scan' });
        webui.broadcast('library', { scanStarted: true });
        return sendJson(res, 200, { ok: true, scan });
      } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }); }
    }
    if (u.pathname === '/api/admin/library/scan-status' && req.method === 'GET') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const status = typeof options.getLibraryScanStatus === 'function'
        ? options.getLibraryScanStatus()
        : { state: 'idle', active: false };
      return sendJson(res, 200, { status });
    }
    if (u.pathname === '/api/admin/library/scan-cancel' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      const result = typeof options.cancelLibraryScan === 'function'
        ? await options.cancelLibraryScan()
        : { ok: true, status: { state: 'idle', active: false } };
      return sendJson(res, 200, result);
    }
    if (u.pathname === '/api/admin/library/upload' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      if (!sameOriginMutation(req)) return sendJson(res, 403, { ok: false, error: 'invalid_origin', message: 'تعذر التحقق من مصدر الطلب.' });
      try {
        const sourceId = String(u.query.sourceId || '');
        const source = db.listPaths().find((row) => String(row.id) === sourceId);
        if (!source) return sendJson(res, 404, { ok: false, error: 'source_not_found', message: 'القسم المحدد غير متاح.' });
        const relativeFolder = normalizeRelativePath(u.query.path || '');
        const root = path.resolve(String(source.path || ''));
        const targetDir = path.resolve(root, relativeFolder);
        const excluded = sourceExcludeMatcher(source);
        if (!isWithinPath(root, targetDir) || excluded(targetDir)) {
          return sendJson(res, 403, { ok: false, error: 'folder_not_allowed', message: 'لا يمكن الرفع إلى هذا المجلد.' });
        }
        if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
          return sendJson(res, 404, { ok: false, error: 'folder_not_found', message: 'المجلد المحدد غير موجود.' });
        }
        const realRoot = await fs.promises.realpath(root);
        const realDir = await fs.promises.realpath(targetDir);
        if (!isWithinPath(realRoot, realDir) || excluded(path.resolve(root, path.relative(realRoot, realDir)))) {
          return sendJson(res, 403, { ok: false, error: 'folder_not_allowed', message: 'لا يمكن الرفع إلى هذا المجلد.' });
        }
        const fileName = safeUploadName(u.query.name || req.headers['x-wiva-file-name'] || '');
        if (!fileName) return sendJson(res, 400, { ok: false, error: 'invalid_name', message: 'اسم الملف غير صالح أو طويل جدًا.' });
        const ext = path.extname(fileName).toLowerCase();
        if (!UPLOAD_KIND_BY_EXT.has(ext) && !UPLOAD_COMPANION_EXT.has(ext)) {
          return sendJson(res, 400, { ok: false, error: 'unsupported_file', message: 'صيغة الملف غير مدعومة.' });
        }
        const target = path.join(targetDir, fileName);
        if (!isWithinPath(targetDir, target)) return sendJson(res, 400, { ok: false, error: 'invalid_name', message: 'اسم الملف غير صالح.' });
        if (fs.existsSync(target)) return sendJson(res, 409, { ok: false, error: 'file_exists', message: 'يوجد ملف بالاسم نفسه داخل هذا المجلد.' });
        const bytes = await receiveLibraryUpload(req, path.join(realDir, fileName));
        let media = null;
        const kind = UPLOAD_KIND_BY_EXT.get(ext);
        if (kind && !(kind === 'image' && isArtworkCompanionFile(fileName))) {
          const relativePath = normalizeRelativePath(path.relative(root, target));
          const mediaId = db.upsertMedia({
            path: target,
            kind,
            title: path.basename(fileName, ext).replace(/[._]+/g, ' ').trim(),
            size: bytes,
            section: source.label || path.basename(root),
            folder: relativeFolder,
            source_id: source.id,
            source_path: source.path,
            source_label: source.label || path.basename(root),
            relative_path: relativePath,
          });
          media = mediaPayload(db.getMedia(Number(mediaId)));
        }
        invalidateLibraryBrowseCache();
        db.addAccessLog({
          ip: clientIp(req),
          userAgent: req.headers['user-agent'] || '',
          action: 'library_upload',
          targetType: kind ? 'media' : 'library_file',
          targetId: media?.id || fileName,
          targetName: fileName,
          bytes,
          status: 200,
          message: normalizeRelativePath(path.relative(root, target)),
        });
        webui.broadcast('library', { sourceId: source.id, path: relativeFolder, uploaded: fileName });
        const scan = await requestLibraryScan(options, { reason: 'library-upload', sourceId: source.id }).catch(() => null);
        return sendJson(res, 200, { ok: true, name: fileName, bytes, media, scan });
      } catch (e) {
        if (res.destroyed || (!req.complete && req.destroyed)) return;
        if (!req.complete) res.setHeader('Connection', 'close');
        const [status, error, message] = ({
          file_exists: [409, 'file_exists', 'يوجد ملف بالاسم نفسه داخل هذا المجلد.'],
          upload_too_large: [413, 'upload_too_large', 'حجم الملف أكبر من الحد المسموح.'],
          empty_upload: [400, 'empty_upload', 'الملف فارغ.'],
          upload_interrupted: [400, 'upload_interrupted', 'انقطع نقل الملف. أعد المحاولة.'],
          ENOENT: [404, 'folder_not_found', 'المجلد المحدد غير موجود.'],
          ENAMETOOLONG: [400, 'invalid_name', 'اسم الملف أو مساره طويل جدًا.'],
          EACCES: [403, 'folder_not_writable', 'تعذر الكتابة في المجلد. تحقق من صلاحياته.'],
          EPERM: [403, 'folder_not_writable', 'تعذر الكتابة في المجلد. تحقق من صلاحياته.'],
          EROFS: [403, 'folder_not_writable', 'المجلد موجود على قرص للقراءة فقط.'],
          ENOSPC: [507, 'insufficient_space', 'المساحة على القرص غير كافية لرفع الملف.'],
        })[e.code || e.message] || [500, 'upload_failed', 'تعذر رفع الملف الآن.'];
        return sendJson(res, status, { ok: false, error, message });
      }
    }
    if (u.pathname === '/api/admin/upload' && req.method === 'POST') {
      if (!requireAdmin(req, res, options, adminBase)) return;
      try {
        const body = await parseJsonBody(req);
        if (!body.name || !body.base64) return sendJson(res, 400, { error: 'name and base64 are required' });
        const baseDir = path.dirname(db.diagnostics().mediaFallbackPath || db.diagnostics().channelsPath || process.cwd());
        const importDir = path.join(baseDir, 'uploads');
        fs.mkdirSync(importDir, { recursive: true });
        const safeName = path.basename(String(body.name)).replace(/[^\w.\- ()\u0600-\u06FF]/g, '_');
        const target = path.join(importDir, Date.now() + '-' + safeName);
        fs.writeFileSync(target, Buffer.from(body.base64, 'base64'));
        const id = db.upsertMedia({
          path: target,
          kind: ['movie', 'episode', 'audio'].includes(body.kind) ? body.kind : 'movie',
          title: path.basename(safeName).replace(/\.[^.]+$/, '').replace(/[._]+/g, ' '),
          size: fs.statSync(target).size,
          section: 'المرفوعات',
          folder: 'المرفوعات',
        });
        return sendJson(res, 200, { ok: true, media: db.getMedia(id) });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    if (u.pathname === '/api/viewer/state') {
      return sendJson(res, 200, viewerStatePayload(req, res, options));
    }
    if (u.pathname === '/api/viewer/signup' && req.method === 'POST') {
      try {
        const anonymousViewerId = getViewerId(req, res);
        const body = await parseJsonBody(req);
        const session = db.createViewerProfile({ ...body, fromViewerId: anonymousViewerId });
        setViewerAccountCookies(res, session.token, session.account.viewerId);
        return sendJson(res, 200, { ok: true, account: session.account, viewer: db.viewerState(session.account.viewerId) });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, message: viewerAuthErrorMessage(e.message) });
      }
    }
    if (u.pathname === '/api/viewer/signin' && req.method === 'POST') {
      try {
        const anonymousViewerId = getViewerId(req, res);
        const body = await parseJsonBody(req);
        const session = db.authenticateViewerProfile({ ...body, fromViewerId: anonymousViewerId });
        setViewerAccountCookies(res, session.token, session.account.viewerId);
        return sendJson(res, 200, { ok: true, account: session.account, viewer: db.viewerState(session.account.viewerId) });
      } catch (e) {
        return sendJson(res, 401, { ok: false, error: e.message, message: viewerAuthErrorMessage(e.message) });
      }
    }
    if (u.pathname === '/api/viewer/logout' && req.method === 'POST') {
      const cookies = parseCookies(req);
      db.clearViewerAccountSession(cookies.manara_user || '');
      appendCookie(res, 'manara_user=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
      appendCookie(res, `manara_viewer=${encodeURIComponent(randomId('viewer'))}; Path=/; SameSite=Lax; Max-Age=31536000`);
      return sendJson(res, 200, { ok: true });
    }
    if (u.pathname === '/api/viewer/message' && req.method === 'POST') {
      try {
        const ctx = getViewerContext(req, res);
        const body = await parseJsonBody(req);
        const msg = db.addViewerMessage(ctx.viewerId, {
          ...body,
          name: body.name || ctx.account?.name || '',
          phone: body.phone || ctx.account?.phone || '',
          email: body.email || ctx.account?.email || '',
        });
        return sendJson(res, 200, { ok: true, message: msg });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message, message: viewerAuthErrorMessage(e.message) });
      }
    }
    if (u.pathname === '/api/viewer/messages' && req.method === 'GET') {
      const ctx = getViewerContext(req, res);
      if (!ctx.signedIn) return sendJson(res, 401, { ok: false, error: 'signin_required', message: 'سجّل الدخول لعرض رسائلك.' });
      return sendJson(res, 200, { messages: db.listViewerMessagesForViewer(ctx.viewerId) });
    }
    if (u.pathname === '/api/viewer/list' && req.method === 'POST') {
      try {
        const viewerId = getViewerContext(req, res).viewerId;
        const body = await parseJsonBody(req);
        const list = body.list === 'watchLater' ? 'watchLater' : 'favorites';
        db.updateViewerList(viewerId, list, body.mediaId, !!body.active);
        return sendJson(res, 200, viewerStatePayload(req, res, options));
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    m = /^\/api\/media\/(\d+)\/progress$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      try {
        const item = db.getMedia(parseInt(m[1], 10));
        if (!item) return sendJson(res, 404, { error: 'not found' });
        if (denyIfBlocked(req, res, { targetType: 'media', targetId: item.id, targetName: item.title })) return;
        const body = await parseJsonBody(req);
        const ctx = getViewerContext(req, res);
        db.setProgress(item.id, body.position, body.duration);
        db.recordViewerHistory(ctx.viewerId, item.id, body);
        db.addAccessLog({
          ip: clientIp(req),
          userAgent: req.headers['user-agent'] || '',
          action: 'progress',
          targetType: 'media',
          targetId: item.id,
          targetName: item.title,
          status: 200,
          message: `${Math.round(Number(body.position) || 0)} / ${Math.round(Number(body.duration) || 0)}`,
        });
        return sendJson(res, 200, { ok: true });
      } catch (e) { return sendJson(res, 500, { error: e.message }); }
    }
    m = /^\/api\/media\/(\d+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      const item = mediaPayload(db.getMedia(parseInt(m[1], 10)));
      if (!item) return sendJson(res, 404, { error: 'not found' });
      return sendJson(res, 200, { ...item, subtitles: db.listSubtitles(item.id) });
    }
    m = /^\/media\/(\d+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      try {
        const item = db.getMedia(parseInt(m[1], 10));
        if (!item) { res.writeHead(404); res.end(); return; }
        if (denyIfBlocked(req, res, { targetType: 'media', targetId: item.id, targetName: item.title })) return;
        const wantsDownload = u.query.download === '1';
        const policy = db.libraryPolicy();
        if (wantsDownload && policy.downloadsEnabled === false) {
          return sendJson(res, 403, { error: 'downloads_disabled', message: 'التنزيل غير متاح حاليًا.' });
        }
        attachRequestAccounting(req, res, { action: 'media', targetType: 'media', targetId: item.id, targetName: item.title });
        if (/^https?:\/\//i.test(item.remote_url || item.path || '')) {
          if (wantsDownload) return sendJson(res, 400, { error: 'remote_download_unavailable', message: 'تنزيل هذا المحتوى غير متاح حاليًا.' });
          return streamRemote(req, res, item.remote_url || item.path);
        }
        return streamFile(req, res, item.path, {
          download: wantsDownload,
          downloadRateBytesPerSecond: wantsDownload ? policy.downloadRateBytesPerSecond : 0,
        });
      } catch (e) { res.writeHead(500); res.end(String(e.message)); return; }
    }
    m = /^\/sub\/(\d+)$/.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'media')) return denyFeature(req, res, options, 'media');
      try {
        const sub = db.getSubtitle(parseInt(m[1], 10));
        if (!sub) { res.writeHead(404); res.end(); return; }
        if (denyIfBlocked(req, res, { targetType: 'subtitle', targetId: sub.id, targetName: sub.label || sub.path })) return;
        attachRequestAccounting(req, res, { action: 'subtitle', targetType: 'subtitle', targetId: sub.id, targetName: sub.label || sub.path });
        const subtitleExt = path.extname(sub.path || '').toLowerCase();
        if (subtitleExt === '.srt' || subtitleExt === '.ass') {
          return send(res, 200, subtitleExt === '.srt' ? srtToVtt(fs.readFileSync(sub.path, 'utf8')) : assToVtt(fs.readFileSync(sub.path, 'utf8')), {
            'Content-Type': 'text/vtt; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
          });
        }
        return streamFile(req, res, sub.path);
      } catch (e) { res.writeHead(500); res.end(String(e.message)); return; }
    }
    // IPTV proxy: /iptv/:id  (local numeric or cloud-safe id)
    m = /^\/iptv\/([A-Za-z0-9._~-]+)(?:\/([^?]+))?$/i.exec(u.pathname);
    if (m) {
      if (!featureAllowed(options, 'iptv')) return denyFeature(req, res, options, 'iptv');
      try {
        const rawId = decodeURIComponent(m[1]);
        const sub = (m[2] || '').replace(/^\/+|\/+$/g, '');
        let ch = null;
        if (rawId.startsWith('cloud-')) {
          const cc = findCloudIptvChannel(rawId, options);
          if (cc) ch = { id: rawId, url: cc.url, name: cc.name, enabled: cc.enabled !== false && cc.enabled !== 0, headers: cc.headers || {}, transferLimitBytes: cc.transferLimitBytes || 0 };
        } else {
          ch = db.getIptv(parseInt(rawId, 10));
        }
        if (!ch) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Manara-Error': encodeURIComponent(`IPTV channel was not found: ${rawId}`) });
          res.end(`IPTV channel was not found: ${rawId}`);
          return;
        }
        if (!ch.enabled) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Manara-Error': encodeURIComponent(`IPTV channel is disabled: ${ch.name || rawId}`) });
          res.end(`IPTV channel is disabled: ${ch.name || rawId}`);
          return;
        }
        if (denyIfBlocked(req, res, { targetType: 'iptv', targetId: rawId, targetName: ch.name || rawId })) return;
        if (!iptv.isInternalRequest(req, u.query)) attachRequestAccounting(req, res, { action: 'iptv', targetType: 'iptv', targetId: rawId, targetName: ch.name || rawId });
        const baseProxyUrl = `http://${req.headers.host}/iptv/${rawId}`;
        const policy = typeof options.getIptvPolicy === 'function' ? options.getIptvPolicy() : {};
        return iptv.handleRequest(ch, sub === 'index.m3u8' || sub === 'index' ? '' : sub, u.query, req, res, baseProxyUrl, policy);
      } catch (e) {
        const message = `Local IPTV proxy failed: ${e.message}`;
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Manara-Error': encodeURIComponent(message) });
        res.end(message);
        return;
      }
    }
    // Single-page-app fallback: any unmatched navigational GET returns the web
    // UI shell so client-side routing (deep links, refresh) works. API, media
    // and stream paths are excluded above and must never reach here as HTML.
    if ((req.method === 'GET' || req.method === 'HEAD')
        && !u.pathname.startsWith('/api/')
        && !u.pathname.startsWith('/media/')
        && !u.pathname.startsWith('/stream/')
        && !u.pathname.startsWith('/iptv/')
        && !u.pathname.startsWith('/sub/')
        && webui.isAvailable() && webui.serveApp(req, res)) {
      return;
    }
    res.writeHead(404); res.end('WIVA media');
  };
}

function start(port = 8788, options = {}) {
  const server = http.createServer(createHandler(options));
  server.on('error', (e) => console.error('[media-server]', e.message));
  if (process.env.WIVA_INSIGHTS_ENABLED === '1') server.once('listening', () => {
    try { require('./insights.cjs').monitor(db.diagnostics(), () => iptv.status(), server); }
    catch { console.warn('[insights] Local metrics unavailable'); }
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 0;
  // Bind to 0.0.0.0 so LAN viewers can pull IPTV through this PC
  server.listen({ port, host: '0.0.0.0', backlog: 2048 });
  return { server, port, close: () => new Promise(r => server.close(r)) };
}

module.exports = { start, createHandler, notifyLibraryChanged };

