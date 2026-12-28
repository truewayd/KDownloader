// background/util.js - utility functions
import { CONFIG } from './constants.js';

const MAX_EXTERNAL_LINKS = 5000;
const MAX_URL_LENGTH = 8192;
const MAX_TEXT_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_POST_DOWNLOAD_TASKS = 5000;
const MAX_LINK_CANDIDATES = 20000;
const MAX_POST_FILE_CANDIDATES = 10000;

// Only these host and path pairs can turn schemeless text into HTTPS links.
const PROTON_HOST = /^(?:drive\.protonmail\.com|(?:drive\.)?proton\.me)$/;
const MEGA_HOST = /^(?:www\.)?mega\.(?:nz|co\.nz)$/;
const SHARE_ROUTES = [
  [PROTON_HOST, /^\/urls\/[\w-]/i],
  [MEGA_HOST, /^\/(?:(?:file|folder)\/[\w-]|#F?![\w-])/i],
  [/^(?:drive|docs)\.google\.com$/, /^\/(?:(?:file|document|spreadsheets|presentation|forms|drawings)\/(?:u\/\d+\/)?d\/[\w-]|drive\/(?:u\/\d+\/)?folders\/[\w-]|(?:open|uc|folderview|embeddedfolderview)\?(?:[^#]*&)?id=[\w-])/i],
  [/^drive\.usercontent\.google\.com$/, /^\/download\?(?:[^#]*&)?id=[\w-]/i],
  [/^photos\.google\.com$/, /^\/share\/[\w-]/i],
  [/^photos\.app\.goo\.gl$/, /^\/[\w-]{5,}/],
  [/^(?:www\.)?dropbox\.com$/, /^\/(?:s|sh|scl\/(?:fi|fo))\/[\w-]/i],
  [/^(?:www\.)?mediafire\.com$/, /^\/(?:(?:file|folder|download|view|file_premium)\/[\w-]|\?[a-z0-9]{10,20}$)/i],
  [/^1drv\.ms$/, /^\/(?::[a-z]:|[a-z])\/[\w-]/i],
  [/^onedrive\.live\.com$/, /^\/(?:redir|view\.aspx|download|embed)?\?(?:[^#]*&)?(?:id|cid|resid|authkey)=[^&#]/i],
  [/^[\w-]+\.sharepoint\.com$/, /^\/:[a-z]:\/[a-z]\/[\w-]/i],
  [/^(?:[\w-]+\.)?(?:app\.)?box\.com$/, /^\/s\/[\w-]/i],
  [/^(?:www\.|share\.)?icloud\.com$/, /^\/(?:iclouddrive|photos|sharedalbum|numbers|pages|keynote)\/#?[\w-]/i],
  [/^gofile\.io$/, /^\/(?:d\/[\w-]|\?c=[\w-])/i],
  [/^pixeldrain\.(?:com|net)$/, /^\/(?:[uld]|api\/file)\/[\w-]/i],
  [/^we\.tl$/, /^\/t-[\w-]/i],
  [/^(?:www\.)?wetransfer\.com$/, /^\/downloads\/[\w-]/i],
  [/^(?:(?:u|e)\.pcloud\.link|my\.pcloud\.com)$/, /^\/publink\/show\?code=[\w-]/i],
  [/^(?:disk\.yandex\.(?:ru|com|com\.tr)|yadi\.sk)$/, /^\/[di]\/[\w-]/i],
  [/^cloud\.mail\.ru$/, /^\/public\/[\w-]/i],
  [/^(?:www\.)?sendspace\.com$/, /^\/file\/[\w-]/i],
  [/^(?:files|litter)\.catbox\.moe$/, /^\/[\w-]+\.\w/],
  [/^catbox\.moe$/, /^\/c\/[\w-]/i],
  [/^krakenfiles\.com$/, /^\/view\/[\w-]/i],
  [/^buzzheavier\.com$/, /^\/[a-z0-9]{12}(?:[/?#]|$)/i],
  [/^(?:cdn\.discordapp\.com|media\.discordapp\.net)$/, /^\/attachments\/\d+\/\d+\/[^/?#]/i],
  [/^(?:bit\.ly|tinyurl\.com|t\.co)$/, /^\/[\w-]{4,}(?:[?#]|\/?$)/],
  [/^(?:pan|yun)\.baidu\.com$/, /^\/(?:s\/[\w-]|share\/(?:init|link)\?(?:[^#]*&)?(?:surl|shareid)=[\w-])/i],
  [/^(?:pan\.quark\.cn|drive\.uc\.cn|pan\.xunlei\.com)$/, /^\/s\/[\w-]/i],
  [/^(?:www\.)?(?:alipan|aliyundrive|123pan|123684|123865|123912|115|115cdn|terabox|teraboxapp|1024terabox|dubox|mypikpak)\.com$/, /^\/s\/[\w-]/i],
  [/^cloud\.189\.cn$/, /^\/(?:t\/[\w-]|web\/share\?code=[\w-])/i],
  [/^share\.weiyun\.com$/, /^\/[\w-]{5,}/],
  [/^(?:[\w-]+\.)?lanzou(?:x|i|s|u|w|y|b|j|m|p|t)?\.com$/, /^\/(?:[ib][\w-]{5,}|s\/[\w-])/i],
  [/^(?:caiyun|yun)\.139\.com$/, /^\/(?:m\/i\?[\w-]|shareweb\/#\/w\/i\/[\w-])/i],
];

function shareRoute(host) {
  const domain = host?.toLowerCase();
  return domain && SHARE_ROUTES.find(([pattern]) => pattern.test(domain))?.[1];
}

function utf8ByteLength(value) {
  const text = String(value);
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const codeUnit = text.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      bytes += 1;
    } else if (codeUnit <= 0x7ff) {
      bytes += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff
        && index + 1 < text.length
        && text.charCodeAt(index + 1) >= 0xdc00
        && text.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index++;
    } else {
      // TextEncoder replaces every unpaired surrogate with U+FFFD (three bytes).
      bytes += 3;
    }
  }
  return bytes;
}

export function hasUnpairedSurrogate(value, maxCodeUnits = 8192) {
  if (typeof value !== 'string') return false;
  const boundedLength = Number.isSafeInteger(maxCodeUnits) && maxCodeUnits >= 0
    ? maxCodeUnits
    : 8192;
  if (value.length > boundedLength) return true;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const low = value.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function matchesAsciiIgnoreCase(source, start, expected) {
  if (start + expected.length > source.length) return false;
  for (let index = 0; index < expected.length; index++) {
    let actual = source.charCodeAt(start + index);
    let wanted = expected.charCodeAt(index);
    if (actual >= 65 && actual <= 90) actual += 32;
    if (wanted >= 65 && wanted <= 90) wanted += 32;
    if (actual !== wanted) return false;
  }
  return true;
}

function encodedExternalLinkEntityAt(source, start) {
  if (source[start] !== '&') return 0;
  // Match the legacy replacement order: &amp; was decoded before the quote,
  // apostrophe, and hash entities, so these double-encoded forms decoded too.
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;quot;')) return (10 << 3) | 2;
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;#39;')) return (9 << 3) | 3;
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;#x27;')) return (10 << 3) | 3;
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;#35;')) return (9 << 3) | 4;
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;#x23;')) return (10 << 3) | 4;
  if (matchesAsciiIgnoreCase(source, start + 1, 'amp;')) return (5 << 3) | 1;
  if (matchesAsciiIgnoreCase(source, start + 1, 'quot;')) return (6 << 3) | 2;
  if (matchesAsciiIgnoreCase(source, start + 1, '#39;')) return (5 << 3) | 3;
  if (matchesAsciiIgnoreCase(source, start + 1, '#x27;')) return (6 << 3) | 3;
  if (matchesAsciiIgnoreCase(source, start + 1, '#35;')) return (5 << 3) | 4;
  if (matchesAsciiIgnoreCase(source, start + 1, '#x23;')) return (6 << 3) | 4;
  if (matchesAsciiIgnoreCase(source, start + 1, 'num;')) return (5 << 3) | 4;
  return 0;
}

function decodedExternalLinkEntity(type) {
  if (type === 1) return '&';
  if (type === 3) return "'";
  if (type === 4) return '#';
  return '"';
}

function isExternalLinkDelimiter(char) {
  const code = char.charCodeAt(0);
  const whitespace = (code >= 9 && code <= 13)
    || code === 32
    || code === 160
    || code === 5760
    || (code >= 8192 && code <= 8202)
    || code === 8232
    || code === 8233
    || code === 8239
    || code === 8287
    || code === 12288
    || code === 65279;
  return whitespace || char === '<' || char === '>' || char === '"' || char === '`';
}

function isTrailingUrlPunctuation(char) {
  return char === ')' || char === ']' || char === '}' || char === "'" || char === '"'
    || char === '.' || char === ',' || char === ';' || char === '!' || char === '?';
}

function decodeExternalLinkCandidate(source, start, end) {
  const parts = [];
  let segmentStart = start;
  let cursor = start;
  while (cursor < end) {
    const encoded = encodedExternalLinkEntityAt(source, cursor);
    if (!encoded) {
      cursor++;
      continue;
    }
    parts.push(source.slice(segmentStart, cursor), decodedExternalLinkEntity(encoded & 7));
    cursor += encoded >> 3;
    segmentStart = cursor;
  }
  parts.push(source.slice(segmentStart, end));
  return parts.join('');
}

export const UTIL = {
  hasUnpairedSurrogate,

  sanitizeFileName: (name) => {
    if (!name || typeof name !== 'string') return 'Untitled';
    const v = name
      .replace(/[\/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/_{2,}/g, '_')
      .trim();
    return v.substring(0, CONFIG.MAX_FILENAME_LENGTH) || 'Untitled';
  },

  getFileExtension: (path) => {
    if (!path || typeof path !== 'string') return '';
    try {
      const qIdx = path.indexOf('?');
      const hashIdx = path.indexOf('#');
      const end = qIdx === -1 ? (hashIdx === -1 ? path.length : hashIdx) : (hashIdx === -1 ? qIdx : Math.min(qIdx, hashIdx));
      const base = path.substring(0, end);
      const dot = base.lastIndexOf('.');
      if (dot === -1 || dot === base.length - 1) return '';
      const ext = base.substring(dot).toLowerCase();
      if (/^\.[a-z0-9]{1,16}$/.test(ext)) return ext;
    } catch (e) { }
    return '';
  },

  filterDownloadTasks: (tasks, config) => {
    if (!Array.isArray(tasks)) return [];
    if (!config || config.enabled !== true || config.filterMode === 'off') return [...tasks];
    const extensions = config.filterMode === 'project' ? config.projectExtensions : config.excludedExtensions;
    const excluded = new Set(
      (Array.isArray(extensions) ? extensions : [])
        .map((value) => String(value || '').trim().toLowerCase())
        .map((value) => value && (value.startsWith('.') ? value : `.${value}`))
        .filter((value) => /^\.[a-z0-9]{1,16}(\.[a-z0-9]{1,16}){0,3}$/.test(value))
    );
    if (excluded.size === 0) return [...tasks];
    const suffixes = [...excluded];
    return tasks.filter((task) => {
      const fileName = String(task?.fileName || '').toLowerCase();
      if (suffixes.some(extension => fileName.endsWith(extension))) return false;
      if (UTIL.getFileExtension(fileName)) return true;
      try {
        const path = decodeURIComponent(new URL(task?.url).pathname).toLowerCase();
        return !suffixes.some(extension => path.endsWith(extension));
      } catch { return true; }
    });
  },

  normalizeCreatorFetchMode: (mode, legacyFullMode = false) => {
    const normalized = String(mode || '').trim().toLowerCase();
    if (normalized === 'full' || normalized === 'links' || normalized === 'dms') return normalized;
    return legacyFullMode === true ? 'full' : 'default';
  },

  extractExternalLinks: (content) => {
    if (!content || typeof content !== 'string') return [];
    const seen = new Set();
    const result = [];
    // The last alternative retains arbitrary explicit HTTP(S) URLs, including IPv6.
    const linkStart = /(?:(https?:\/\/)|(?<=^|[\s<>"'`(\[{;,，。；：！？、（）【】《》「」“”‘’\u200b])(\/\/)?)([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,4})\/|https?:\/\//gi;
    const adjacentStart = new RegExp(linkStart.source, 'iy');
    const shareDelimiter = /[，。；：！？、（）【】《》「」“”‘’\u200b]/;
    let examined = 0;
    while (result.length < MAX_EXTERNAL_LINKS && examined < MAX_LINK_CANDIDATES) {
      const match = linkStart.exec(content);
      if (!match) break;
      const [matched, scheme, slashes, host] = match;
      const start = match.index;
      const implicit = host && !scheme;
      const route = shareRoute(host);
      if (implicit && !route) continue;
      examined++;
      const prefix = implicit ? (slashes ? 'https:' : 'https://') : '';
      const inHref = route && /\bhref\s*=\s*["']$/i.test(content.slice(Math.max(0, start - 32), start));

      let scan = linkStart.lastIndex;
      let decodedLength = prefix.length + matched.length;
      let significantLength = decodedLength;
      let significantRawEnd = scan;
      while (scan < content.length) {
        const char = content[scan];
        if (isExternalLinkDelimiter(char)) break;
        if (route && !inHref) {
          if (shareDelimiter.test(char)) break;
          if (char === ',' || char === ';') {
            adjacentStart.lastIndex = scan + 1;
            const next = adjacentStart.exec(content);
            if (next && (next[1] || !next[3] || shareRoute(next[3]))) break;
          }
        }
        if (route && char === '&' && matchesAsciiIgnoreCase(content, scan, '&nbsp;')) {
          scan += '&nbsp;'.length - 1;
          break;
        }
        const encoded = encodedExternalLinkEntityAt(content, scan);
        if (encoded) {
          const type = encoded & 7;
          const length = encoded >> 3;
          if (type === 2) {
            scan += length - 1;
            break;
          }
          decodedLength++;
          scan += length;
          if (!isTrailingUrlPunctuation(decodedExternalLinkEntity(type))) {
            significantLength = decodedLength;
            significantRawEnd = scan;
          }
          continue;
        }
        decodedLength++;
        scan++;
        if (!isTrailingUrlPunctuation(char)) {
          significantLength = decodedLength;
          significantRawEnd = scan;
        }
      }

      linkStart.lastIndex = scan < content.length ? scan + 1 : scan;
      if (significantLength > MAX_URL_LENGTH) continue;
      const urlStr = prefix + decodeExternalLinkCandidate(content, start, significantRawEnd);
      try {
        const u = new URL(urlStr);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
        const megaShare = MEGA_HOST.test(u.hostname)
          && /^\/(?:(?:file|folder)\/[^/]+%23|%23F?![\w-])/i.test(u.pathname);
        const encodedProtonShare = PROTON_HOST.test(u.hostname) && /^\/urls\/[\w-]+%23.+/i.test(u.pathname);
        if (!u.hash && (megaShare || encodedProtonShare)) {
          const separator = u.pathname.toLowerCase().indexOf('%23');
          u.hash = u.pathname.slice(separator + 3);
          u.pathname = u.pathname.slice(0, separator);
        }
        if (implicit && !route.test(u.pathname + u.search + u.hash)) continue;
        const normalizedUrl = u.toString();
        if (seen.has(normalizedUrl)) continue;
        seen.add(normalizedUrl);
        result.push(normalizedUrl);
      } catch (e) { }
    }

    return result;
  },

  extractPostExternalLinks: (postData) => {
    const post = postData?.post || postData;
    if (!post || typeof post !== 'object') return [];

    const candidates = [];
    if (typeof post.content === 'string') candidates.push(post.content);
    if (typeof post.embed?.url === 'string') candidates.push(post.embed.url);

    const seen = new Set();
    const result = [];
    for (const candidate of candidates) {
      for (const url of UTIL.extractExternalLinks(candidate)) {
        if (seen.has(url)) continue;
        seen.add(url);
        result.push(url);
      }
    }
    return result;
  },

  filterExternalLinks: (links, config) => {
    const blacklist = config?.mode === 'blacklist' && Array.isArray(config.blacklist)
      ? config.blacklist.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const seen = new Set();
    const result = [];
    const candidates = Array.isArray(links) ? links : [];
    for (let index = 0; index < candidates.length && index < MAX_LINK_CANDIDATES; index++) {
      if (result.length >= MAX_EXTERNAL_LINKS) break;
      const value = candidates[index];
      try {
        const raw = String(value || '');
        if (raw.length > MAX_URL_LENGTH) continue;
        const parsed = new URL(raw);
        const url = parsed.toString();
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        const host = parsed.hostname.toLowerCase();
        if (blacklist.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) continue;
        if (seen.has(url)) continue;
        seen.add(url);
        result.push(url);
      } catch (e) { }
    }
    return result;
  },

  buildExternalLinksText: (entries) => {
    const links = new Set();
    const dispatched = new Set();
    // Reserve the final newline that is appended to every non-empty file.
    let bytes = 1;
    const addLink = (value) => {
      if (links.has(value)) return;
      const addedBytes = utf8ByteLength(value) + (links.size > 0 ? 1 : 0);
      if (bytes + addedBytes > MAX_TEXT_DOWNLOAD_BYTES) {
        throw new Error('External links TXT exceeds the 8 MiB safety limit');
      }
      links.add(value);
      bytes += addedBytes;
    };
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (links.size >= MAX_EXTERNAL_LINKS) break;
      const rawUrl = typeof entry === 'string' ? entry : entry && (entry.url || entry.link);
      const rawSourceUrl = typeof entry === 'object' && entry ? entry.sourceUrl : '';
      let parsed;
      try {
        const value = String(rawUrl || '');
        if (value.length > MAX_URL_LENGTH) continue;
        parsed = new URL(value);
      } catch (e) {
        continue;
      }
      if (!/^https?:$/i.test(parsed.protocol)) continue;
      const url = parsed.toString();
      addLink(url);
      if (entry && typeof entry === 'object' && entry.dispatched === true) dispatched.add(url);

      try {
        const host = parsed.hostname.toLowerCase();
        const isMega = host === 'mega.nz' || host === 'www.mega.nz' || host === 'mega.co.nz' || host === 'www.mega.co.nz';
        if (isMega && !parsed.hash.slice(1).trim() && rawSourceUrl) {
          const sourceValue = String(rawSourceUrl);
          if (sourceValue.length > MAX_URL_LENGTH) continue;
          const sourceUrl = new URL(sourceValue);
          if (links.size < MAX_EXTERNAL_LINKS && /^https?:$/i.test(sourceUrl.protocol)) {
            addLink(sourceUrl.toString());
          }
        }
      } catch (e) { }
    }

    const sorted = Array.from(links).sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    const manual = sorted.filter(url => !dispatched.has(url));
    const sent = sorted.filter(url => dispatched.has(url));
    const heading = globalThis.chrome?.i18n?.getMessage('autoResolveTextSection')
      || 'Sent to backend for automatic resolution (not a download completion guarantee)';
    const text = (manual.length ? `${manual.join('\n')}\n` : '')
      + (sent.length ? `\n--------------------\n${heading}\n${sent.join('\n')}\n` : '');
    if (utf8ByteLength(text) > MAX_TEXT_DOWNLOAD_BYTES) throw new Error('External links TXT exceeds the 8 MiB safety limit');
    return text;
  },

  buildExternalLinksTextTask: (entries, fileName = 'external-links.txt') => {
    const text = UTIL.buildExternalLinksText(entries);
    if (!text) return null;
    return UTIL.buildTextDownloadTask(text, fileName, 'external_links_txt');
  },

  buildTextDownloadTask: (text, fileName = 'export.txt', type = 'text') => {
    if (typeof text !== 'string' || !text) return null;
    if (text.length > MAX_TEXT_DOWNLOAD_BYTES
        || utf8ByteLength(text) > MAX_TEXT_DOWNLOAD_BYTES) {
      throw new Error('Text download exceeds the 8 MiB safety limit');
    }
    const safeName = UTIL.sanitizeFileName(fileName || 'external-links.txt');
    const normalizedName = safeName.toLowerCase().endsWith('.txt') ? safeName : `${safeName}.txt`;
    return {
      url: `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`,
      fileName: normalizedName,
      type,
    };
  },

  buildDownloadTasks: (postData, title, baseUrl) => {
    const tasks = [];
    const seen = new Set();
    const pushIfNew = (url, fileName, type) => {
      if (!url || String(url).length > MAX_URL_LENGTH || seen.has(url)
          || tasks.length >= MAX_POST_DOWNLOAD_TASKS) return;
      seen.add(url);
      tasks.push({ url, fileName, type });
    };

    const p = postData?.post || {};

    if (p.file?.path) {
      const file = p.file;
      const url = `${baseUrl}${file.path}`;
      const ext = UTIL.getFileExtension(file.path) || '';
      const fileName = UTIL.sanitizeFileName(file.name || `${title}${ext}`);
      pushIfNew(url, fileName, 'main_file');
    }

    if (Array.isArray(p.attachments)) {
      for (let i = 0; i < p.attachments.length && i < MAX_POST_FILE_CANDIDATES
          && tasks.length < MAX_POST_DOWNLOAD_TASKS; i++) {
        const att = p.attachments[i];
        if (!att?.path) continue;
        const url = `${baseUrl}${att.path}`;
        const ext = UTIL.getFileExtension(att.path) || '';
        const fileName = UTIL.sanitizeFileName(att.name || `${title}_att${i + 1}${ext}`);
        pushIfNew(url, fileName, 'attachment');
      }
    }

    if (tasks.length === 0 && Array.isArray(postData.previews)) {
      for (let i = 0; i < postData.previews.length && i < MAX_POST_FILE_CANDIDATES
          && tasks.length < MAX_POST_DOWNLOAD_TASKS; i++) {
        const preview = postData.previews[i];
        if (!preview?.path) continue;
        const server = preview.server || baseUrl;
        const url = `${server}${preview.path}`;
        const ext = UTIL.getFileExtension(preview.path) || '';
        const fileName = UTIL.sanitizeFileName(preview.name || `${title}_preview${i + 1}${ext}`);
        pushIfNew(url, fileName, 'preview');
      }
    }

    if (Array.isArray(postData.videos)) {
      for (let i = 0; i < postData.videos.length && i < MAX_POST_FILE_CANDIDATES
          && tasks.length < MAX_POST_DOWNLOAD_TASKS; i++) {
        const video = postData.videos[i];
        if (!video || typeof video !== 'object') continue;
        const url = video.url || (video.path ? `${baseUrl}${video.path}` : null);
        if (!url) continue;
        const ext = UTIL.getFileExtension(url) || '.mp4';
        const fileName = UTIL.sanitizeFileName(video.name || `${title}_video${i + 1}${ext}`);
        pushIfNew(url, fileName, 'video');
      }
    }

    return tasks;
  }
};

export default UTIL;
