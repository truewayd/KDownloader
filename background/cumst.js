// Cum.st uses creator routes on the site and user routes in the JSON API.
import { API } from './constants.js';
import { handleAPIRequest } from './network.js';
import UTIL from './util.js';

const PAGE_SIZE = 50;
const mimeExtensions = new Map([
  ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'],
  ['image/gif', '.gif'], ['video/mp4', '.mp4'], ['video/webm', '.webm'],
  ['video/quicktime', '.mov'], ['audio/mpeg', '.mp3'],
]);

function segment(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[\w.@-]{1,512}$/.test(value)
      || value === '.' || value === '..' || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw new Error('Invalid Cum.st identity');
  }
  return encodeURIComponent(value);
}

export function cumstPostUrl(service, userId, postId) {
  return API.CUMST_ORIGIN + '/creators/' + segment(service) + '/' + segment(userId)
    + (postId == null ? '' : '/post/' + segment(postId));
}

function apiBase(service, userId) {
  if (!/^[\w-]{1,64}$/.test(service)) throw new Error('Invalid Cum.st service');
  return API.CUMST_ORIGIN + API.API_PREFIX + '/' + segment(service) + '/user/' + segment(userId);
}

function identify(post, service, userId) {
  const owner = post?.creatorId ?? post?.creator_id ?? post?.user;
  if (!post || (post.service != null && post.service !== service)
      || (owner != null && String(owner) !== userId)) throw new Error('Mismatched Cum.st creator');
  const id = post.id ?? post.postId;
  segment(id);
  return String(id);
}

export async function fetchCumstPage(service, userId, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid Cum.st page offset');
  const data = await handleAPIRequest(apiBase(service, userId) + '/posts?o=' + offset + '&n=' + PAGE_SIZE);
  const posts = Array.isArray(data) ? data : data?.posts;
  const total = data?.total ?? data?.count;
  if (!Array.isArray(posts) || posts.length > PAGE_SIZE
      || (total != null && (!Number.isSafeInteger(total) || total < 0))
      || (!posts.length && offset < total)) throw new Error('Invalid Cum.st posts page');
  return {
    posts: posts.map(post => ({ id: identify(post, service, userId) })),
    more: total == null ? posts.length === PAGE_SIZE : offset + posts.length < total,
  };
}

function attachment(file, index, postId) {
  const original = file?.originalFilename || file?.name || file?.filename;
  let path = file?.path || file?.url;
  if (!path) {
    const key = segment(file?.storageKey);
    const variants = file.variants ?? [];
    if (!Array.isArray(variants)) throw new Error('Invalid Cum.st variants');
    const variant = variants.find(v => /^original(?:\.|$)/i.test(v?.name))
      ?? variants.find(v => v?.name && !/thumb|preview|poster|small/i.test(v.name));
    const ext = mimeExtensions.get(file.mimeType || file.mime) || UTIL.getFileExtension(original);
    if (!variant && (variants.length || !ext)) throw new Error('Missing Cum.st original');
    path = '/media/' + key + '/' + segment(variant?.name ?? 'original' + ext);
  }
  if (typeof path !== 'string' || !path.trim() || path.length > 8192) throw new Error('Invalid Cum.st media URL');
  const url = new URL(path, API.CUMST_CDN);
  if (url.origin === API.CUMST_LEGACY_CDN) url.hostname = new URL(API.CUMST_CDN).hostname;
  if (url.origin !== API.CUMST_CDN || url.username || url.password || url.href.length > 8192
      || url.pathname === '/' || url.pathname.startsWith('//')) throw new Error('Invalid Cum.st media URL');
  const ext = UTIL.getFileExtension(url.pathname);
  const name = typeof original === 'string' && original.trim()
    ? original.trim() + (UTIL.getFileExtension(original) ? '' : ext)
    : postId + '_' + (index + 1) + ext;
  return { path: url.pathname + url.search, name };
}

export async function fetchCumstPost(service, userId, postId, linksOnly = false) {
  const data = await handleAPIRequest(apiBase(service, userId) + '/post/' + segment(postId));
  const post = data?.post ?? data;
  if (identify(post, service, userId) !== String(postId)) throw new Error('Mismatched Cum.st post');
  const links = Array.isArray(post.links) ? post.links.slice(0, 5000).map(link =>
    typeof link === 'string' ? link : link?.url || link?.href) : [];
  const content = [post.captionHtml, post.caption, post.content, post.contentText, post.captionText, ...links]
    .filter(value => typeof value === 'string').join('\n');
  const result = { title: post.title || postId, content };
  if (linksOnly) return { post: result };
  const files = Array.isArray(post.attachments) && !post.attachments.length && Array.isArray(post.media)
    ? post.media : post.attachments ?? post.media;
  if ((files != null && !Array.isArray(files)) || (!files && !post.file && !content)) {
    throw new Error('Invalid Cum.st attachments');
  }
  if ((files?.length ?? 0) + (post.file ? 1 : 0) > 5000) throw new Error('Too many Cum.st attachments');
  const media = post.file ? [post.file, ...(files ?? [])] : files;
  result.attachments = (media ?? []).map((file, index) => attachment(file, index, postId));
  return { post: result };
}
