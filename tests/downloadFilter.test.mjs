import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const asModuleUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const stored = {};

globalThis.chrome = {
  storage: {
    sync: {
      async get(key) {
        return Object.hasOwn(stored, key) ? { [key]: structuredClone(stored[key]) } : {};
      },
      async set(values) {
        Object.assign(stored, structuredClone(values));
      },
    },
  },
};

const constantsUrl = asModuleUrl(await readFile(path.join(root, 'background', 'constants.js'), 'utf8'));
const utilSource = (await readFile(path.join(root, 'background', 'util.js'), 'utf8'))
  .replace(/from\s+['"]\.\/constants\.js['"]/, `from '${constantsUrl}'`);
const utilUrl = asModuleUrl(utilSource);
const configSource = (await readFile(path.join(root, 'background', 'config.js'), 'utf8'))
  .replace(/from\s+['"]\.\/constants\.js['"]/, `from '${constantsUrl}'`)
  .replace(/from\s+['"]\.\/util\.js['"]/, `from '${utilUrl}'`);
const util = (await import(utilUrl)).default;
const config = await import(asModuleUrl(configSource));

test('export places confirmed backend links last without losing keys or duplicates', () => {
  const cloud = 'https://drive.google.com/file/d/example/view';
  const manual = 'https://mega.nz/file/example';
  const text = util.buildExternalLinksText([
    { url: cloud }, { url: manual }, { url: cloud, dispatched: true },
  ]);
  assert.equal(text.split(cloud).length, 2);
  assert.ok(text.indexOf(manual) < text.indexOf('--------------------'));
  assert.ok(text.indexOf('--------------------') < text.indexOf(cloud));
});

beforeEach(() => {
  for (const key of Object.keys(stored)) delete stored[key];
});

test('Unicode validation rejects only unpaired UTF-16 surrogates within a bounded scan', () => {
  assert.equal(util.hasUnpairedSurrogate('plain text', 32), false);
  assert.equal(util.hasUnpairedSurrogate('valid 😀 pair', 32), false);
  assert.equal(util.hasUnpairedSurrogate('bad \ud800 value', 32), true);
  assert.equal(util.hasUnpairedSurrogate('bad \udc00 value', 32), true);
  assert.equal(util.hasUnpairedSurrogate('too long', 3), true);
});

test('download extension filtering is disabled by default', async () => {
  const value = await config.loadDownloadRulesConfig();
  assert.equal(value.enabled, false);
  assert.equal(value.filterMode, 'off');
  assert.equal(value.syncFromTrueDown, true);
  assert.ok(value.excludedExtensions.includes('.psd'));
  assert.ok(value.excludedExtensions.includes('.clip'));
});

test('download rules normalize suffixes and reject invalid values', async () => {
  const value = await config.saveDownloadRulesConfig({
    enabled: true,
    excludedExtensions: ['PSD', '.clip', '.PSD', '.procreate', '../pyc', ''],
  });
  assert.deepEqual(value, {
    ...config.getDefaultDownloadRulesConfig(),
    enabled: true,
    filterMode: 'custom',
    excludedExtensions: ['.psd', '.clip', '.procreate'],
  });
  assert.deepEqual(stored.downloadRulesConfig, value);

  const syncDisabled = await config.saveDownloadRulesConfig({
    enabled: false,
    excludedExtensions: [],
    syncFromTrueDown: false,
  });
  assert.equal(syncDisabled.syncFromTrueDown, false);
});

test('legacy rule preferences migrate without retaining outgoing synchronization', async () => {
  stored.downloadRulesConfig = { enabled: true, excludedExtensions: ['.psd'], syncToTrueDown: false };
  const value = await config.loadDownloadRulesConfig();
  assert.equal(value.filterMode, 'custom');
  assert.equal(value.syncFromTrueDown, false);
  assert.equal(Object.hasOwn(value, 'syncToTrueDown'), false);
  await config.saveDownloadRulesConfig({ syncFromTrueDown: true });
  assert.equal(Object.hasOwn(stored.downloadRulesConfig, 'syncToTrueDown'), false);
  assert.deepEqual(stored.downloadRulesConfig.excludedExtensions, ['.psd']);
});

test('project mode uses its resolved Engineering cache and preserves null versus empty custom lists', async () => {
  const project = await config.saveDownloadRulesConfig({ filterMode: 'project', excludedExtensions: null, projectExtensions: ['.work.project'] });
  await config.saveDownloadRulesConfig({ syncFromTrueDown: false });
  assert.equal(stored.downloadRulesConfig.excludedExtensions, null);
  const tasks = [{ fileName: 'drawing.WORK.PROJECT', url: 'https://files.example/file' }, { fileName: 'photo.psd' }];
  assert.deepEqual(util.filterDownloadTasks(tasks, project), [tasks[1]]);
  const empty = await config.saveDownloadRulesConfig({ filterMode: 'custom', excludedExtensions: [] });
  assert.deepEqual(util.filterDownloadTasks(tasks, empty), tasks);
  assert.deepEqual(empty.excludedExtensions, []);
});

test('compound suffix matching decodes URL paths without filtering query values', () => {
  const tasks = [{ fileName: 'Untitled', url: 'https://files.example/archive%2Ework%2Eproject?name=image.jpg' },
    { fileName: 'image.jpg', url: 'https://files.example/image?note=.work.project' }];
  assert.deepEqual(util.filterDownloadTasks(tasks, { enabled: true, excludedExtensions: ['.work.project'] }), [tasks[1]]);
});

test('external link filtering defaults to a user-editable Patreon domain blacklist', async () => {
  assert.deepEqual(await config.loadExternalLinkFilterConfig(), {
    mode: 'blacklist',
    blacklist: ['patreon.com'],
  });

  const saved = await config.saveExternalLinkFilterConfig({
    mode: 'blacklist',
    blacklist: [' Example.com ', '*.FILES.EXAMPLE.com', 'example.com', 'https://invalid.example/path', ''],
  });
  assert.deepEqual(saved, {
    mode: 'blacklist',
    blacklist: ['example.com', 'files.example.com'],
  });
  assert.deepEqual(stored.externalLinkFilterConfig, saved);
});

test('normalizes Creator Fetch modes and preserves legacy fullMode compatibility', () => {
  assert.equal(util.normalizeCreatorFetchMode('default'), 'default');
  assert.equal(util.normalizeCreatorFetchMode('full'), 'full');
  assert.equal(util.normalizeCreatorFetchMode('links'), 'links');
  assert.equal(util.normalizeCreatorFetchMode('dms'), 'dms');
  assert.equal(util.normalizeCreatorFetchMode('unexpected'), 'default');
  assert.equal(util.normalizeCreatorFetchMode(undefined, true), 'full');
});

test('builds a generic UTF-8 text download task', () => {
  const task = util.buildTextDownloadTask('Published: 2026-07\nHello & goodbye\n', 'patreon_creator_dms.txt', 'pawchive_dms_txt');
  assert.equal(task.fileName, 'patreon_creator_dms.txt');
  assert.equal(task.type, 'pawchive_dms_txt');
  assert.equal(decodeURIComponent(task.url.split(',', 2)[1]), 'Published: 2026-07\nHello & goodbye\n');
});

test('filters case-insensitive project suffixes using file names then URLs', () => {
  const tasks = [
    { url: 'https://files.invalid/a', fileName: 'drawing.PSD' },
    { url: 'https://files.invalid/source.clip?download=1', fileName: 'Untitled' },
    { url: 'https://files.invalid/a', fileName: 'canvas.procreate' },
    { url: 'https://files.invalid/photo.jpg', fileName: 'photo.jpg' },
    { url: 'https://files.invalid/no-extension', fileName: 'notes' },
  ];
  const filtered = util.filterDownloadTasks(tasks, {
    enabled: true,
    excludedExtensions: ['.psd', '.clip', '.procreate'],
  });
  assert.deepEqual(filtered, [tasks[3], tasks[4]]);
  assert.deepEqual(util.filterDownloadTasks(tasks, { enabled: false }), tasks);
});

test('extracts all HTTP links without dropping query strings or MEGA keys', () => {
  const links = util.extractExternalLinks(`
    <a href="https://example.invalid/custom?id=1#part">custom</a>
    https://mega.nz/file/abc#secret-key
    https://mega.nz/file/abc
    https://example.invalid/custom?id=1#part
    https://example.invalid/entity?a=1&amp;b=2&#35;fragment
    https://example.invalid/before-quote&quot;https://example.invalid/after-quote
    https://example.invalid/double?a=1&amp;amp;b=2&amp;#35;part
    https://example.invalid/double-quote&amp;quot;https://example.invalid/after-double-quote
  `);
  assert.deepEqual(links, [
    'https://example.invalid/custom?id=1#part',
    'https://mega.nz/file/abc#secret-key',
    'https://mega.nz/file/abc',
    'https://example.invalid/entity?a=1&b=2#fragment',
    'https://example.invalid/before-quote',
    'https://example.invalid/after-quote',
    'https://example.invalid/double?a=1&amp;b=2#part',
    'https://example.invalid/double-quote',
    'https://example.invalid/after-double-quote',
  ]);
});

test('MEGA extraction retains modern and legacy keys and leaves unrelated paths intact', () => {
  assert.deepEqual(util.extractExternalLinks('https://mega.nz/file/id%23key https://mega.nz/folder/id&#35;key/file/child https://mega.nz/#!id!key https://mega.nz/#F!id!key https://example.test/file/id%23key'), [
    'https://mega.nz/file/id#key', 'https://mega.nz/folder/id#key/file/child', 'https://mega.nz/#!id!key', 'https://mega.nz/#F!id!key', 'https://example.test/file/id%23key',
  ]);
  assert.deepEqual(util.extractExternalLinks('https://user%23tag@mega.nz/file/id%23key?x=1'), ['https://user%23tag@mega.nz/file/id?x=1#key']);
});

test('Proton Drive shares retain fragments across posts, embeds, filtering and TXT export', () => {
  const share = 'https://drive.proton.me/urls/EXAMPLE123';
  const legacy = 'https://drive.protonmail.com/urls/OlderLink#CaseSensitive';
  const links = util.extractPostExternalLinks({ post: {
    content: '<a href="//drive.proton.me/urls/EXAMPLE123%23Ab_C-12">Download</a> ' +
      '（DRIVE.PROTON.ME/urls/EXAMPLE123&#35;Ab_C-12），' +
      'drive.protonmail.com/urls/OlderLink#CaseSensitive。' +
      share + '?a=1&amp;b=2&#x23;OtherKey',
    embed: { url: share + '#Ab_C-12' },
  } });
  assert.deepEqual(links, [share + '#Ab_C-12', legacy, share + '?a=1&b=2#OtherKey']);
  assert.deepEqual(util.filterExternalLinks(links, { mode: 'blacklist', blacklist: ['proton.me'] }), [legacy]);
  assert.equal(util.buildExternalLinksText(links), [...links].sort().join('\n') + '\n');
});

test('Proton share detection respects host and path boundaries and preserves query data', () => {
  const share = 'https://drive.proton.me/urls/Example';
  assert.deepEqual(util.extractExternalLinks([
    'drive.proton.me/urls/Example#key', '//drive.proton.me/urls/Example%23key',
    share + '%23key?x=%23value', 'proton.me/urls/Other#key',
  ].join(' ')), [share + '#key', share + '?x=%23value#key', 'https://proton.me/urls/Other#key']);
  assert.deepEqual(util.extractExternalLinks('地址：drive.proton.me/urls/Example&num;First&nbsp;' +
    'drive.proton.me/urls/Example#Second。备注'), [share + '#First', share + '#Second']);
  assert.deepEqual(util.extractExternalLinks([
    'x.drive.proton.me/urls/Example#key', 'user@drive.proton.me/urls/Example#key',
    'ftp://drive.proton.me/urls/Example#key', 'drive.proton.me/account', 'drive.proton.me/urls/',
  ].join(' ')), []);
  const unchanged = [
    'https://drive.proton.me.example.org/urls/Example%23key',
    'https://drive.proton.me/other/Example%23key', share + '?x=%23value',
    share + '%23data#existing', 'https://example.org/drive.proton.me/urls/Example%23key',
  ];
  assert.deepEqual(util.extractExternalLinks(unchanged.join(' ')), unchanged);
});

test('common public shares work as bare text, protocol-relative anchors and complete URLs', () => {
  const shares = [
    'mega.nz/file/ID#Ab_-12', 'www.mega.co.nz/folder/ID#Key/file/Child',
    'mega.nz/#!Id!Key', 'mega.nz/#F!Id!Key!child',
    'drive.google.com/file/d/AbC/view?usp=sharing&resourcekey=0-xY',
    'drive.google.com/drive/u/0/folders/AbC?usp=sharing',
    'drive.google.com/open?id=X', 'drive.google.com/uc?export=download&id=ABC',
    'docs.google.com/spreadsheets/d/EXAMPLE/edit#gid=42', 'docs.google.com/document/d/ABC/edit',
    'drive.usercontent.google.com/download?id=AbC&export=download',
    'photos.app.goo.gl/Example', 'photos.google.com/share/AF1?key=Example',
    'www.dropbox.com/scl/fi/Key/File.zip?rlkey=XY&dl=0', 'dropbox.com/scl/fo/Id/Secret?rlkey=key',
    'dropbox.com/sh/ID/Secret', 'dropbox.com/s/AbC/archive.zip',
    'www.mediafire.com/file/AbCdE12345/file.zip/file', 'mediafire.com/folder/12345abcde/files',
    'mediafire.com/?j2tq12gr15jhq2r',
    '1drv.ms/f/s!Mixed_Case?e=abc', '1drv.ms/:u:/s/Example', 'onedrive.live.com/?cid=ABC&id=ABC%211',
    'demo-my.sharepoint.com/:f:/g/personal/user/Key?e=123', 'app.box.com/s/AbC', 'team.app.box.com/s/ID',
    'www.icloud.com/iclouddrive/0Example#File', 'share.icloud.com/photos/Example',
    'gofile.io/d/Mixed123', 'pixeldrain.com/u/Id_1', 'pixeldrain.com/l/List#item=1',
    'pixeldrain.net/d/Directory', 'we.tl/t-Mixed123', 'wetransfer.com/downloads/AbC/XYZ',
    'u.pcloud.link/publink/show?code=ABC', 'disk.yandex.ru/d/Mixed', 'yadi.sk/i/XyZ',
    'cloud.mail.ru/public/Example/Folder', 'sendspace.com/file/Example',
    'cdn.discordapp.com/attachments/123/456/item.zip?ex=aa&is=bb&hm=cc',
    'media.discordapp.net/attachments/123/456/photo.png?width=1280',
    'bit.ly/AbCd123', 'tinyurl.com/My-short-link', 't.co/AbC123def4',
    'files.catbox.moe/AbCd.zip', 'litter.catbox.moe/AbCd.zip', 'catbox.moe/c/Example',
    'krakenfiles.com/view/AbC/file.html', 'buzzheavier.com/abcdefghijkl',
    'www.terabox.com/s/Example', 'teraboxapp.com/s/Example', 'mypikpak.com/s/Example',
    'pan.baidu.com/s/1Example?pwd=Ab12', 'yun.baidu.com/share/init?surl=ABC&pwd=0123',
    'pan.quark.cn/s/ABC', 'drive.uc.cn/s/Example', 'www.alipan.com/s/Example/folder/XYZ',
    'www.aliyundrive.com/s/Example', 'www.123pan.com/s/Example-XYZ', 'www.123865.com/s/Example',
    'cloud.189.cn/t/abc123', 'cloud.189.cn/web/share?code=ABC', 'share.weiyun.com/AbC12',
    'pan.xunlei.com/s/Example?pwd=XYZ#', '115.com/s/Example?password=AB12',
    'example.lanzoux.com/iAbCd1234', 'caiyun.139.com/m/i?Example', 'yun.139.com/shareweb/#/w/i/Example',
  ];
  for (const share of shares) {
    const expected = 'https://' + share;
    const html = '<a href="//' + share.replaceAll('&', '&amp;') + '">Open</a>';
    assert.deepEqual(util.extractExternalLinks('链接：' + share + '，提取码另附'), [expected], share);
    assert.deepEqual(util.extractExternalLinks(html), [expected], html);
    assert.deepEqual(util.extractExternalLinks(expected + '。' + share), [expected], expected);
  }
});

test('unschemed links require recognized share hosts and routes', () => {
  assert.deepEqual(util.extractExternalLinks([
    'example.org/s/abc', 'user@drive.google.com/file/d/ID', 'ftp://mega.nz/file/ID#key',
    'evil.dropbox.com/s/id', 'gofile.io.example.org/d/id', 'notmega.nz/file/ID#key',
    'drive.google.com/drive/my-drive', 'drive.google.com/open?other=1', 'pan.baidu.com/s/',
    'dropbox.com/account', 'mega.nz/login', 'mediafire.com/help', 'pixeldrain.com/u/',
    'www.alipan.com/s/../login', 'pan.baidu.com@evil.test/s/id', 'example.org/drive.google.com/file/d/id',
  ].join(' ')), []);
  const generic = 'https://example.org/file/ID%23data?next=drive.google.com/file/d/ID';
  assert.deepEqual(util.extractExternalLinks(generic), [generic]);
  assert.deepEqual(util.extractExternalLinks('unrelated.example/path '.repeat(20001) + generic), [generic]);
});

test('share lists split at link boundaries while preserving filenames and query punctuation', () => {
  const dropbox = 'https://www.dropbox.com/scl/fi/ID/照片（原图）.jpg?rlkey=AbC&dl=0';
  const input = '<a href="' + dropbox.replace('&', '&amp;') + '">打开</a> ' +
    'pan.baidu.com/s/Id?pwd=0123,mega.nz/file/Id#Key;https://gofile.io/d/ID ' +
    'drive.google.com/file/d/Id/view?x=a,b;c';
  assert.deepEqual(util.extractExternalLinks(input), [
    new URL(dropbox).href, 'https://pan.baidu.com/s/Id?pwd=0123', 'https://mega.nz/file/Id#Key',
    'https://gofile.io/d/ID', 'https://drive.google.com/file/d/Id/view?x=a,b;c',
  ]);
});

test('mixed shares keep query escapes, distinct keys and MEGA legacy separators through export', () => {
  const input = 'mega.nz/%23!Id!Key，mega.nz/%23F!Id!Key!child。mega.nz/folder/Id%23Key/file/Part' +
    '\n[album](pixeldrain.com/l/Id#item=3)&nbsp;pan.baidu.com/s/1ID?pwd=aB12' +
    '\nwww.dropbox.com/scl/fi/ID/Photo%23name.jpg?rlkey=AbC&amp;dl=0' +
    '\nmega.nz/folder/Id#OtherKey';
  const expected = [
    'https://mega.nz/#!Id!Key', 'https://mega.nz/#F!Id!Key!child', 'https://mega.nz/folder/Id#Key/file/Part',
    'https://pixeldrain.com/l/Id#item=3', 'https://pan.baidu.com/s/1ID?pwd=aB12',
    'https://www.dropbox.com/scl/fi/ID/Photo%23name.jpg?rlkey=AbC&dl=0', 'https://mega.nz/folder/Id#OtherKey',
  ];
  const links = util.extractExternalLinks(input);
  assert.deepEqual(links, expected);
  assert.equal(util.buildExternalLinksText(links), [...expected].sort().join('\n') + '\n');
});

test('external-link scanning bounds candidate memory on a 16 MiB token', () => {
  const oversizedToken = `https://example.invalid/${'x'.repeat(16 * 1024 * 1024)}`;
  assert.deepEqual(
    util.extractExternalLinks(`${oversizedToken} https://valid.example/file?a=1&amp;b=2`),
    ['https://valid.example/file?a=1&b=2']
  );
  assert.doesNotMatch(utilSource, /normalizedContent|content\s*\.replace\(\/&amp;/);
});

test('extracts provider links from flat and wrapped post embeds', () => {
  const dropboxUrl = 'https://www.dropbox.com/scl/fo/ibju6f6q1ohywlbu1f1em/APvTAy3vnHQip_vEOt-0w1s?rlkey=vaw05ep4cio2051ph3of0paxu&st=buynhedk&dl=0';
  const post = {
    id: '15583',
    content: '<p>Thank you! <a href="https://example.invalid/help">Help</a></p>',
    embed: {
      url: dropboxUrl,
      provider: 'Dropbox',
      provider_url: 'Dropbox',
    },
  };

  assert.deepEqual(util.extractPostExternalLinks(post), [
    'https://example.invalid/help',
    dropboxUrl,
  ]);
  assert.deepEqual(util.extractPostExternalLinks({ post }), [
    'https://example.invalid/help',
    dropboxUrl,
  ]);
});

test('extracts links from incomplete Pawchive post content without trusting media fields', () => {
  const post = {
    id: '138110910',
    has_full: false,
    detail_fetched: true,
    content: '<p><a href="https://mega.nz/folder/5v9BGS4R#secret">Open folder</a></p>',
    file: { name: 'untrusted.jpg', path: '/partial.jpg' },
  };

  assert.deepEqual(util.extractPostExternalLinks(post), [
    'https://mega.nz/folder/5v9BGS4R#secret',
  ]);
});

test('deduplicates extracted links and filters blacklisted domains and subdomains', () => {
  const links = [
    'https://www.patreon.com/posts/1',
    'https://patreon.com/posts/2',
    'https://notpatreon.com/file',
    'https://dropbox.com/file?id=1',
    'https://dropbox.com/file?id=1',
  ];
  assert.deepEqual(util.filterExternalLinks(links, {
    mode: 'blacklist',
    blacklist: ['patreon.com'],
  }), [
    'https://notpatreon.com/file',
    'https://dropbox.com/file?id=1',
  ]);
  assert.deepEqual(util.filterExternalLinks(links, { mode: 'disabled', blacklist: ['patreon.com'] }), links.slice(0, 4));
});

test('builds a sorted deduplicated TXT task and adds source posts for keyless MEGA links', () => {
  const task = util.buildExternalLinksTextTask([
    { url: 'https://z.example/file', sourceUrl: 'https://site.example/post/2' },
    { url: 'https://mega.nz/file/no-key', sourceUrl: 'https://site.example/post/1' },
    { url: 'https://mega.nz/file/with-key#secret', sourceUrl: 'https://site.example/post/3' },
    { url: 'https://z.example/file', sourceUrl: 'https://site.example/post/4' },
  ], 'creator-links.txt');

  assert.equal(task.fileName, 'creator-links.txt');
  assert.equal(task.type, 'external_links_txt');
  const text = decodeURIComponent(task.url.split(',', 2)[1]);
  assert.equal(text, [
    'https://mega.nz/file/no-key',
    'https://mega.nz/file/with-key#secret',
    'https://site.example/post/1',
    'https://z.example/file',
    '',
  ].join('\n'));
});

test('bounds generated text, extracted links, and per-post task fanout', () => {
  assert.throws(
    () => util.buildTextDownloadTask('x'.repeat(8 * 1024 * 1024 + 1), 'large.txt'),
    /8 MiB/
  );

  const linkText = Array.from(
    { length: 5001 },
    (_, index) => `https://example.invalid/${index}`
  ).join(' ');
  assert.equal(util.extractExternalLinks(linkText).length, 5000);

  const tasks = util.buildDownloadTasks({
    post: {
      attachments: Array.from({ length: 5001 }, (_, index) => ({
        path: `/data/${index}.jpg`,
      })),
    },
    videos: [null],
  }, 'title', 'https://kemono.cr');
  assert.equal(tasks.length, 5000);

  const oversizedLinks = Array.from(
    { length: 1100 },
    (_, index) => `https://example.invalid/${index}/${'x'.repeat(8000)}`
  );
  assert.throws(
    () => util.buildExternalLinksText(oversizedLinks),
    /External links TXT exceeds the 8 MiB/
  );
});
