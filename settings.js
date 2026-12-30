const $ = (id) => document.getElementById(id);
const t = (key, substitutions, fallback) => KDI18n.get(key, substitutions, fallback);
KDI18n.localize();

const sendMessage = (...args) => KDUI.sendMessage(...args);
const withBusyButton = (...args) => withSettingsOperation(...args);
KDUI.prepareNotices(document, { spriteURL: "shared/icons.svg" });
const settingsToast = KDUI.createToast($("toast"), {
  statusElement: $("save-status"),
  spriteURL: "shared/icons.svg",
});

let backendType = "abdm";
let watchMode = "batch";
let settingsLoadGeneration = 0;
const MAX_WATCH_STORAGE_BYTES = 4 * 1024 * 1024;
const MAX_WATCH_IMPORT_FILE_BYTES = MAX_WATCH_STORAGE_BYTES + 1024;
let settingsLoaded = false;
let resolutionProbe = null;
let settingsRequestSequence = 0;
let settingsOperationPending = false;
let downloadFilterConfig = null;
let downloadFilterCustomEdited = false;

async function withSettingsOperation(button, task) {
  if (settingsOperationPending) return;
  settingsOperationPending = true;
  const previousFocus = document.activeElement;
  const sections = Array.from(document.querySelectorAll('.settings-grid, .action-bar'), (element) => [element, element.inert]);
  sections.forEach(([element]) => { element.inert = true; });
  try {
    return await KDUI.withBusyButton(button, task);
  } finally {
    sections.forEach(([element, wasInert]) => { element.inert = wasInert; });
    settingsOperationPending = false;
    if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
  }
}

function createSettingsRequestId() {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `settings:${uuid}`;
  } catch (_) { }
  settingsRequestSequence += 1;
  return `settings:${Date.now()}:${settingsRequestSequence}`;
}

function isCurrentLoad(generation) {
  return generation === settingsLoadGeneration;
}

function setSaveAvailable(available) {
  const button = $("save-settings");
  if (!button) return;
  button.disabled = !available;
  button.setAttribute("aria-disabled", String(!available));
}

function showToast(message, type = "success") {
  settingsToast.show(message, type);
}

