// Cum.st renders creator cards as links and swaps the main view on navigation.
(() => {
  const cards = 'main a[href*="/post/"]';
  const header = 'main header';
  const targets = [cards, header, 'main h1'].join(', ');
  const controls = [KD_CREATOR_BUTTON_SELECTOR, KD_PAGE_FETCH_BUTTON_SELECTOR, KD_POST_BUTTON_SELECTOR];

  function parse(path) {
    const match = /^\/creators\/([\w-]{1,64})\/([^/]{1,512})(?:\/post\/([^/]{1,512}))?\/?$/.exec(path);
    if (!match) return null;
    try {
      const userId = decodeURIComponent(match[2]);
      const postId = match[3] && decodeURIComponent(match[3]);
      if (!/^[\w.@-]+$/.test(userId) || (postId && !/^[\w.@-]+$/.test(postId))) return null;
      return { service: match[1].toLowerCase(), userId, postId };
    } catch { return null; }
  }

  function entries(creator) {
    const result = [];
    const seen = new Set();
    for (const anchor of document.querySelectorAll(cards)) {
      const path = getSameOriginPath(anchor.href);
      const post = parse(path);
      if (!post?.postId || post.service !== creator.service || post.userId !== creator.userId
          || seen.has(post.postId)) continue;
      seen.add(post.postId);
      result.push({ ...post, path, postEl: anchor });
    }
    return result;
  }

  function current() {
    const tab = new URL(location.href).searchParams.get('tab');
    return !tab || tab === 'posts' ? parse(location.pathname) : null;
  }

  KDRouteWatcher.register({
    name: 'cumst-download-actions',
    targetSelector: targets,
    match: () => !!current(),
    hasTargets: () => !!document.querySelector(targets),
    cleanup: () => removeKdElements(controls.join(', ')),
    async render(context) {
      const creator = current();
      if (!creator) return;
      const container = document.querySelector(header) || document.querySelector('main h1')?.parentElement;
      if (creator.postId) {
        removeKdElements([KD_CREATOR_BUTTON_SELECTOR, KD_PAGE_FETCH_BUTTON_SELECTOR].join(', '));
        await renderPostDownloadButton(context, { container, parsed: creator });
        return;
      }
      removeKdElements(KD_POST_BUTTON_SELECTOR);
      const posts = entries(creator);
      removeStaleDownloadButtons(KD_CREATOR_BUTTON_SELECTOR, new Set(posts.map(post => post.path)));
      await renderCreatorDownloadButtons(posts, context);
      if (!isRenderCurrent(context)) return;
      if (container && posts.length) bindVisiblePageFetch(container, creator, () => entries(creator));
      else removeKdElements(KD_PAGE_FETCH_BUTTON_SELECTOR);
    },
  });
})();
