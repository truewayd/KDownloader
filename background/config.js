// background/config.js - load/save configs (watcher, backend, gist)
import {
  WATCH_CONFIG_KEY,
  BACKEND_CONFIG_KEY,
  BACKEND_SECRETS_KEY,
  DOWNLOAD_RULES_CONFIG_KEY,
  DEFAULT_EXCLUDED_EXTENSIONS,
  EXTERNAL_LINK_FILTER_CONFIG_KEY,
  LINK_HANDLING_CONFIG_KEY,
  DEFAULT_EXTERNAL_LINK_BLACKLIST,
  GIST_CONFIG_KEY,
  GIST_SECRETS_KEY,
} from './constants.js';
import { hasUnpairedSurrogate } from './util.js';

const UTF8_ENCODER = new TextEncoder();
let configMutationQueue = Promise.resolve();
let trueDownRuleSyncRevision = 0;

export function withConfigMutation(task) {
  const run = configMutationQueue.then(task, task);
  configMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function getDefaultWatchConfig() {
  return { intervalMinutes: 30, checkMode: 'batch' };
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function normalizedBackendHost(value, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 253 || /[\s/@?#]/.test(raw)) return fallback;
  try {
    const url = new URL(`http://${raw}`);
    if (url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
      return fallback;
    }
    const hostname = url.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' ? hostname : fallback;
  } catch (error) {
    return fallback;
  }
}

function normalizedGistId(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim();
  return normalized.length <= 128
    && !/[\x00-\x1f\x7f]/.test(normalized)
    && !hasUnpairedSurrogate(normalized, 128)
    ? normalized
    : fallback;
}

function validatedGistId(value) {
  if (typeof value !== 'string') throw new Error('Gist ID must be a string');
  const normalized = value.trim();
  if (normalized.length > 128 || /[\x00-\x1f\x7f]/.test(normalized)
      || hasUnpairedSurrogate(normalized, 128)) {
    throw new Error('Gist ID is too long or contains invalid characters');
  }
  return normalized;
}

function normalizedSecret(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim();
  return normalized.length <= 4096 && /^[\x20-\x7e]*$/.test(normalized) ? normalized : fallback;
}

function normalizedApiKey(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim();
  if (!normalized) return '';
  return /^[\x20-\x7e]{32,256}$/.test(normalized)
    ? normalized
    : fallback;
}

function validatedHeaderSecret(value, label, { apiKey = false } = {}) {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  const normalized = value.trim();
  const valid = apiKey
    ? (!normalized || /^[\x20-\x7e]{32,256}$/.test(normalized))
    : (normalized.length <= 4096 && /^[\x20-\x7e]*$/.test(normalized));
  if (!valid) {
    throw new Error(apiKey
      ? `${label} must contain 32 to 256 printable ASCII characters`
      : `${label} must contain at most 4096 printable ASCII characters`);
  }
  return normalized;
}

export async function loadWatchConfig() {
  const r = await chrome.storage.sync.get(WATCH_CONFIG_KEY);
  const cfg = r[WATCH_CONFIG_KEY] || {};
  const def = getDefaultWatchConfig();
  return {
    intervalMinutes: boundedInteger(cfg.intervalMinutes, def.intervalMinutes, 1, 10080),
    checkMode: cfg.checkMode === 'all' ? 'all' : def.checkMode,
  };
}

export function saveWatchConfig(cfg) {
  return withConfigMutation(() => writeWatchConfig(cfg));
}

async function writeWatchConfig(cfg) {
  const current = await loadWatchConfig();
  const next = {
    intervalMinutes: boundedInteger(cfg && cfg.intervalMinutes, current.intervalMinutes, 1, 10080),
    checkMode: cfg && cfg.checkMode === 'all' ? 'all' : 'batch',
  };
  await chrome.storage.sync.set({ [WATCH_CONFIG_KEY]: next });
  return next;
}

export function getDefaultBackendConfig() {
  // Default per-post batch limit reduced to 100 because most posts have fewer files.
  // Larger batch downloads (many posts) are still supported by batching across posts.
  return { enabled: false, contextMenuEnabled: false, autoResolve: false, userAgentMode: 'site', forwardCookies: true, backendType: 'abdm', host: '127.0.0.1', port: 15151, retryCount: 3, protocol: 'http', concurrency: 3, perPostFileLimit: 100, apiKey: '', gopeedHost: '127.0.0.1', gopeedPort: 9999, gopeedToken: '', gopeedProtocol: 'http' };
}

export function getDefaultLinkHandlingConfig() { return { dmMode: 'off', skipExtracted: true }; }

export async function loadLinkHandlingConfig() {
  const stored = (await chrome.storage.sync.get(LINK_HANDLING_CONFIG_KEY))[LINK_HANDLING_CONFIG_KEY] || {};
  return { dmMode: ['extract', 'new'].includes(stored.dmMode) ? stored.dmMode : 'off', skipExtracted: stored.skipExtracted !== false };
}

export function saveLinkHandlingConfig(value) {
  return withConfigMutation(async () => {
    const current = await loadLinkHandlingConfig();
    const input = { ...current, ...value };
    const config = { dmMode: ['extract', 'new'].includes(input.dmMode) ? input.dmMode : 'off', skipExtracted: input.skipExtracted !== false };
    await chrome.storage.sync.set({ [LINK_HANDLING_CONFIG_KEY]: config });
    return config;
  });
}

function normalizeBackendConfig(cfg, fallback = getDefaultBackendConfig()) {
  const value = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : fallback.enabled,
    contextMenuEnabled: value.contextMenuEnabled === true,
    autoResolve: value.autoResolve === true && value.enabled === true && value.backendType !== 'gopeed',
    userAgentMode: ['site', 'browser', 'backend'].includes(value.userAgentMode) ? value.userAgentMode : fallback.userAgentMode,
    forwardCookies: typeof value.forwardCookies === 'boolean' ? value.forwardCookies : fallback.forwardCookies,
    backendType: value.backendType === 'gopeed' ? 'gopeed' : 'abdm',
    host: normalizedBackendHost(value.host, fallback.host),
    port: boundedInteger(value.port, fallback.port, 1, 65535),
    retryCount: boundedInteger(value.retryCount, fallback.retryCount, 0, 10),
    protocol: value.protocol === 'https' ? 'https' : 'http',
    concurrency: boundedInteger(value.concurrency, fallback.concurrency, 1, 6),
    perPostFileLimit: boundedInteger(value.perPostFileLimit, fallback.perPostFileLimit, 1, 1000),
    apiKey: normalizedApiKey(value.apiKey, fallback.apiKey),
    gopeedHost: normalizedBackendHost(value.gopeedHost, fallback.gopeedHost),
    gopeedPort: boundedInteger(value.gopeedPort, fallback.gopeedPort, 1, 65535),
    gopeedToken: normalizedSecret(value.gopeedToken, fallback.gopeedToken),
    gopeedProtocol: value.gopeedProtocol === 'https' ? 'https' : 'http',
  };
}

export function loadBackendConfig() {
  // A legacy read may migrate secrets. Serialize it with saves and defaults so
  // its older snapshot cannot overwrite a newly saved key or configuration.
  return withConfigMutation(readBackendConfig);
}

async function readBackendConfig() {
  const [synced, local] = await Promise.all([
    chrome.storage.sync.get(BACKEND_CONFIG_KEY),
    chrome.storage.local.get(BACKEND_SECRETS_KEY),
  ]);
  const legacy = synced[BACKEND_CONFIG_KEY] || {};
  const secrets = local[BACKEND_SECRETS_KEY] || {};
  const config = normalizeBackendConfig({
    ...legacy,
    apiKey: Object.hasOwn(secrets, 'apiKey') ? secrets.apiKey : legacy.apiKey,
    gopeedToken: Object.hasOwn(secrets, 'gopeedToken') ? secrets.gopeedToken : legacy.gopeedToken,
  });
  if (Object.hasOwn(legacy, 'apiKey') || Object.hasOwn(legacy, 'gopeedToken')) {
    const publicConfig = { ...config };
    delete publicConfig.apiKey;
    delete publicConfig.gopeedToken;
    // Persist the local-only copy before removing the synced legacy fields. A
    // failed local write must never turn a privacy migration into data loss.
    await chrome.storage.local.set({
      [BACKEND_SECRETS_KEY]: {
        apiKey: config.apiKey,
        gopeedToken: config.gopeedToken,
      },
    });
    await chrome.storage.sync.set({ [BACKEND_CONFIG_KEY]: publicConfig });
  }
  return config;
}

export function saveBackendConfig(cfg) {
  return withConfigMutation(() => writeBackendConfig(cfg));
}

export async function probeAutoResolve(config) {
  const backend = normalizeBackendConfig(config);
  const unavailable = () => new Error(globalThis.chrome?.i18n?.getMessage('autoResolveUnavailable')
    || 'Check the downloader connection and enable a Google Drive, Dropbox or MediaFire module.');
  if (!backend.enabled || backend.backendType !== 'abdm') throw unavailable();
  try {
    const response = await fetch(`${backend.protocol}://${backend.host}:${backend.port}/integrations/kdownloader/v1/capabilities`, {
      headers: backend.apiKey ? { 'X-Api-Key': backend.apiKey } : {},
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || !response.body) throw unavailable();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '', bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 16384) throw unavailable();
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally { await reader.cancel(); }
    const result = JSON.parse(text);
    if (result.protocol !== 'kdownloader.resolve' || result.version !== 1
        || result.resolve !== true || !Array.isArray(result.modules)
        || !result.modules.some(module => ['dropbox', 'google-drive', 'mediafire'].includes(module.id) && module.enabled === true)) {
      throw unavailable();
    }
    return result;
  } catch { throw unavailable(); }
}

async function writeBackendConfig(cfg) {
  trueDownRuleSyncRevision++;
  const current = await readBackendConfig();
  const input = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? { ...cfg } : {};
  if (Object.hasOwn(input, 'apiKey')) {
    input.apiKey = validatedHeaderSecret(input.apiKey, 'API Key', { apiKey: true });
  }
  if (Object.hasOwn(input, 'gopeedToken')) {
    input.gopeedToken = validatedHeaderSecret(input.gopeedToken, 'Gopeed token');
  }
  const next = normalizeBackendConfig({ ...current, ...input }, current);
  // Validate the normalized destination before persisting the opt-in.
  if (next.autoResolve) await probeAutoResolve(next);
  const publicConfig = { ...next };
  delete publicConfig.apiKey;
  delete publicConfig.gopeedToken;
  await chrome.storage.local.set({
    [BACKEND_SECRETS_KEY]: {
      apiKey: next.apiKey,
      gopeedToken: next.gopeedToken,
    },
  });
  await chrome.storage.sync.set({ [BACKEND_CONFIG_KEY]: publicConfig });
  return next;
}

function normalizeExcludedExtensions(value, fallback = DEFAULT_EXCLUDED_EXTENSIONS) {
  if (value === null) return null;
  if (!Array.isArray(value)) return fallback === null ? null : [...fallback];
  const normalized = [];
  const seen = new Set();
  for (const entry of value) {
    const raw = String(entry || '').trim().toLowerCase();
    const extension = raw.startsWith('.') ? raw : `.${raw}`;
    if (!/^\.[a-z0-9]{1,16}(\.[a-z0-9]{1,16}){0,3}$/.test(extension) || seen.has(extension)) continue;
    if (normalized.length >= 128) throw new Error('Too many excluded file extensions');
    seen.add(extension);
    normalized.push(extension);
  }
  return normalized;
}

function normalizeExternalLinkBlacklist(value, fallback = DEFAULT_EXTERNAL_LINK_BLACKLIST) {
  if (!Array.isArray(value)) return [...fallback];
  const normalized = [];
  const seen = new Set();
  let totalLength = 0;
  for (const entry of value) {
    const host = String(entry || '').trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
    if (!host || host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) || seen.has(host)) continue;
    if (normalized.length >= 100 || totalLength + host.length > 6000) break;
    seen.add(host);
    normalized.push(host);
    totalLength += host.length;
  }
  return normalized;
}

export function getDefaultDownloadRulesConfig() {
  return {
    enabled: false,
    filterMode: 'off',
    excludedExtensions: [...DEFAULT_EXCLUDED_EXTENSIONS],
    projectExtensions: [...DEFAULT_EXCLUDED_EXTENSIONS],
    syncFromTrueDown: true,
  };
}

export function getDefaultExternalLinkFilterConfig() {
  return {
    mode: 'blacklist',
    blacklist: [...DEFAULT_EXTERNAL_LINK_BLACKLIST],
  };
}

export function getDefaultGistConfig() {
  return { enabled: false, token: '', gistId: '' };
}

export function restoreDefaultConfigs() {
  return withConfigMutation(writeDefaultConfigs);
}

async function writeDefaultConfigs() {
  trueDownRuleSyncRevision++;
  const configs = {
    backend: getDefaultBackendConfig(),
    downloadRules: getDefaultDownloadRulesConfig(),
    externalLinkFilter: getDefaultExternalLinkFilterConfig(),
    linkHandling: getDefaultLinkHandlingConfig(),
    watch: getDefaultWatchConfig(),
    gist: getDefaultGistConfig(),
  };
  const publicBackend = { ...configs.backend };
  delete publicBackend.apiKey;
  delete publicBackend.gopeedToken;
  const publicGist = { ...configs.gist };
  delete publicGist.token;
  await chrome.storage.local.set({
    [BACKEND_SECRETS_KEY]: { apiKey: '', gopeedToken: '' },
    [GIST_SECRETS_KEY]: { token: '' },
  });
  await chrome.storage.sync.set({
    [BACKEND_CONFIG_KEY]: publicBackend,
    [DOWNLOAD_RULES_CONFIG_KEY]: configs.downloadRules,
    [EXTERNAL_LINK_FILTER_CONFIG_KEY]: configs.externalLinkFilter,
    [LINK_HANDLING_CONFIG_KEY]: configs.linkHandling,
    [WATCH_CONFIG_KEY]: configs.watch,
    [GIST_CONFIG_KEY]: publicGist,
  });
  return configs;
}

export function loadDownloadRulesConfig() {
  return withConfigMutation(readDownloadRulesConfig);
}

function normalizeDownloadRulesConfig(cfg, fallback = getDefaultDownloadRulesConfig()) {
  const value = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  const filterMode = ['off', 'project', 'custom'].includes(value.filterMode) ? value.filterMode
    : typeof value.enabled === 'boolean' ? (value.enabled ? 'custom' : 'off') : fallback.filterMode;
  const excludedExtensions = normalizeExcludedExtensions(value.excludedExtensions, fallback.excludedExtensions);
  return { enabled: filterMode !== 'off', filterMode,
    excludedExtensions: filterMode === 'custom' && excludedExtensions === null ? [] : excludedExtensions,
    projectExtensions: normalizeExcludedExtensions(value.projectExtensions, fallback.projectExtensions) || [],
    syncFromTrueDown: typeof value.syncFromTrueDown === 'boolean' ? value.syncFromTrueDown
      : typeof value.syncToTrueDown === 'boolean' ? value.syncToTrueDown : fallback.syncFromTrueDown };
}

async function readDownloadRulesConfig() {
  const r = await chrome.storage.sync.get(DOWNLOAD_RULES_CONFIG_KEY);
  return normalizeDownloadRulesConfig(r[DOWNLOAD_RULES_CONFIG_KEY]);
}

export function saveDownloadRulesConfig(cfg) {
  return withConfigMutation(() => writeDownloadRulesConfig(cfg));
}

async function writeDownloadRulesConfig(cfg) {
  const current = await readDownloadRulesConfig();
  const next = normalizeDownloadRulesConfig(cfg, current);
  if (UTF8_ENCODER.encode(JSON.stringify(next)).length > 8000) throw new Error('Download filter settings exceed the storage limit');
  trueDownRuleSyncRevision++;
  await chrome.storage.sync.set({ [DOWNLOAD_RULES_CONFIG_KEY]: next });
  return next;
}

export function captureTrueDownRuleSync() {
  return withConfigMutation(async () => {
    const [config, backend] = await Promise.all([
      readDownloadRulesConfig(),
      readBackendConfig(),
    ]);
    return { config, backend, revision: trueDownRuleSyncRevision };
  });
}

export function commitTrueDownDownloadRules(snapshot, rules) {
  return withConfigMutation(async () => {
    const [current, backend] = await Promise.all([
      readDownloadRulesConfig(),
      readBackendConfig(),
    ]);
    const sameBackend = ['enabled', 'backendType', 'protocol', 'host', 'port', 'apiKey']
      .every(key => backend[key] === snapshot.backend[key]);
    if (!current.syncFromTrueDown || trueDownRuleSyncRevision !== snapshot.revision || !sameBackend
        || JSON.stringify(current) !== JSON.stringify(snapshot.config)) {
      return { config: current, sync: { state: 'conflict' } };
    }
    const config = await writeDownloadRulesConfig({ ...current, ...rules, syncFromTrueDown: true });
    return { config, sync: { state: 'synced' } };
  });
}

export async function loadExternalLinkFilterConfig() {
  const r = await chrome.storage.sync.get(EXTERNAL_LINK_FILTER_CONFIG_KEY);
  const cfg = r[EXTERNAL_LINK_FILTER_CONFIG_KEY] || {};
  const def = getDefaultExternalLinkFilterConfig();
  return {
    mode: cfg.mode === 'disabled' ? 'disabled' : def.mode,
    blacklist: normalizeExternalLinkBlacklist(cfg.blacklist),
  };
}

export function saveExternalLinkFilterConfig(cfg) {
  return withConfigMutation(() => writeExternalLinkFilterConfig(cfg));
}

async function writeExternalLinkFilterConfig(cfg) {
  const next = {
    mode: cfg && cfg.mode === 'disabled' ? 'disabled' : 'blacklist',
    blacklist: normalizeExternalLinkBlacklist(cfg && cfg.blacklist),
  };
  await chrome.storage.sync.set({ [EXTERNAL_LINK_FILTER_CONFIG_KEY]: next });
  return next;
}

export function loadGistConfig() {
  return withConfigMutation(readGistConfig);
}

async function readGistConfig() {
  const [synced, local] = await Promise.all([
    chrome.storage.sync.get(GIST_CONFIG_KEY),
    chrome.storage.local.get(GIST_SECRETS_KEY),
  ]);
  const legacy = synced[GIST_CONFIG_KEY] || {};
  const secrets = local[GIST_SECRETS_KEY] || {};
  const cfg = {
    ...legacy,
    token: Object.hasOwn(secrets, 'token') ? secrets.token : legacy.token,
  };
  const def = getDefaultGistConfig();
  const config = {
    enabled: typeof cfg.enabled === 'boolean' ? cfg.enabled : def.enabled,
    token: normalizedSecret(cfg.token, def.token),
    gistId: normalizedGistId(cfg.gistId, def.gistId),
  };
  if (Object.hasOwn(legacy, 'token')) {
    const publicConfig = { ...config };
    delete publicConfig.token;
    await chrome.storage.local.set({ [GIST_SECRETS_KEY]: { token: config.token } });
    await chrome.storage.sync.set({ [GIST_CONFIG_KEY]: publicConfig });
  }
  return config;
}

export function saveGistConfig(cfg, expectedConfig) {
  const expected = expectedConfig === undefined ? undefined : { ...expectedConfig };
  return withConfigMutation(() => writeGistConfig(cfg, expected));
}

async function writeGistConfig(cfg, expected) {
  const current = await readGistConfig();
  // Uploads finish outside this queue; compare and save in the same mutation.
  if (expected && ['enabled', 'token', 'gistId'].some((key) => current[key] !== expected[key])) {
    throw new Error('Gist upload completed, but configuration changed; current settings were preserved');
  }
  const input = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? { ...cfg } : {};
  if (Object.hasOwn(input, 'token')) {
    input.token = validatedHeaderSecret(input.token, 'Gist token');
  }
  if (Object.hasOwn(input, 'gistId')) input.gistId = validatedGistId(input.gistId);
  const value = { ...current, ...input };
  const next = {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : current.enabled,
    token: normalizedSecret(value.token, current.token),
    gistId: normalizedGistId(value.gistId, current.gistId),
  };
  const publicConfig = { ...next };
  delete publicConfig.token;
  await chrome.storage.local.set({ [GIST_SECRETS_KEY]: { token: next.token } });
  await chrome.storage.sync.set({ [GIST_CONFIG_KEY]: publicConfig });
  return next;
}