function numberValue(id, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = $(id)?.value;
  if (raw == null || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function loopbackHostValue(id) {
  const value = ($(id)?.value || "127.0.0.1").trim().toLowerCase();
  if (value !== "127.0.0.1" && value !== "localhost") {
    throw new Error(t("backendLoopbackRequired", null, "Backend host must be localhost or 127.0.0.1"));
  }
  return value;
}

function backendApiKeyValue() {
  const value = ($("backend-api-key")?.value || "").trim();
  if (value && !/^[\x20-\x7e]{32,256}$/.test(value)) {
    throw new Error(t("backendApiKeyInvalid", null, "API Key must contain 32 to 256 printable ASCII characters"));
  }
  return value;
}

function headerSecretValue(id) {
  const value = ($(id)?.value || "").trim();
  if (value.length > 4096 || !/^[\x20-\x7e]*$/.test(value)) {
    throw new Error(t(
      "headerSecretInvalid",
      null,
      "Token must contain no more than 4096 printable ASCII characters"
    ));
  }
  return value;
}

function setValue(id, value) {
  const el = $(id);
  if (!el) return;
  if (el.type === "checkbox") el.checked = !!value;
  else el.value = value ?? "";
}

function setBackendType(type) {
  backendType = type === "gopeed" ? "gopeed" : "abdm";
  KDUI.setSegmentedValue(
    [$("backend-type-abdm"), $("backend-type-gopeed")],
    backendType,
    "data-value"
  );
  updateBackendVisibility();
}

function updateBackendVisibility() {
  const enabled = !!$("backend-enabled")?.checked;
  if ($("backend-context-menu")) $("backend-context-menu").disabled = !enabled || backendType !== "abdm";
  if ($("backend-auto-resolve")) {
    $("backend-auto-resolve").disabled = !!resolutionProbe || !enabled || backendType !== "abdm";
    if (!enabled || backendType !== "abdm") $("backend-auto-resolve").checked = false;
  }
  $("backend-details")?.classList.toggle("kd-hidden", !enabled);
  $("abdm-fields")?.classList.toggle("kd-hidden", !enabled || backendType !== "abdm");
  $("gopeed-fields")?.classList.toggle("kd-hidden", !enabled || backendType !== "gopeed");
  updateDownloadFilterVisibility();
}

function updateDownloadFilterVisibility() {
  const mode = $("download-filter-mode")?.value || "off";
  const synced = !!$("download-filter-sync-truedown")?.checked;
  $("download-filter-details")?.classList.toggle("kd-hidden", mode !== "custom");
  $("download-filter-project-details")?.classList.toggle("kd-hidden", mode !== "project");
  if ($("download-filter-mode")) $("download-filter-mode").disabled = synced;
  if ($("download-filter-extensions")) $("download-filter-extensions").readOnly = synced;
  if ($("download-filter-sync-now")) {
    $("download-filter-sync-now").disabled = !synced || !$("backend-enabled")?.checked || backendType !== "abdm";
    $("download-filter-sync-now").dataset.tooltip = t("downloadFilterSyncNow");
  }
}

function updateExternalLinkFilterVisibility() {
  const enabled = $("external-link-filter-mode")?.value === "blacklist";
  $("external-link-filter-details")?.classList.toggle("kd-hidden", !enabled);
}

function setWatchMode(mode) {
  watchMode = mode === "all" ? "all" : "batch";
  KDUI.setSegmentedValue(
    [$("watch-mode-batch"), $("watch-mode-all")],
    watchMode,
    "data-value"
  );
}

function formatDate(value) {
  if (!value) return t("statusNever");
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : t("statusNever");
}

async function loadBackend(generation) {
  const { config } = await sendMessage({ action: "backend.getConfig" });
  if (!isCurrentLoad(generation)) return;
  renderBackendConfig(config);
}

function renderBackendConfig(config) {
  setValue("backend-enabled", config.enabled);
  setValue("backend-context-menu", config.contextMenuEnabled);
  setBackendType(config.backendType);
  setValue("backend-protocol", config.protocol);
  setValue("backend-host", config.host);
  setValue("backend-port", config.port);
  setValue("backend-concurrency", config.concurrency);
  setValue("backend-retry-count", config.retryCount);
  setValue("backend-file-limit", config.perPostFileLimit);
  setValue("backend-api-key", config.apiKey);
  setValue("backend-auto-resolve", config.autoResolve);
  setValue("backend-user-agent-mode", config.userAgentMode || "site");
  setValue("backend-forward-cookies", config.forwardCookies !== false);
  setValue("gopeed-protocol", config.gopeedProtocol);
  setValue("gopeed-host", config.gopeedHost);
  setValue("gopeed-port", config.gopeedPort);
  setValue("gopeed-token", config.gopeedToken);
  updateBackendVisibility();
}

function backendFormConfig() {
  const apiKey = backendApiKeyValue();
  const config = {
    enabled: !!$("backend-enabled")?.checked,
    contextMenuEnabled: !!$("backend-context-menu")?.checked,
    autoResolve: !!$("backend-auto-resolve")?.checked,
    userAgentMode: $("backend-user-agent-mode")?.value || "site",
    forwardCookies: !!$("backend-forward-cookies")?.checked,
    backendType,
    protocol: $("backend-protocol")?.value === "https" ? "https" : "http",
    host: loopbackHostValue("backend-host"),
    port: numberValue("backend-port", 15151, 1, 65535),
    concurrency: numberValue("backend-concurrency", 3, 1, 6),
    retryCount: numberValue("backend-retry-count", 3, 0, 10),
    perPostFileLimit: numberValue("backend-file-limit", 100, 1, 1000),
    apiKey,
    gopeedProtocol: $("gopeed-protocol")?.value === "https" ? "https" : "http",
    gopeedHost: loopbackHostValue("gopeed-host"),
    gopeedPort: numberValue("gopeed-port", 9999, 1, 65535),
    gopeedToken: headerSecretValue("gopeed-token"),
  };
  return config;
}

async function saveBackend() {
  const response = await sendMessage({ action: "backend.setConfig", config: backendFormConfig() }, 12000, { retries: 0 });
  renderBackendConfig(response.config);
}

async function loadDownloadRules(generation) {
  const response = await sendMessage({ action: "downloadRules.getConfig" }, 20000, { retries: 0 });
  if (!isCurrentLoad(generation)) return;
  renderDownloadRulesConfig(response.config);
  renderDownloadRuleSyncStatus(response.sync);
}

function renderDownloadRulesConfig(config) {
  downloadFilterConfig = config;
  downloadFilterCustomEdited = false;
  setValue("download-filter-mode", config.filterMode || (config.enabled ? "custom" : "off"));
  setValue("download-filter-sync-truedown", config.syncFromTrueDown !== false);
  setValue("download-filter-extensions", (config.excludedExtensions || []).join(", "));
  $("download-filter-project-extensions").textContent = (config.projectExtensions || []).join(", ") || t("downloadFilterNoExtensions");
  updateDownloadFilterVisibility();
}

function renderDownloadRuleSyncStatus(sync) {
  const status = $("download-filter-sync-status");
  const keys = { synced: "downloadFilterSynced", disabled: "downloadFilterLocal", conflict: "downloadFilterSyncConflict",
    failed: "downloadFilterSyncFailed", skipped: sync?.reason === "backend-type" ? "downloadFilterBackendUnsupported" : "downloadFilterBackendDisabled" };
  status.textContent = sync ? t(keys[sync.state] || "downloadFilterSyncFailed") : "";
  if (sync?.state === "failed" && sync.error) status.textContent += ` ${sync.error}`;
  status.dataset.error = String(sync?.state === "failed");
  status.hidden = !status.textContent;
}

function downloadRulesFormConfig() {
  const filterMode = $("download-filter-mode")?.value || "off";
  let excludedExtensions = downloadFilterConfig?.excludedExtensions ?? null;
  if (filterMode === "custom" || downloadFilterCustomEdited) {
    excludedExtensions = [...new Set(($("download-filter-extensions")?.value || "").toLowerCase().split(/[\s,;]+/)
      .filter(Boolean).map(value => value.startsWith(".") ? value : `.${value}`))];
    if (excludedExtensions.length > 128 || excludedExtensions.some(value => !/^\.[a-z0-9]{1,16}(\.[a-z0-9]{1,16}){0,3}$/.test(value))) {
      throw new Error(t("downloadFilterExtensionsInvalid"));
    }
  }
  return { filterMode, excludedExtensions, syncFromTrueDown: !!$("download-filter-sync-truedown")?.checked };
}

async function saveDownloadRules() {
  const response = await sendMessage({
    action: "downloadRules.setConfig",
    config: downloadRulesFormConfig(),
  }, 20000, { retries: 0 });
  renderDownloadRulesConfig(response.config);
  renderDownloadRuleSyncStatus(response.sync);
  return response;
}

async function syncDownloadRulesNow() {
  try {
    const response = await sendMessage({ action: "downloadRules.syncFromTrueDown", enable: true }, 20000, { retries: 0 });
    renderDownloadRulesConfig(response.config);
    renderDownloadRuleSyncStatus(response.sync);
    showToast($("download-filter-sync-status").textContent, response.sync?.state === "synced" ? "success" : "error");
  } catch (error) { showToast(error.message, "error"); }
}

async function loadExternalLinkFilter(generation) {
  const { config } = await sendMessage({ action: "externalLinkFilter.getConfig" });
  if (!isCurrentLoad(generation)) return;
  renderExternalLinkFilterConfig(config);
}

function renderExternalLinkFilterConfig(config) {
  setValue("external-link-filter-mode", config.mode);
  setValue("external-link-filter-blacklist", (config.blacklist || []).join("\n"));
  updateExternalLinkFilterVisibility();
}

async function saveExternalLinkFilter() {
  const blacklist = ($("external-link-filter-blacklist")?.value || "")
    .split(/[\r\n,]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const { config } = await sendMessage({
    action: "externalLinkFilter.setConfig",
    config: {
      mode: $("external-link-filter-mode")?.value === "disabled" ? "disabled" : "blacklist",
      blacklist,
    },
  });
  renderExternalLinkFilterConfig(config);
}

async function loadWatch(generation = settingsLoadGeneration) {
  const [{ config }, { summary }] = await Promise.all([
    sendMessage({ action: "watch.getConfig" }),
    sendMessage({ action: "watch.getSummary" }),
  ]);
  if (!isCurrentLoad(generation)) return;
  setValue("watch-interval", config.intervalMinutes);
  setWatchMode(config.checkMode);
  const count = Number(summary?.count) || 0;
  const watchCountText = count > 0
    ? t("watchCount", [String(count)])
    : t("watchCountEmpty");
  $("watch-count").textContent = watchCountText;
  $("watch-count").dataset.tooltip = watchCountText;
}

async function saveWatch() {
  const { config } = await sendMessage({
    action: "watch.setConfig",
    config: {
      intervalMinutes: numberValue("watch-interval", 30, 1, 10080),
      checkMode: watchMode,
    },
  });
  setValue("watch-interval", config.intervalMinutes);
  setWatchMode(config.checkMode);
}

async function exportWatchList() {
  const { data } = await sendMessage({ action: "watch.export" });
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  if (blob.size > MAX_WATCH_IMPORT_FILE_BYTES) {
    throw new Error("Watch export exceeds the import transport safety limit");
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `pawchive-watch-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importWatchList(file) {
  if (!file) return false;
  if (file.size > MAX_WATCH_IMPORT_FILE_BYTES) {
    throw new Error("Watch import file exceeds the transport safety limit");
  }
  const confirmed = await KDUI.confirmAction({
    title: t("watchTitle"),
    message: t("watchImportConfirm"),
    confirmLabel: t("importAction"),
    cancelLabel: t("cancelAction"),
    danger: true,
  });
  if (!confirmed) return false;
  const data = JSON.parse(await file.text());
  await sendMessage({ action: "watch.import", data });
  await loadWatch();
  return true;
}

const cloudError = KDUI.syncError;
const renderSyncProgress = KDUI.createSyncProgress($("sync-progress"));
let cloudRunning = false;
const cloudReader = KDUI.createSyncReader(renderCloud, () => {
  renderSyncProgress({});
  $("sync-read-error").textContent = t("syncStatusUnavailable");
  $("cloud-status").classList.add("kd-hidden");
  $("sync-provider").disabled = true;
}, { idle: 30000 });
const loadCloudStatus = cloudReader.refresh;
let relayEntry = "code";
let relayPreview = null;
let previewRevision = 0;

function clearRelayCode() {
  previewRevision++;
  relayPreview = null;
  $("relay-code").value = "";
  $("relay-code").removeAttribute("aria-invalid");
  $("relay-code-preview").textContent = "";
}

function renderRelayEntry(connected) {
  const manual = relayEntry === "manual";
  KDUI.setSegmentedValue([$("relay-use-code"), $("relay-use-manual")], relayEntry);
  $("relay-entry").classList.toggle("kd-hidden", connected);
  $("relay-code-field").classList.toggle("kd-hidden", connected || manual);
  $("cloud-origin-field").classList.toggle("kd-hidden", !connected && !manual);
  for (const id of ["cloud-credential", "cloud-key-field", "relay-copy-code"]) {
    $(id).classList.toggle("kd-hidden", connected || !manual);
  }
  $("cloud-connect").classList.toggle("kd-hidden", connected);
  $("cloud-connect").disabled = !manual && !relayPreview;
}

async function previewRelayCode() {
  const revision = ++previewRevision;
  const code = $("relay-code").value.trim();
  const preview = $("relay-code-preview");
  relayPreview = null;
  $("cloud-connect").disabled = true;
  preview.textContent = "";
  $("relay-code").removeAttribute("aria-invalid");
  if (!code) return;
  try {
    const config = await KDRelayCode.decode(code);
    if (revision !== previewRevision) return;
    relayPreview = { code, config };
    preview.dataset.error = "false";
    preview.textContent = t("relayConfirmOrigin", [config.origin]);
    $("cloud-connect").disabled = false;
  } catch {
    if (revision !== previewRevision) return;
    $("relay-code").setAttribute("aria-invalid", "true");
    preview.dataset.error = "true";
    preview.textContent = t("relayCodeInvalid");
  }
}

function relayConfig() {
  if (relayEntry === "manual") {
    return KDRelayCode.validate($("cloud-origin").value.trim(), $("cloud-token").value.trim(), $("cloud-key").value.trim());
  }
  if (!relayPreview || relayPreview.code !== $("relay-code").value.trim()) throw Error("code");
  return relayPreview.config;
}

async function copyRelayCode() {
  try {
    const code = await KDRelayCode.encode(relayConfig());
    await navigator.clipboard.writeText(code);
    showToast(t("relayCodeCopied"));
  } catch (error) {
    showToast(["key", "invalid"].includes(error.message) ? cloudError(error.message) : t("relayCopyFailed"), "error");
  }
}

function renderCloud(status) {
  const connected = status.enabled;
  $("sync-read-error").textContent = "";
  $("cloud-status").classList.remove("kd-hidden");
  const help = t(status.provider === "relay" ? "cloudHelp" : status.provider === "gist" ? "gistHelp" : "syncHelp");
  if ($("sync-help").textContent !== help) $("sync-help").textContent = help;
  $("relay-setup").classList.toggle("kd-hidden", status.provider !== "relay");
  setValue("sync-provider", status.provider);
  $("sync-provider").disabled = connected || !!status.gistStage;
  $("relay-fields").classList.toggle("kd-hidden", status.provider !== "relay");
  $("relay-fields").classList.toggle("is-connected", Boolean(connected));
  $("gist-fields").classList.toggle("kd-hidden", status.provider !== "gist");
  $("gist-fields").inert = Boolean(status.gistStage);
  if (connected || status.provider !== "relay") {
    clearRelayCode();
    relayEntry = "code";
    $("cloud-token").value = "";
    $("cloud-key").value = "";
  }
  renderSyncProgress(status);
  $("cloud-origin").readOnly = connected;
  if (connected) $("cloud-origin").value = status.origin;
  renderRelayEntry(connected);
  for (const id of ["cloud-run", "cloud-disconnect"]) $(id).classList.toggle("kd-hidden", !connected);
  const { state } = KDUI.renderSyncSummary($("cloud-status"), status);
  cloudRunning = state === "running";
  $("cloud-run").querySelector("span").textContent = t(state === "error" ? "cloudRetryNow" : "cloudRun");
  KDUI.setBusyState($("cloud-run"), cloudRunning);
}

async function selectSyncProvider() {
  cloudReader.invalidate();
  try {
    const { status } = await sendMessage({
      action: "historySync.select", provider: $("sync-provider").value,
    }, 7000, { retries: 0 });
    cloudReader.publish(status);
  } catch {
    await loadCloudStatus();
    showToast(t("syncConflict"), "error");
  }
}

async function cloudAction(action) {
  cloudReader.invalidate();
  try {
    let config;
    if (action === "connect") {
      config = relayConfig();
      const granted = await chrome.permissions.request({ origins: [config.origin + "/*"] });
      if (!granted) throw Error("permission");
    }
    if (action !== "disconnect") {
      KDUI.renderSyncSummary($("cloud-status"), { enabled: true, running: true });
      renderSyncProgress({ connecting: true });
    }
    let { status } = await sendMessage({ action: "historySync." + action, config }, 22000, { retries: 0 });
    if (action === "connect" && (!status.seeded || status.pending || status.more)) {
      cloudReader.publish(status);
      ({ status } = await sendMessage({ action: "historySync.run" }, 22000, { retries: 0 }));
    }
    cloudReader.publish(status);
    const summary = KDUI.syncSummary(status);
    showToast(summary.title, summary.state === "error" ? "error" : "success");
  } catch (error) {
    await loadCloudStatus();
    showToast(cloudError(error.message), "error");
  }
}

async function loadGist(generation) {
  const { config } = await sendMessage({ action: "gist.getConfig" });
  if (!isCurrentLoad(generation)) return;
  renderGistConfig(config);
}

function renderGistConfig(config) {
  setValue("gist-token", config.token);
  setValue("gist-id", config.gistId);
}

async function saveGist() {
  if ($("sync-provider").value !== "gist") return;
  const { config } = await sendMessage({
    action: "gist.setConfig",
    config: {
      token: headerSecretValue("gist-token"),
      gistId: ($("gist-id")?.value || "").trim(),
    },
  });
  renderGistConfig(config);
}

async function loadCreatorSummary(generation = settingsLoadGeneration) {
  const summaryResponse = await sendMessage({ action: "creators.getSummary" });
  if (!isCurrentLoad(generation)) return;
  const summary = summaryResponse.summary || {};
  const coomerDate = formatDate(summary["coomer.st"]?.updatedAt);
  const kemonoDate = formatDate(summary["kemono.cr"]?.updatedAt);
  $("creators-coomer-meta").textContent = coomerDate;
  $("creators-coomer-meta").dataset.tooltip = coomerDate;
  $("creators-kemono-meta").textContent = kemonoDate;
  $("creators-kemono-meta").dataset.tooltip = kemonoDate;
}

async function loadCreators(generation) {
  const [summaryResponse, enabledResponse] = await Promise.all([
    sendMessage({ action: "creators.getSummary" }),
    sendMessage({ action: "creators.ensureRuleState" }),
  ]);
  if (!isCurrentLoad(generation)) return;
  const summary = summaryResponse.summary || {};
  const coomerDate = formatDate(summary["coomer.st"]?.updatedAt);
  const kemonoDate = formatDate(summary["kemono.cr"]?.updatedAt);
  $("creators-coomer-meta").textContent = coomerDate;
  $("creators-coomer-meta").dataset.tooltip = coomerDate;
  $("creators-kemono-meta").textContent = kemonoDate;
  $("creators-kemono-meta").dataset.tooltip = kemonoDate;
  setValue("creators-enabled", !!enabledResponse.enabled);
}

async function saveCreators() {
  await sendMessage({
    action: "creators.setEnabled",
    enabled: !!$("creators-enabled")?.checked,
  });
}

async function loadAll() {
  const generation = ++settingsLoadGeneration;
  settingsLoaded = false;
  if (resolutionProbe) setResolutionProbe(null);
  setSaveAvailable(false);
  try {
    $("save-status").textContent = t("statusLoading");
    await Promise.all([
      loadBackend(generation),
      loadDownloadRules(generation),
      loadExternalLinkFilter(generation),
      loadWatch(generation),
      loadGist(generation),
      loadCloudStatus(),
      loadCreators(generation),
      loadLinkHandling(generation),
    ]);
    if (!isCurrentLoad(generation)) return false;
    settingsLoaded = true;
    setSaveAvailable(true);
    $("save-status").textContent = t("statusIdle");
    return true;
  } catch (err) {
    if (!isCurrentLoad(generation)) return false;
    console.error("[Settings] load failed", err);
    showToast(t("settingsLoadFailed"), "error");
    return false;
  }
}

async function saveAll() {
  if (!settingsLoaded || resolutionProbe) {
    showToast(t("statusLoading"), "error");
    return;
  }
  const saveBtn = $("save-settings");
  await withBusyButton(saveBtn, async () => {
    try {
      $("save-status").textContent = t("statusSaving");
      downloadRulesFormConfig();
      await saveBackend();
      const results = await Promise.allSettled([
        saveDownloadRules(),
        saveExternalLinkFilter(),
        saveWatch(),
        saveGist(),
        saveCreators(),
        saveLinkHandling(),
      ]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
      const downloadRulesResult = results[0].value;
      if (downloadRulesResult?.sync?.state === "failed") {
        showToast(`${t("settingsSavedTrueDownSyncFailed")} ${downloadRulesResult.sync.error}`, "error");
      } else {
        showToast(t("settingsSaved"));
      }
    } catch (err) {
      console.error("[Settings] save failed", err);
      showToast(err.message || t("settingsSaveFailed"), "error");
    }
  });
}

async function restoreDefaults(button) {
  const confirmed = await KDUI.confirmAction({
    title: t("restoreDefaultsAction"),
    message: t("restoreDefaultsConfirm"),
    confirmLabel: t("restoreDefaultsAction"),
    cancelLabel: t("cancelAction"),
    danger: true,
  });
  if (!confirmed) return;

  await withBusyButton(button, async () => {
    try {
      $("save-status").textContent = t("statusRestoring");
      await sendMessage({ action: "settings.restoreDefaults" });
      await loadAll();
      showToast(t("defaultsRestored"));
    } catch (err) {
      showToast(t("settingsRestoreFailed"), "error");
    }
  });
}

async function loadLinkHandling(generation) {
  const { config } = await sendMessage({ action: 'links.getConfig' });
  if (!isCurrentLoad(generation)) return;
  setValue('dm-links-mode', config.dmMode);
  setValue('links-skip-extracted', config.skipExtracted);
}

async function saveLinkHandling() {
  const { config } = await sendMessage({ action: 'links.setConfig', config: {
    dmMode: $('dm-links-mode').value, skipExtracted: $('links-skip-extracted').checked,
  } });
  setValue('dm-links-mode', config.dmMode);
  setValue('links-skip-extracted', config.skipExtracted);
}

async function editLinkHistory(button, remove) {
  const input = $('link-history-input');
  const original = input.value;
  const links = original.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (!links.length) return;
  await withBusyButton(button, async () => {
    try {
      const result = await sendMessage({ action: 'links.markExtracted', links, remove });
      showToast(t('linkHistoryUpdated', String(result.count)));
      if (input.value === original && result.count === new Set(links).size) input.value = '';
    } catch (error) { showToast(error.message, 'error'); }
  });
}

async function updateCreatorCache(host, labelId) {
  const btn = host === "coomer.st" ? $("creators-update-coomer") : $("creators-update-kemono");
  await withBusyButton(btn, async () => {
    try {
      await sendMessage(
        { action: "creators.updateCache", host, requestId: createSettingsRequestId() },
        5000,
        { retries: 0, retryDelay: 0 }
      );
      $(labelId).textContent = t("statusUpdating");
      showToast(t("cacheRefreshStarted"));
      setTimeout(() => {
        loadCreatorSummary().catch(() => {});
      }, 1200);
    } catch (err) {
      showToast(KDUI.actionError(err, "creatorRefreshFailed"), "error");
    }
  });
}

function setResolutionProbe(probe) {
  resolutionProbe = probe;
  updateBackendVisibility();
  KDUI.setBusyState($("backend-auto-resolve"), Boolean(probe), { manageDisabled: false });
  $("resolve-probe-status").textContent = probe ? t("autoResolveChecking") : "";
  setSaveAvailable(settingsLoaded && !probe);
}

function invalidateProbe() {
  $("backend-auto-resolve").checked = false;
  setResolutionProbe(null);
}

async function checkResolution() {
  const control = $("backend-auto-resolve");
  if (!control.checked || resolutionProbe) return;
  const probe = {};
  control.checked = false;
  setResolutionProbe(probe);
  try {
    await sendMessage({ action: "backend.probeAutoResolve", config: backendFormConfig() }, 10000, { retries: 0 });
    if (resolutionProbe === probe) control.checked = true;
  } catch (error) {
    if (resolutionProbe === probe) showToast(error.message, "error");
  } finally {
    if (resolutionProbe === probe) setResolutionProbe(null);
  }
}

function bindEvents() {
  for (const type of ["abdm", "gopeed"]) {
    $("backend-type-" + type).addEventListener("click", () => {
      if (backendType === type) return;
      setBackendType(type);
      invalidateProbe();
    });
  }
  $('link-history-mark')?.addEventListener('click', event => editLinkHistory(event.currentTarget, false));
  $('link-history-remove')?.addEventListener('click', event => editLinkHistory(event.currentTarget, true));
  for (const id of ["backend-host", "backend-port", "backend-protocol", "backend-api-key", "backend-enabled"]) {
    $(id)?.addEventListener("input", invalidateProbe);
  }
  $("backend-auto-resolve")?.addEventListener("change", checkResolution);
  $("download-filter-mode")?.addEventListener("change", () => {
    if ($("download-filter-mode").value === "custom" && downloadFilterConfig?.excludedExtensions === null && !downloadFilterCustomEdited) {
      $("download-filter-extensions").value = (downloadFilterConfig.projectExtensions || []).join(", ");
      downloadFilterCustomEdited = true;
    }
    updateDownloadFilterVisibility();
  });
  $("download-filter-extensions")?.addEventListener("input", () => { downloadFilterCustomEdited = true; });
  $("download-filter-sync-truedown")?.addEventListener("change", updateDownloadFilterVisibility);
  $("download-filter-sync-now")?.addEventListener("click", event => withBusyButton(event.currentTarget, syncDownloadRulesNow));
  $("external-link-filter-mode")?.addEventListener("change", updateExternalLinkFilterVisibility);
  $("save-settings")?.addEventListener("click", saveAll);
  $("reload-settings")?.addEventListener("click", (event) => withBusyButton(event.currentTarget, loadAll));
  $("restore-defaults")?.addEventListener("click", (event) => restoreDefaults(event.currentTarget));
  $("watch-mode-batch")?.addEventListener("click", () => setWatchMode("batch"));
  $("watch-mode-all")?.addEventListener("click", () => setWatchMode("all"));
  $("watch-check")?.addEventListener("click", (event) => {
    withBusyButton(event.currentTarget, async () => {
      try {
        await saveWatch();
        await sendMessage(
          { action: "watch.forceCheck" },
          7000,
          { retries: 0, retryDelay: 0 }
        );
        showToast(t("watchCheckStarted"));
      } catch (err) {
        showToast(KDUI.actionError(err, "watchCheckFailed"), "error");
      }
    });
  });
  $("watch-export")?.addEventListener("click", (event) => {
    withBusyButton(event.currentTarget, async () => {
      try {
        await exportWatchList();
        showToast(t("watchExported"));
      } catch (err) {
        showToast(KDUI.actionError(err, "watchExportFailed"), "error");
      }
    });
  });
  $("watch-import")?.addEventListener("click", () => $("watch-import-file")?.click());
  $("watch-import-file")?.addEventListener("change", async (event) => {
    try {
      const imported = await withSettingsOperation($('watch-import'), () => importWatchList(event.target.files?.[0]));
      if (imported) showToast(t("watchImported"));
    } catch (err) {
      showToast(KDUI.actionError(err, "watchImportFailed"), "error");
    } finally {
      event.target.value = "";
    }
  });
  $("creators-update-coomer")?.addEventListener("click", () =>
    updateCreatorCache("coomer.st", "creators-coomer-meta")
  );
  $("creators-update-kemono")?.addEventListener("click", () =>
    updateCreatorCache("kemono.cr", "creators-kemono-meta")
  );
  if (document.documentElement.lang.startsWith("zh")) {
    $("relay-setup").href = "https://github.com/truewayd/KDownloader/blob/main/README.zh-CN.md#relay";
  }
  $("sync-provider").addEventListener("change", () => withSettingsOperation(null, selectSyncProvider));
  for (const mode of ["manual", "code"]) {
    $("relay-use-" + mode).addEventListener("click", () => {
      if (relayEntry === mode) return;
      clearRelayCode();
      $("cloud-token").value = "";
      $("cloud-key").value = "";
      relayEntry = mode;
      renderRelayEntry(false);
      $(mode === "manual" ? "cloud-origin" : "relay-code").focus();
    });
  }
  $("relay-code").addEventListener("input", previewRelayCode);
  $("relay-copy-code").addEventListener("click", event => withBusyButton(event.currentTarget, copyRelayCode));
  chrome.runtime.onMessage.addListener(message => {
    if (message.action === "historySyncChanged") loadCloudStatus();
  });
  for (const action of ["connect", "run", "disconnect"]) {
    $("cloud-" + action)?.addEventListener("click", event => {
      withBusyButton(event.currentTarget, () => cloudAction(action)).finally(() => {
        KDUI.setBusyState($("cloud-run"), cloudRunning);
      });
    });
  }
  $("gist-upload")?.addEventListener("click", (event) => {
    withBusyButton(event.currentTarget, async () => {
      try {
        await saveGist();
        const { result } = await sendMessage({ action: "gist.upload" }, 150000, { retries: 0 });
        setValue("gist-id", result.gistId);
        showToast(t("gistUploaded"));
      } catch (err) {
        showToast(KDUI.actionError(err, "gistUploadFailed"), "error");
      }
    });
  });
  $("gist-save")?.addEventListener("click", (event) => {
    withBusyButton(event.currentTarget, async () => {
      try {
        await saveGist();
        showToast(t("gistConfigSaved"));
      } catch (err) {
        showToast(KDUI.actionError(err, "gistSaveFailed"), "error");
      }
    });
  });
  $("gist-download")?.addEventListener("click", (event) => {
    withBusyButton(event.currentTarget, async () => {
      try {
        await saveGist();
        const { result } = await sendMessage({ action: "gist.download" }, 150000, { retries: 0 });
        showToast(t("historyMerged", [String(result.summary.added), String(result.summary.skipped)]));
      } catch (err) {
        showToast(KDUI.actionError(err, "gistDownloadFailed"), "error");
      }
    });
  });
  $("clear-history")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const confirmed = await KDUI.confirmAction({
      title: t("clearLocalHistoryTitle"),
      message: t("clearHistoryConfirm"),
      confirmLabel: t("clearHistoryAction"),
      cancelLabel: t("cancelAction"),
      danger: true,
    });
    if (!confirmed) return;
    await withBusyButton(button, async () => {
      try {
        await sendMessage({ action: "db.clear" });
        await loadCloudStatus();
        showToast(t("historyCleared"));
      } catch (err) {
        showToast(t("historyClearFailed"), "error");
      }
    });
  });
}

bindEvents();
withSettingsOperation(null, loadAll);
