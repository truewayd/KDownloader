import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { API } from '../background/constants.js';
import { fetchCumstPost } from '../background/cumst.js';
import { getCookies, getDownloadCookieContext, handleAPIRequest } from '../background/network.js';

test('Cum.st uses exact API and cookie origins without enabling creator overrides', async t => {
  assert.ok(!API.HOSTS.includes('cum.st'));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options]);
    return Response.json({ post: { id: '9', service: 'fansly', user: 'alice',
      media: [{ storageKey: 'one', mimeType: 'image/jpeg' }, { path: '/media/two/original.mp4' }] } });
  });
  const { post } = await fetchCumstPost('fansly', 'alice', '9');
  assert.deepEqual(post.attachments.map(a => a.path), ['/media/one/original.jpg', '/media/two/original.mp4']);
  assert.equal(calls[0][0], 'https://cum.st/api/v1/fansly/user/alice/post/9');
  assert.equal(calls[0][1].redirect, 'error');
  for (const url of ['https://cdn.cum.st/api/v1/posts', 'https://cum.st:9443/api/v1/posts',
    'https://cum.st/account', 'https://cum.st.example/api/v1/posts']) {
    await assert.rejects(handleAPIRequest(url), /unexpected/);
  }
  assert.equal(calls.length, 1);
  const context = await getDownloadCookieContext('https://cum.st');
  assert.deepEqual(context.partitionKey, { topLevelSite: 'https://cum.st' });
  await assert.rejects(getCookies('https://coomer.st/data/a', context), /across site families/);
  await assert.rejects(getCookies('https://other.cum.st/data/a', context), /unexpected/);
});

test('Cum.st renders only the current creator and ignores DM tabs and invalid paths', async () => {
  const location = new URL('https://cum.st/creators/fansly/alice');
  const paths = ['/creators/fansly/alice/post/1', '/creators/fansly/alice/post/1',
    '/creators/fansly/bob/post/2', '/creators/fansly/alice/post/a%2Fb', '/creators/fansly/alice/dm/3'];
  let handler, pageEntries, rendered, detail;
  const scope = {
    location, URL, KD_CREATOR_BUTTON_SELECTOR: 'creator', KD_PAGE_FETCH_BUTTON_SELECTOR: 'page',
    KD_POST_BUTTON_SELECTOR: 'post', KDRouteWatcher: { register(value) { handler = value; } },
    document: { querySelector: () => ({}), querySelectorAll: () => paths.map(href => ({ href })) },
    getSameOriginPath: href => href, removeKdElements() {}, removeStaleDownloadButtons() {},
    renderCreatorDownloadButtons(items) { rendered = items; }, isRenderCurrent: () => true,
    bindVisiblePageFetch(container, creator, getEntries) { pageEntries = getEntries; },
    renderPostDownloadButton(context, options) { detail = options.parsed; },
  };
  vm.runInNewContext(await readFile(new URL('../content/cumst_actions.js', import.meta.url), 'utf8'), scope);
  assert.equal(handler.match(), true);
  await handler.render({});
  assert.equal(rendered.length, 1);
  assert.equal(pageEntries()[0].postId, '1');
  location.search = '?tab=dms';
  assert.equal(handler.match(), false);
  location.href = 'https://cum.st/creators/fansly/alice/post/8';
  await handler.render({});
  assert.equal(detail.postId, '8');
});
