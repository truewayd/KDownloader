const SETTINGS_PAGES = ["general", "files", "application", "engine", "experimental", "logs", "about"];
const SETTINGS_PAGE_ALIASES = { network: "general", groups: "files", security: "application", modules: "engine", advanced: "engine" };
const EDITABLE_SETTINGS_PAGES = new Set(["general", "files", "engine", "experimental"]);
const settingsLoads = new Map();
const settingsReady = new Set();
const settingsRendered = new Set();
const settingsMessages = new Map();
const settingsDirtyControls = new Map();
const settingReadVersions = new Map();
let systemUpdateTimer = 0, updatePreferenceSaving = false, restartingForUpdate = false;
let restartConfirmationPending = false;
let systemUpdateDisposed = false, systemUpdateFailures = 0;
let moduleUpdateState = null;
const updateOperationsPending = new Map();
function stopSystemUpdateRefresh() { clearTimeout(systemUpdateTimer); }
function scheduleSystemUpdateRefresh(immediate = false) {
  stopSystemUpdateRefresh();
  const sidebar = ["main", "browser"].includes(nativeWindowRole);
  if (systemUpdateDisposed || document.hidden || (!sidebar && (currentPage !== "settings" || !["engine", "about"].includes(currentSettingsPage)))) return;
  const epoch = routeEpoch;
  systemUpdateTimer = setTimeout(async () => {
    try {
      if (!updatePreferenceSaving && epoch === routeEpoch) {
        const reads = [loadSystemUpdateState()];
        if (sidebar || currentSettingsPage === "engine" || moduleUpdatePending) reads.push(refreshModuleUpdateState());
        if (sidebar) reads.push(refreshWorkspaceLimit());
        await Promise.all(reads);
      }
    }
    catch {
      if (!systemUpdateDisposed && !document.hidden && epoch === routeEpoch) {
        systemUpdateFailures++; workspaceUpdateReadFailed = true; renderWorkspaceNotice();
      }
    }
    finally { if (epoch === routeEpoch) scheduleSystemUpdateRefresh(); }
  }, immediate === true ? 0 : systemUpdateFailures ? Math.min(30000, 3000 * 2 ** Math.min(systemUpdateFailures, 4)) : systemUpdateState?.busy || moduleUpdateState?.running ? 1500 : 5000);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { invalidateSettingRead("engine"); invalidateSettingRead("module-update"); }
  scheduleSystemUpdateRefresh(true);
});
window.addEventListener("pagehide", () => { systemUpdateDisposed = true; stopSystemUpdateRefresh(); invalidateSettingRead("engine"); invalidateSettingRead("module-update"); });
window.addEventListener("pageshow", () => { systemUpdateDisposed = false; scheduleSystemUpdateRefresh(true); });
const settingReadRequests = new Map();
const settingSnapshotsKnown = new Set();
const pendingResolverModuleActions = new Set();
let startupSettings = null;
let traySettings = null, traySaving = false;
let taskDefaultsRevision = 0;
let taskDefaultsLoad = null;
let dropboxCustomSuffixes = null;
let collectionLayout = "module";

function invalidateSettingRead(key) {
  const revision = (settingReadVersions.get(key) || 0) + 1;
  settingReadVersions.set(key, revision);
  return revision;
}

async function readSettingSnapshot(key, url, apply) {
  const pending = settingReadRequests.get(key);
  if (pending && pending.revision === settingReadVersions.get(key)) return pending.promise;
  const revision = invalidateSettingRead(key);
  const promise = (async () => {
    try {
      let value;
      try { value = await requestJSON(url); }
      catch (error) {
        if (settingReadVersions.get(key) === revision) throw error;
        return;
      }
      if (settingReadVersions.get(key) !== revision) return;
      apply(value);
      settingSnapshotsKnown.add(key);
    } finally {
      if (settingReadRequests.get(key)?.revision === revision) settingReadRequests.delete(key);
    }
  })();
  settingReadRequests.set(key, { revision, promise });
  return promise;
}

function markSettingsDraft(event) {
  if (event?.target?.closest("[data-settings-independent]")) return;
  if (!EDITABLE_SETTINGS_PAGES.has(currentSettingsPage)) return;
  if (event?.target?.matches("input, textarea, select")) {
    if (!settingsDirtyControls.has(currentSettingsPage)) settingsDirtyControls.set(currentSettingsPage, new Set());
    settingsDirtyControls.get(currentSettingsPage).add(event.target);
  }
  settingsMessages.set(currentSettingsPage, "");
  els.settingsSaveStatus.textContent = settingsMessages.get(currentSettingsPage);
}

function settingsPanels(page = currentSettingsPage) {
  return [...document.querySelectorAll(`[data-settings-page="${page}"]`)];
}

function renderSettingsCategory(page, settings = downloadSettings, rules = downloadRules, runtime = runtimeSettings) {
  renderDownloadSettings(settings, rules, runtime, page);
}

async function loadSettingsPage() {
  const page = currentSettingsPage;
  const epoch = routeEpoch;
  if (page === "general") scheduleLANRefresh(true);
  const content = document.querySelector(".settings-content");
  if (content.dataset.category !== page) {
    content.dataset.category = page;
    content.scrollTop = 0;
  }
  document.querySelectorAll("[data-settings-page]").forEach((panel) => {
    panel.hidden = panel.dataset.settingsPage !== page;
  });
  const firstRead = !settingsRendered.has(page);
  content.dataset.firstRead = String(firstRead);
  KDComponents.setPageLoading(content, firstRead);
  document.querySelectorAll("[data-settings-link]").forEach((link) => {
    if (link.dataset.settingsLink === page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  document.getElementById("settings-category-title").textContent = document.querySelector(`[data-settings-link="${page}"] span`)?.textContent || "设置";
  els.settingsResetBtn.hidden = page === "logs";
  els.settingsSaveStatus.textContent = settingsMessages.get(page) || "";
  if (page === "logs") { loadApplicationLog(); }
  if (page === "about" && settingsReady.has(page)) { loadAbout(); }
  if (["engine", "about"].includes(page)) scheduleSystemUpdateRefresh();
  if (settingsReady.has(page)) {
    if (page === "files" && fileGroupsNeedsSync) scheduleFileGroupsSync();
    initializeSettingsCategory(page);
    KDComponents.setPageLoading(content, false);
    els.settingsLoadStatus.textContent = "";
    els.settingsResetBtn.disabled = false;
    if (page === "files") focusFileGroupRoute();
    return;
  }
  els.settingsResetBtn.disabled = true;
  settingsPanels(page).forEach((panel) => { panel.inert = page !== "logs"; });
  els.settingsLoadStatus.textContent = ["logs", "about"].includes(page) ? "" : "正在读取本页设置…";
  els.settingsLoadStatus.dataset.error = "false";
  try {
    if (!settingsLoads.has(page)) {
      const loaders = {
        logs: () => {},
        about: () => loadAbout(true),
        general: () => Promise.all([loadServerTaskDefaults(), loadServerRuntimeSettings()]),
        files: () => Promise.all([loadServerTaskDefaults(), loadFileGroupsEditor()]),
        application: () => Promise.all([loadStartupSettings(), loadTraySettings(), loadStorageLocation(), loadAuthSettings()]),
        engine: () => Promise.all([loadServerTaskDefaults(), loadServerRuntimeSettings(), loadServerDownloadRules(), loadCollectionLayout(), loadFileGroupDefinitions(), loadSystemUpdateState(), loadTrackerResearchSettings(), loadResolverModules()]),
        experimental: loadTrackerResearchSettings,
      };
      settingsLoads.set(page, Promise.resolve().then(() => loaders[page]?.()).finally(() => settingsLoads.delete(page)));
    }
    await settingsLoads.get(page);
    cancelReadRetry(`settings:${page}`);
    settingsReady.add(page);
    if (epoch !== routeEpoch || currentPage !== "settings" || currentSettingsPage !== page) return;
    initializeSettingsCategory(page);
    KDComponents.setPageLoading(content, false);

    els.settingsLoadStatus.textContent = "";
    els.settingsResetBtn.disabled = false;
  } catch (error) {
    if (epoch !== routeEpoch || currentPage !== "settings" || currentSettingsPage !== page) return;
    els.settingsLoadStatus.textContent = `读取失败，正在自动重试：${error.message}`;
    els.settingsLoadStatus.dataset.error = "true";
    scheduleReadRetry(`settings:${page}`, loadSettingsPage, () => epoch === routeEpoch && currentPage === "settings" && currentSettingsPage === page);
  } finally {
    // A category becomes editable only after its own read has succeeded.
    settingsPanels(page).forEach((panel) => { panel.inert = !settingsReady.has(page); });
    if (epoch === routeEpoch && page === "files") focusFileGroupRoute();
  }
}

function initializeSettingsCategory(page) {
  if (settingsRendered.has(page)) return;
  renderSettingsCategory(page);
  if (page === "experimental") renderTrackerResearchSettings();
  if (page === "engine") renderBitTorrentIdentity();
  settingsRendered.add(page);
}

async function loadStartupSettings() {
  await readSettingSnapshot("startup", "/settings/startup", (value) => {
    startupSettings = value;
    renderStartupSettings();
  });
}

function renderTraySettings() {
  const single = document.getElementById("tray-single"), double = document.getElementById("tray-double");
  single.value = traySettings?.singleClick || "menu";
  double.value = traySettings?.doubleClick || "none";
  single.disabled = traySaving || traySettings?.singleSupported !== true;
  double.disabled = traySaving || traySettings?.doubleSupported !== true;
  single.querySelector('[value="menu"]').hidden = traySettings?.doubleSupported === true;
  document.getElementById("tray-single-field").hidden = traySettings?.singleSupported !== true;
  document.getElementById("tray-double-field").hidden = traySettings?.doubleSupported !== true;
  document.getElementById("tray-support").textContent = traySettings?.doubleSupported
    ? "右键打开菜单；双击优先于单击。"
    : traySettings?.singleSupported ? "右键打开菜单，不支持双击。"
      : "此平台仅支持系统托盘菜单。";
}

async function loadTraySettings() {
  if (!window.__TAURI__?.core?.invoke) {
    traySettings = { singleSupported: false, doubleSupported: false };
  } else {
    traySettings = await invokeNative("tray_settings", { preferences: null });
    if (!traySettings || typeof traySettings.singleSupported !== "boolean" || typeof traySettings.doubleSupported !== "boolean") throw new Error("托盘设置响应无效");
  }
  renderTraySettings();
}

async function saveTraySettings() {
  if (traySaving || !traySettings?.singleSupported) return;
  const single = document.getElementById("tray-single"), double = document.getElementById("tray-double");
  const preferences = { singleClick: single.value, doubleClick: traySettings.doubleSupported ? double.value : "none" };
  const focused = document.activeElement;
  traySaving = true;
  single.disabled = double.disabled = true;
  try {
    traySettings = await invokeNative("tray_settings", { preferences });
    document.getElementById("tray-status").textContent = "托盘设置已保存并生效。";
    document.getElementById("tray-status").dataset.error = "false";
  } catch (error) {
    document.getElementById("tray-status").textContent = `保存失败：${error.message}`;
    document.getElementById("tray-status").dataset.error = "true";
    showToast(`保存托盘设置失败：${error.message}`, "error");
  } finally {
    traySaving = false;
    renderTraySettings();
    if (currentPage === "settings" && currentSettingsPage === "application") focused?.focus({ preventScroll: true });
  }
}

async function loadStorageLocation() {
  const element = document.getElementById("storage-location");
  try {
    const location = await requestJSON("/system/storage");
    element.replaceChildren();
    const root = document.createElement("p");
    root.textContent = `数据目录：${location.dataDirectory}`;
    element.append(root);
    if (location.paths) {
      const details = document.createElement("dl");
      details.className = "storage-locations";
      for (const [key,label] of [["config","配置"],["data","任务数据"],["state","恢复状态"],["logs","日志"],["cache","缓存"]]) {
        const term = document.createElement("dt"), path = document.createElement("dd");
        term.textContent = label; path.textContent = location.paths[key]; details.append(term,path);
      }
      element.append(details);
    }
  } catch (error) {
    element.textContent = `读取数据目录失败：${error.message}`;
    throw error;
  }
}

function renderStartupSettings() {
  const state = startupSettings;
  els.startupEnabled.checked = state?.enabled === true;
  els.startupEnabled.disabled = state?.supported !== true;
  const status = !state ? "尚未读取启动设置。" : !state.supported
    ? "此实例不支持内置开机启动。"
    : "";
  els.startupStatus.textContent = `${status}${stringValue(state?.reason)}`;
  els.startupStatus.dataset.error = "false";
  els.startupStatus.hidden = !els.startupStatus.textContent;
}

async function updateStartupSettings() {
  if (els.startupEnabled.disabled) return;
  const restoreFocus = document.activeElement === els.startupEnabled;
  const enabled = els.startupEnabled.checked;
  KDComponents.setBusyState(els.startupEnabled, true);
  try {
    invalidateSettingRead("startup");
    startupSettings = await requestJSON("/settings/startup", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled }),
    });
    invalidateSettingRead("startup");
    renderStartupSettings();
    const applied = startupSettings.enabled === true;
    if (applied === enabled) showToast(applied ? "已开启开机自动启动。" : "已关闭开机自动启动。");
    else showToast(stringValue(startupSettings.reason) || "启动状态未按请求更改，请检查系统启动项设置。", "error");
  } catch (error) {
    renderStartupSettings();
    els.startupStatus.textContent = `保存启动设置失败：${error.message}`;
    els.startupStatus.dataset.error = "true";
    els.startupStatus.hidden = false;
    showToast(els.startupStatus.textContent, "error");
  } finally {
    KDComponents.setBusyState(els.startupEnabled, false);
    els.startupEnabled.disabled = startupSettings?.supported !== true;
    if (restoreFocus && currentPage === "settings" && currentSettingsPage === "application") els.startupEnabled.focus({ preventScroll: true });

  }
}

async function saveDownloadSettings(event) {
  event.preventDefault();
  const page = currentSettingsPage;
  if (els.settingsForm.inert || !settingsReady.has(page) || !EDITABLE_SETTINGS_PAGES.has(page)) return;
  for (const panel of settingsPanels(page)) {
    if (panel.hasAttribute("data-settings-independent")) continue;
    const invalid = [...panel.querySelectorAll("input, textarea, select")].find((input) => !input.disabled && !input.checkValidity());
    if (invalid) {
      const group = invalid.closest("details");
      if (group) group.open = true;
      invalid.reportValidity(); return;
    }
  }
  const previousFocus = document.activeElement;
  const edits = [...(settingsDirtyControls.get(page) || [])].map(control => ({ control, value: control.value, checked: control.checked }));
  els.settingsForm.inert = true;
  let serverSaved = false;
  try {
    const defaultsRevision = taskDefaultsRevision;
    const next = { ...downloadSettings };
    if (page === "general") {
      parseHeaders(els.cfgHeaders.value);
      Object.assign(next, {
        maxTries: optionalInt("cfgTries") || 5, retryWait: optionalInt("cfgWait") || 3,
        proxy: els.cfgProxy.value.trim(), proxyMode: els.cfgProxyMode.value, userAgent: els.cfgUserAgent.value.trim(),
        referer: els.cfgReferer.value.trim(), headers: els.cfgHeaders.value.trim(),
        useHead: els.cfgUseHead.checked,
      });
      next.connections = optionalInt("cfgConns") || DEFAULT_DOWNLOAD_SETTINGS.connections;
      next.speed = Number(els.cfgSpeed.value || 0);
      next.speedUnit = Number(els.cfgSpeedUnit.value);
      validateSettingsSpeed(next.speed, next.speedUnit);
      const speed = Number(els.cfgGlobalSpeed.value || 0);
      const unit = Number(els.cfgGlobalSpeedUnit.value);
      validateSettingsSpeed(speed, unit);
      invalidateSettingRead("runtime");
      runtimeSettings = normalizeServerRuntimeSettings(await requestJSON("/settings/runtime", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ concurrentDownloads: optionalInt("cfgTaskConcurrency") || 3, globalDownloadLimitBps: Math.round(speed * unit) }),
      }));
      invalidateSettingRead("runtime");
      serverSaved = true;
      const normalizedSpeed = displaySpeed(runtimeSettings.globalDownloadLimitBps);
      els.cfgTaskConcurrency.value = runtimeSettings.concurrentDownloads;
      els.cfgGlobalSpeed.value = normalizedSpeed.value || "";
      els.cfgGlobalSpeedUnit.value = String(normalizedSpeed.unit);
      renderQueueCapacity();
    } else if (page === "files") {
      Object.assign(next, { folder: els.cfgFolder.value.trim(), allocation: els.cfgAllocation.value, checkIntegrity: els.cfgCheckIntegrity.checked, remoteTime: els.cfgRemoteTime.checked });
    } else if (page === "engine") {
      next.extra = els.cfgExtra.value.trim();
      const btIdentity = {
        btUserAgent: els.cfgBtUserAgent.value.trim(),
        btPeerIdPrefix: els.cfgBtPeerIdPrefix.value.trim(),
      };
      invalidateSettingRead("rules");
      downloadRules = normalizeServerDownloadRules(await requestJSON("/settings/download-rules", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: els.cfgFilterMode.value !== "off", filterMode: els.cfgFilterMode.value,
          dropboxMode: els.cfgDropboxMode.value,
          megaMode: els.cfgMegaMode.value,
          excludedExtensions: readDropboxCustomSuffixes(),
        }),
      }));
      invalidateSettingRead("rules");
      serverSaved = true;
      renderDropboxFilter(downloadRules);
      invalidateSettingRead("runtime");
      runtimeSettings = normalizeServerRuntimeSettings(await requestJSON("/settings/runtime", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(btIdentity),
      }));
      invalidateSettingRead("runtime");
    } else if (page === "experimental") {
      const settings = readTrackerResearchForm();
      let acknowledgedRisk = false;
      if (settings.enabled && !trackerResearchSettings.enabled) {
        acknowledgedRisk = await confirmAction({
          eyebrow: "仅供研究", title: "确认启用 Tracker 流量研究",
          message: "此功能仅限在你控制的 tracker 或测试环境中研究流量，不得用于欺骗、滥用或违反服务条款。继续即表示你理解并自行承担全部后果。",
          confirmLabel: "我理解，启用研究模块", danger: true,
        });
        if (!acknowledgedRisk) { renderTrackerResearchSettings(); return; }
      }
      invalidateSettingRead("tracker");
      trackerResearchSettings = normalizeTrackerResearchSettings(await requestJSON("/settings/tracker-research", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...settings, acknowledgedRisk }),
      }));
      invalidateSettingRead("tracker");
      serverSaved = true;
    }
    if (page !== "experimental") {
      try {
        const saved = await requestJSON("/settings/task-defaults", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision: defaultsRevision, values: next }),
        });
        applyTaskDefaults(saved);
      } catch (error) {
        if (error.status === 409) {
          await loadServerTaskDefaults();
          renderSettingsCategory(page);
          for (const { control, value, checked } of edits) { control.value = value; if (control.type === "checkbox") control.checked = checked; }
          throw new Error("其他窗口已修改默认值，已读取最新设置；本页输入保留，继续编辑后自动保存。");
        }
        throw error;
      }
    }
    settingsDirtyControls.delete(page);
    settingsMessages.set(page, "");
    if (currentPage === "settings" && currentSettingsPage === page) {
      renderSettingsCategory(page);
      if (page === "experimental") renderTrackerResearchSettings();
      els.settingsSaveStatus.textContent = settingsMessages.get(page);
    }

  } catch (error) {
    const message = `${serverSaved ? "运行或规则设置已保存，本页未全部保存" : "本页设置未保存"}：${error.message}`;
    settingsMessages.set(page, message);
    if (currentPage === "settings" && currentSettingsPage === page) els.settingsSaveStatus.textContent = message;
    showToast(message, "error");
  } finally {
    els.settingsForm.inert = false;
    if (previousFocus?.isConnected && currentPage === "settings" && currentSettingsPage === page) previousFocus.focus({ preventScroll: true });
  }
}

function validateSettingsSpeed(speed, unit) {
  const bytes = Math.round(speed * unit);
  if (!Number.isFinite(speed) || speed < 0 || !Number.isSafeInteger(bytes) || bytes > MAX_SPEED_BPS) throw new Error("限速数值过大");
}

async function resetDownloadSettings() {
  const page = currentSettingsPage;
  if (!settingsReady.has(page) || page === "logs" || els.settingsForm.inert) return;
  if (traySaving || updatePreferenceSaving || pendingResolverModuleActions.size || els.settingsForm.querySelector('[aria-busy="true"]')) {
    showToast("请等待当前修改完成后再恢复默认。", "error"); return;
  }
  const epoch = routeEpoch;
  const descriptions = {
    files: "恢复默认保存目录、文件写入与校验选项，并立即保存。自定义文件分组和已有下载文件保持不变。",
    application: "关闭开机启动和可编辑的 API Key 认证，恢复本平台的托盘点击行为。数据目录和下载文件保持不变。",
    engine: "恢复稳定下载内核与默认 BT 身份，清空高级参数，开启已安装 NEXT 的自动更新，并启用解析模块。Dropbox 恢复压缩包下载与默认过滤；文件分组、安装包和模块版本保持不变。",
    about: "恢复 TrueDown 自动更新为开启状态。",
  };
  const confirmed = await confirmAction({ title: "恢复默认设置？", message: descriptions[page] || "将本分类的设置恢复为默认值，并立即保存。", confirmLabel: "恢复默认", danger: true });
  if (!confirmed || epoch !== routeEpoch || page !== currentSettingsPage || els.settingsForm.inert) return;
  if (page === "engine" || !EDITABLE_SETTINGS_PAGES.has(page)) { await resetImmediateSettings(page); return; }
  renderSettingsCategory(page, DEFAULT_DOWNLOAD_SETTINGS, DEFAULT_DOWNLOAD_RULES, DEFAULT_RUNTIME_SETTINGS);
  if (page === "experimental") renderTrackerResearchSettings({
    ...trackerResearchSettings, ...DEFAULT_TRACKER_RESEARCH_SETTINGS,
    engine: trackerResearchSettings.engine, engineVersion: trackerResearchSettings.engineVersion,
    supportKnown: trackerResearchSettings.supportKnown, supported: trackerResearchSettings.supported,
  });
  settingsDirtyControls.set(page, new Set(settingsPanels(page).filter(panel => !panel.hasAttribute("data-settings-independent")).flatMap(panel => [...panel.querySelectorAll("input, textarea, select")])));
  await saveDownloadSettings({ preventDefault() {} });
}

async function resetImmediateSettings(page) {
  const defaultsRevision = page === "engine" ? taskDefaultsRevision : null;
  const nextDefaults = page === "engine" ? { ...downloadSettings, extra: DEFAULT_DOWNLOAD_SETTINGS.extra } : null;
  const post = (path, value) => requestJSON(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  els.settingsForm.inert = true;
  updatePreferenceSaving = true;
  try {
    if (page === "application") {
      invalidateSettingRead("startup");
      invalidateSettingRead("auth");
      if (startupSettings?.supported) {
        startupSettings = await post("/settings/startup", { enabled: false });
        renderStartupSettings();
      }
      if (!tokenAuthManaged) applyAuthSettings(await post("/auth/settings", { enabled: false }));
      if (traySettings?.singleSupported) {
        traySettings = await invokeNative("tray_settings", { preferences: { singleClick: traySettings.doubleSupported ? "main" : "menu", doubleClick: traySettings.doubleSupported ? "newTask" : "none" } });
        renderTraySettings();
      }
    } else {
      invalidateSettingRead("engine");
      systemUpdateState = normalizeSystemUpdateState(await post("/settings/updates", page === "about" ? { autoUpdateTrueDown: true } : { autoUpdateNext: true }));
      renderSystemUpdateState();
      if (page === "engine") {
        invalidateSettingRead("runtime");
        runtimeSettings = normalizeServerRuntimeSettings(await post("/settings/runtime", {
          btUserAgent: DEFAULT_RUNTIME_SETTINGS.btUserAgent, btPeerIdPrefix: DEFAULT_RUNTIME_SETTINGS.btPeerIdPrefix,
        }));
        invalidateSettingRead("runtime");
        invalidateSettingRead("rules");
        downloadRules = normalizeServerDownloadRules(await post("/settings/download-rules", DEFAULT_DOWNLOAD_RULES));
        invalidateSettingRead("rules");
        await saveCollectionLayout("module");
        applyTaskDefaults(await post("/settings/task-defaults", { revision: defaultsRevision, values: nextDefaults }));
        settingsDirtyControls.delete(page);
        renderSettingsCategory(page);
        invalidateSettingRead("modules");
        for (const module of resolverModules) {
          if (!module.installed) replaceResolverModule(await post("/modules", { id: module.id, installed: true }));
        }
        renderResolverModules();
        systemUpdateState = normalizeSystemUpdateState(await post("/system/engine/select", { engine: "stable" }));
        if (systemUpdateState.busy === "engine-switch") systemUpdateState = await waitForEngineTransition();
        renderSystemUpdateState();
        if (systemUpdateState.engine.active !== "stable") throw new Error(systemUpdateState.engine.error || "稳定内核切换未完成");
      }
    }
    settingsMessages.delete(page);
    if (currentSettingsPage === page) els.settingsSaveStatus.textContent = "";
  } catch (error) {
    const message = `恢复默认未全部完成，已应用的设置会保留：${error.message}`;
    settingsMessages.set(page, message);
    if (currentSettingsPage === page) els.settingsSaveStatus.textContent = message;
    showToast(message, "error");
  } finally {
    for (const key of ["startup", "auth", "engine", "modules"]) invalidateSettingRead(key);
    updatePreferenceSaving = false;
    els.settingsForm.inert = false;
  }
}

function applyTaskDefaults(state) {
  if (!Number.isSafeInteger(state?.revision) || state.revision < 0 || !state.values || typeof state.values !== "object") {
    throw new Error("服务端返回了无效的下载默认值");
  }
  if (state.revision < taskDefaultsRevision) return;
  taskDefaultsRevision = state.revision;
  downloadSettings = { ...DEFAULT_DOWNLOAD_SETTINGS, ...state.values };
}

async function loadServerTaskDefaults() {
  if (taskDefaultsLoad) return taskDefaultsLoad;
  taskDefaultsLoad = (async () => {
    let state = await requestJSON("/settings/task-defaults");
    let legacy = null;
    try { legacy = localStorage.getItem(DOWNLOAD_DEFAULTS_KEY); } catch { /* Storage may be unavailable. */ }
    if (state.revision === 0 && legacy) {
      try {
        state = await requestJSON("/settings/task-defaults", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ revision: 0, values: loadDownloadSettings() }),
        });
      } catch (error) {
        if (error.status !== 409) throw error;
        state = await requestJSON("/settings/task-defaults");
      }
    }
    applyTaskDefaults(state);
    // Keep legacy preferences on a failed import. Clear only after a successful
    // server read/import so another browser cannot overwrite this profile.
    if (legacy && state.revision > 0) {
      try { localStorage.removeItem(DOWNLOAD_DEFAULTS_KEY); } catch { /* Server state is authoritative. */ }
    }
  })().finally(() => { taskDefaultsLoad = null; });
  return taskDefaultsLoad;
}

function loadDownloadSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(DOWNLOAD_DEFAULTS_KEY) || "null");
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return { ...DEFAULT_DOWNLOAD_SETTINGS };
    return {
      ...DEFAULT_DOWNLOAD_SETTINGS,
      folder: stringValue(stored.folder),
      connections: boundedInt(stored.connections, 1, 64, DEFAULT_DOWNLOAD_SETTINGS.connections),
      speed: boundedNumber(stored.speed, 0, 1 << 30, DEFAULT_DOWNLOAD_SETTINGS.speed),
      speedUnit: [1024, 1048576, 1073741824].includes(Number(stored.speedUnit))
        ? Number(stored.speedUnit) : DEFAULT_DOWNLOAD_SETTINGS.speedUnit,
      maxTries: boundedInt(stored.maxTries, 1, 100, DEFAULT_DOWNLOAD_SETTINGS.maxTries),
      retryWait: boundedInt(stored.retryWait, 1, 3600, DEFAULT_DOWNLOAD_SETTINGS.retryWait),
      proxy: stringValue(stored.proxy),
      proxyMode: ["system", "custom", "none"].includes(stored.proxyMode) ? stored.proxyMode : (stored.proxy ? "custom" : "system"),
      userAgent: stringValue(stored.userAgent),
      referer: stringValue(stored.referer),
      headers: stringValue(stored.headers),
      allocation: ["none", "prealloc", "trunc", "falloc"].includes(stored.allocation)
        ? stored.allocation : DEFAULT_DOWNLOAD_SETTINGS.allocation,
      checkIntegrity: stored.checkIntegrity === true,
      remoteTime: stored.remoteTime !== false,
      extra: stringValue(stored.extra),
    };
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS };
  }
}

function renderProxyMode() {
  document.getElementById("cfg-proxy-field").hidden = els.cfgProxyMode.value !== "custom";
  els.cfgProxy.required = els.cfgProxyMode.value === "custom";
}

function renderQueueCapacity() {
  const chart = document.getElementById("queue-capacity");
  const count = Number(els.cfgTaskConcurrency.value || 3);
  const speed = Math.round(Number(els.cfgGlobalSpeed.value) * Number(els.cfgGlobalSpeedUnit.value));
  chart.hidden = !Number.isInteger(count) || count < 1 || count > 64 || !Number.isSafeInteger(speed) || speed < 0;
  if (chart.hidden) return;
  const track = chart.querySelector(".capacity-track");
  if (track.childElementCount !== count) {
    track.replaceChildren(...Array.from({ length: count }, () => document.createElement("span")));
  }
  document.getElementById("capacity-slots").textContent = TrueDownI18n.format("{0} 个并行任务", count);
  document.getElementById("capacity-share").textContent = speed
    ? TrueDownI18n.format("均分估算，每项 {0}", taskDownloadedBytes(Math.round(speed / count)) + "/s")
    : TrueDownI18n.t("不限速");
}

document.getElementById("queue-capacity").closest("fieldset").addEventListener("input", renderQueueCapacity);
window.addEventListener("truedown:language-changed", () => {
  if (currentSettingsPage === "general" && els.cfgTaskConcurrency) renderQueueCapacity();
  if (systemUpdateState) renderSystemUpdateState();
});

function renderDownloadSettings(settings = downloadSettings, rules = downloadRules, runtime = runtimeSettings, page = "") {
  if (!page || page === "general") {
    const globalSpeed = displaySpeed(runtime.globalDownloadLimitBps);
    els.cfgConns.value = settings.connections;
    els.cfgTaskConcurrency.value = runtime.concurrentDownloads;
    els.cfgGlobalSpeed.value = globalSpeed.value || "";
    els.cfgGlobalSpeedUnit.value = String(globalSpeed.unit);
    renderQueueCapacity();
    els.cfgSpeed.value = settings.speed || "";
    els.cfgSpeedUnit.value = String(settings.speedUnit);
  }
  if (!page || page === "general") {
    els.cfgTries.value = settings.maxTries;
    els.cfgWait.value = settings.retryWait;
    els.cfgProxy.value = settings.proxy;
    els.cfgProxyMode.value = settings.proxyMode || (settings.proxy ? "custom" : "system");
    renderProxyMode();
    els.cfgUserAgent.value = settings.userAgent;
    els.cfgReferer.value = settings.referer;
    els.cfgHeaders.value = settings.headers;
    els.cfgUseHead.checked = settings.useHead;
  }
  if (!page || page === "files") {
    els.cfgFolder.value = settings.folder;
    els.cfgAllocation.value = settings.allocation;
    els.cfgCheckIntegrity.checked = settings.checkIntegrity;
    els.cfgRemoteTime.checked = settings.remoteTime;
  }
  if (!page || page === "engine") {
    els.cfgExtra.value = settings.extra;
    els.cfgBtUserAgent.value = runtime.btUserAgent;
    els.cfgBtPeerIdPrefix.value = runtime.btPeerIdPrefix;
    els.cfgCollectionLayout.value = collectionLayout;
    renderBitTorrentIdentity();
    renderDropboxFilter(rules);
  }
}

function renderTrackerResearchSettings(settings = trackerResearchSettings) {
  els.trackerResearchEnabled.checked = settings.enabled;
  els.trackerMinimumLeechers.value = settings.minimumLeechers;
  els.trackerDownloadMultiplierMin.value = settings.downloadMultiplierMin;
  els.trackerDownloadMultiplierMax.value = settings.downloadMultiplierMax;
  els.trackerUploadMultiplierMin.value = settings.uploadMultiplierMin;
  els.trackerUploadMultiplierMax.value = settings.uploadMultiplierMax;
  els.trackerBonusKibPerSecond.value = settings.bonusKiBPerSecond;
  els.trackerBonusChancePercent.value = settings.bonusChancePercent;
  els.trackerReportDownloadZero.checked = settings.reportDownloadAsZero;
  els.trackerPretendSeed.checked = settings.pretendToSeed;
  syncTrackerSeedControls();
  const engineLabel = settings.engine === "next"
    ? `Aria2 Next${settings.engineVersion ? ` v${settings.engineVersion}` : ""}`
    : "内置稳定版 aria2";
  renderBitTorrentIdentity(settings);
  let support = "尚未检测 Aria2 Next RPC";
  if (settings.supportKnown && settings.supported) {
    support = `${engineLabel} 的 ${settings.requiredRPC} RPC 已就绪`;
  } else if (settings.supportKnown && settings.engine === "next") {
    support = `${engineLabel} 缺少 ${settings.requiredRPC}；官方 NEXT 至少需要 v${settings.minimumNextVersion}，请手动更新 NEXT`;
  } else if (settings.supportKnown) {
    support = `研究模块需要 Aria2 Next v${settings.minimumNextVersion} 或更高版本及 ${settings.requiredRPC}；请安装并选择 NEXT`;
  }
  const enableBlocked = !settings.enabled && settings.supportKnown && !settings.supported;
  els.trackerResearchEnabled.disabled = enableBlocked;
  els.trackerResearchEnabled.dataset.tooltip = enableBlocked ? support : "";
  const activity = settings.active
    ? `relay 已运行；已配置 ${settings.configuredTorrents} 个任务、改写 ${settings.rewrittenTrackers} 个 HTTP(S) tracker、转发 ${settings.forwardedAnnounces} 次请求`
    : (settings.enabled ? "已保存启用状态，但 relay 尚未运行" : "模块已关闭");
  // Translate each complete clause; semicolons inside a clause are not boundaries.
  const clauses = [support, activity, ...(settings.lastError ? [settings.lastError] : [])];
  els.trackerResearchStatus.replaceChildren(...clauses.flatMap((source, index) => {
    const clause = document.createElement("span");
    clause.setAttribute("data-i18n-text", source);
    clause.textContent = window.TrueDownI18n.t(source);
    return index ? [document.createTextNode(" · "), clause] : [clause];
  }));
  els.trackerResearchStatus.dataset.error = String(Boolean(settings.lastError) || (settings.supportKnown && !settings.supported));
}

function bitTorrentIdentityDescription(settings) {
  if (settings.engine !== "next") {
    return "BitTorrent 下载需要安装并选择 Aria2 Next。";
  }
  if (supportsBitTorrentIdentity(settings)) {
    return "当前内核支持全局 BT 身份设置：User-Agent 用于 Tracker 请求与 Peer 扩展握手，Peer ID 前缀用于 Peer 身份。";
  }
  const version = settings.engineVersion || "当前版本";
  const libraryVersion = KNOWN_NEXT_LIBTORRENT_VERSIONS[settings.engineVersion];
  const libraryIdentity = libraryVersion ? `libtorrent/${libraryVersion}` : "libtorrent/<官方构建版本>";
  const fingerprint = aria2NextPeerFingerprint(settings.engineVersion);
  const fingerprintText = fingerprint ? `，peer_id 前缀 ${fingerprint}` : "，peer_id 使用 A2 版本指纹";
  return `此旧版内核的默认身份为 aria2-next/${version} ${libraryIdentity}${fingerprintText}；请升级至 NEXT 2.6.7+ 以配置 BT 身份。`;
}

function supportsBitTorrentIdentity(settings) {
  const parts = String(settings.engineVersion || "").split(".").map(Number);
  return settings.engine === "next" && parts.length === 3 && parts.every(part => Number.isInteger(part) && part >= 0) &&
    (parts[0] > 2 || (parts[0] === 2 && (parts[1] > 6 || (parts[1] === 6 && parts[2] >= 7))));
}

function renderBitTorrentIdentity(settings = systemUpdateState
  ? { engine: systemUpdateState.engine.active, engineVersion: systemUpdateState.engine.activeVersion }
  : trackerResearchSettings) {
  els.btClientIdentity.textContent = bitTorrentIdentityDescription(settings);
  els.cfgBtUserAgent.disabled = els.cfgBtPeerIdPrefix.disabled = !supportsBitTorrentIdentity(settings);
}

function aria2NextPeerFingerprint(version) {
  const parts = String(version || "").split(".").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 35)) return "";
  const encode = (part) => part < 10 ? String(part) : String.fromCharCode("A".charCodeAt(0) + part - 10);
  return `-A2${parts.map(encode).join("")}0-`;
}

function syncTrackerSeedControls() {
  if (els.trackerPretendSeed.checked) els.trackerReportDownloadZero.checked = true;
  els.trackerReportDownloadZero.disabled = els.trackerPretendSeed.checked;
}

function normalizeExcludedExtensions(value, fallback) {
  const items = Array.isArray(value) ? value : String(value || "").split(/[\s,;]+/);
  const result = [];
  const seen = new Set();
  for (const item of items) {
    let extension = String(item || "").trim().toLowerCase();
    if (!extension) continue;
    if (!extension.startsWith(".")) extension = `.${extension}`;
    if (!/^\.[a-z0-9]{1,16}(\.[a-z0-9]{1,16}){0,3}$/.test(extension)) {
      if (fallback) return [...fallback];
      throw new Error(`无效的排除后缀：${item}`);
    }
    if (!seen.has(extension)) {
      seen.add(extension);
      result.push(extension);
    }
  }
  if (result.length > 128) {
    if (fallback) return [...fallback];
    throw new Error("排除后缀不能超过 128 项");
  }
  return result;
}

function normalizeServerDownloadRules(value) {
  const rules = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const filterMode = ["project", "off", "custom"].includes(rules.filterMode)
    ? rules.filterMode : rules.enabled === true ? "custom" : "off";
  return {
    enabled: filterMode !== "off",
    filterMode,
    excludedExtensions: rules.filterMode && rules.filterMode !== "custom" && rules.excludedExtensions == null
      ? null : normalizeExcludedExtensions(rules.excludedExtensions, DEFAULT_EXCLUDED_EXTENSIONS),
    dropboxMode: rules.dropboxMode === "expand" ? "expand" : "direct",
    megaMode: rules.megaMode === "expand" ? "expand" : "archive",
  };
}

function projectFilterExtensions() {
  return [...(fileGroupsState.groups.find(group => group.id === "project")?.extensions || [])];
}

function readDropboxCustomSuffixes() {
  if (els.cfgFilterMode.value === "custom") {
    dropboxCustomSuffixes = normalizeExcludedExtensions(
      [...document.querySelectorAll("#dropbox-suffix-editor input")].flatMap(input => fileGroupSuffixValues(input.value)),
    );
  }
  return dropboxCustomSuffixes === null ? null : [...dropboxCustomSuffixes];
}

function changeDropboxFilterMode() {
  if (els.cfgFilterMode.value === "custom" && dropboxCustomSuffixes === null) {
    dropboxCustomSuffixes = projectFilterExtensions();
  }
  renderDropboxSuffixEditor();
}

function renderDropboxFilter(rules) {
  els.cfgDropboxMode.value = rules.dropboxMode;
  els.cfgMegaMode.value = rules.megaMode;
  els.cfgFilterMode.value = rules.filterMode;
  dropboxCustomSuffixes = rules.excludedExtensions === null ? null : [...rules.excludedExtensions];
  renderDropboxSuffixEditor();
}

function renderDropboxProjectFilter() {
  renderDropboxSuffixEditor(true);
}

function renderDropboxSuffixEditor(preserveCustomDraft = false) {
  const project = fileGroupsState.groups.find(group => group.id === "project");
  const projectMissing = fileGroupsState.revision >= 0 && !project;
  els.cfgFilterMode.querySelector('[value="project"]').disabled = projectMissing;
  if (projectMissing && els.cfgFilterMode.value === "project") els.cfgFilterMode.value = "off";
  if (projectMissing && downloadRules.filterMode === "project") downloadRules = { ...downloadRules, filterMode: "off", enabled: false };
  const mode = els.cfgFilterMode.value;
  document.getElementById("dropbox-project-link").hidden = mode !== "project" || !project;
  document.getElementById("dropbox-filter-extensions").hidden = mode !== "custom";
  document.getElementById("dropbox-filter-hint").textContent = mode === "off"
    ? "目录展开时不过滤文件。"
    : mode === "project" ? (project ? `与“${project.name}”分组同步；修改分组后缀后，后续目录展开立即使用新规则。` : "正在读取工程分组…")
      : "自定义规则独立于工程分组，忽略大小写；支持 .tar.gz，可逐块编辑、添加或删除。仅用于目录展开。";
  const host = document.getElementById("dropbox-suffix-editor");
  if (mode !== "custom") { host.replaceChildren(); host.dataset.mode = mode; renderDropboxAvailability(); return; }
  if (preserveCustomDraft && host.dataset.mode === "custom" && host.firstElementChild) { renderDropboxAvailability(); return; }
  const extensions = dropboxCustomSuffixes ?? [];
  const values = [...host.querySelectorAll("input")].map(input => input.value);
  if (host.firstElementChild && host.dataset.mode === mode && JSON.stringify(values) === JSON.stringify(extensions)) { renderDropboxAvailability(); return; }
  host.dataset.mode = mode;
  host.replaceChildren(createSuffixEditor(extensions, "dropbox", {
    labelID: "excluded-extensions-label",
    onRemove: () => {
      markSettingsDraft();
      saveDownloadSettings({ preventDefault() {} });
    },
  }));
  renderDropboxAvailability();
}

function renderDropboxAvailability() {
  document.getElementById("dropbox-settings").disabled = !resolverModules.find(module => module.id === "dropbox")?.installed || pendingResolverModuleActions.has("dropbox");
  document.getElementById("mega-settings").disabled = !resolverModules.find(module => module.id === "mega")?.installed || pendingResolverModuleActions.has("mega");
}

async function loadServerDownloadRules() {
  await readSettingSnapshot("rules", "/settings/download-rules", value => { downloadRules = normalizeServerDownloadRules(value); });
}

function applyCollectionLayout(value) {
  collectionLayout = value?.layout === "category" ? "category" : "module";
  renderModuleNavigation();
}

async function loadCollectionLayout() {
  await readSettingSnapshot("collection-layout", "/settings/collection-layout", applyCollectionLayout);
}

async function saveCollectionLayout(layout) {
  invalidateSettingRead("collection-layout");
  const value = await requestJSON("/settings/collection-layout", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ layout }),
  });
  invalidateSettingRead("collection-layout");
  applyCollectionLayout(value);
  els.cfgCollectionLayout.value = collectionLayout;
}

async function changeCollectionLayout(event) {
  const control = event.currentTarget;
  if (els.settingsForm.inert || !settingsReady.has("engine") || control.value === collectionLayout) return;
  els.settingsForm.inert = true;
  try {
    await saveCollectionLayout(control.value);
  } catch (error) {
    control.value = collectionLayout;
    showToast(`保存目录布局失败：${error.message}`, "error");
  } finally {
    els.settingsForm.inert = false;
    if (currentPage === "settings" && currentSettingsPage === "engine") control.focus({ preventScroll: true });
  }
}

function normalizeServerRuntimeSettings(value) {
  const settings = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    btUserAgent: typeof settings.btUserAgent === "string" ? settings.btUserAgent : DEFAULT_RUNTIME_SETTINGS.btUserAgent,
    btPeerIdPrefix: typeof settings.btPeerIdPrefix === "string" ? settings.btPeerIdPrefix : DEFAULT_RUNTIME_SETTINGS.btPeerIdPrefix,
    concurrentDownloads: boundedInt(
      settings.concurrentDownloads,
      1,
      64,
      DEFAULT_RUNTIME_SETTINGS.concurrentDownloads,
    ),
    globalDownloadLimitBps: boundedInt(
      settings.globalDownloadLimitBps,
      0,
      MAX_SPEED_BPS,
      DEFAULT_RUNTIME_SETTINGS.globalDownloadLimitBps,
    ),
  };
}

function displaySpeed(speedBps) {
  const value = boundedInt(speedBps, 0, MAX_SPEED_BPS, 0);
  let unit = 1048576;
  if (value >= 1073741824) unit = 1073741824;
  else if (value > 0 && value < 1048576) unit = 1024;
  return { value: value / unit, unit };
}

async function loadServerRuntimeSettings() {
  await readSettingSnapshot("runtime", "/settings/runtime", (value) => { runtimeSettings = normalizeServerRuntimeSettings(value); });
}

function normalizeTrackerResearchSettings(value) {
  const settings = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const boundedFloat = (candidate, min, max, fallback) => {
    const parsed = Number(candidate);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  return {
    enabled: settings.enabled === true,
    minimumLeechers: boundedInt(settings.minimumLeechers, 0, 1000000, DEFAULT_TRACKER_RESEARCH_SETTINGS.minimumLeechers),
    downloadMultiplierMin: boundedFloat(settings.downloadMultiplierMin, 0, 1000, DEFAULT_TRACKER_RESEARCH_SETTINGS.downloadMultiplierMin),
    downloadMultiplierMax: boundedFloat(settings.downloadMultiplierMax, 0, 1000, DEFAULT_TRACKER_RESEARCH_SETTINGS.downloadMultiplierMax),
    uploadMultiplierMin: boundedFloat(settings.uploadMultiplierMin, 0, 1000, DEFAULT_TRACKER_RESEARCH_SETTINGS.uploadMultiplierMin),
    uploadMultiplierMax: boundedFloat(settings.uploadMultiplierMax, 0, 1000, DEFAULT_TRACKER_RESEARCH_SETTINGS.uploadMultiplierMax),
    bonusKiBPerSecond: boundedFloat(settings.bonusKiBPerSecond, 0, 1000000, DEFAULT_TRACKER_RESEARCH_SETTINGS.bonusKiBPerSecond),
    bonusChancePercent: boundedFloat(settings.bonusChancePercent, 0, 100, DEFAULT_TRACKER_RESEARCH_SETTINGS.bonusChancePercent),
    reportDownloadAsZero: settings.reportDownloadAsZero === true,
    pretendToSeed: settings.pretendToSeed === true,
    onlyTrackerTraffic: true,
    onlyLocalConnections: true,
    engine: settings.engine === "next" ? "next" : "stable",
    engineVersion: stringValue(settings.engineVersion),
    requiredRPC: stringValue(settings.requiredRPC) || DEFAULT_TRACKER_RESEARCH_SETTINGS.requiredRPC,
    minimumNextVersion: stringValue(settings.minimumNextVersion) || DEFAULT_TRACKER_RESEARCH_SETTINGS.minimumNextVersion,
    supportKnown: settings.supportKnown === true,
    supported: settings.supported === true,
    active: settings.active === true,
    configuredTorrents: boundedInt(settings.configuredTorrents, 0, Number.MAX_SAFE_INTEGER, 0),
    rewrittenTrackers: boundedInt(settings.rewrittenTrackers, 0, Number.MAX_SAFE_INTEGER, 0),
    forwardedAnnounces: boundedInt(settings.forwardedAnnounces, 0, Number.MAX_SAFE_INTEGER, 0),
    lastError: stringValue(settings.lastError),
  };
}

function readTrackerResearchForm() {
  const readNumber = (element, label) => {
    const value = Number(element.value);
    if (!Number.isFinite(value)) throw new Error(`${label}不是有效数值`);
    return value;
  };
  const settings = {
    enabled: els.trackerResearchEnabled.checked,
    minimumLeechers: optionalIntAllowZero("trackerMinimumLeechers", DEFAULT_TRACKER_RESEARCH_SETTINGS.minimumLeechers),
    downloadMultiplierMin: readNumber(els.trackerDownloadMultiplierMin, "下载倍率下限"),
    downloadMultiplierMax: readNumber(els.trackerDownloadMultiplierMax, "下载倍率上限"),
    uploadMultiplierMin: readNumber(els.trackerUploadMultiplierMin, "上传倍率下限"),
    uploadMultiplierMax: readNumber(els.trackerUploadMultiplierMax, "上传倍率上限"),
    bonusKiBPerSecond: readNumber(els.trackerBonusKibPerSecond, "随机增量上限"),
    bonusChancePercent: readNumber(els.trackerBonusChancePercent, "随机增量概率"),
    reportDownloadAsZero: els.trackerReportDownloadZero.checked,
    pretendToSeed: els.trackerPretendSeed.checked,
    onlyTrackerTraffic: true,
    onlyLocalConnections: true,
  };
  if (settings.downloadMultiplierMin > settings.downloadMultiplierMax) throw new Error("下载倍率下限不能大于上限");
  if (settings.uploadMultiplierMin > settings.uploadMultiplierMax) throw new Error("上传倍率下限不能大于上限");
  return settings;
}

async function loadTrackerResearchSettings() {
  await readSettingSnapshot("tracker", "/settings/tracker-research", (value) => { trackerResearchSettings = normalizeTrackerResearchSettings(value); });
}

function normalizeResolverModules(value) {
	const modules = Array.isArray(value?.modules) ? value.modules : [];
	return modules.slice(0, 32).map(normalizeResolverModule).filter(Boolean);
}

function normalizeResolverModule(module) {
	if (!module || typeof module !== "object") return null;
	const normalized = {
		id: stringValue(module.id),
		name: stringValue(module.name),
		version: stringValue(module.version),
		baselineVersion: stringValue(module.baselineVersion),
		releasedAt: stringValue(module.releasedAt),
		description: stringValue(module.description),
		capabilities: Array.isArray(module.capabilities)
			? module.capabilities.slice(0, 16).map(stringValue).filter(Boolean) : [],
		builtIn: module.builtIn === true,
		installed: module.installed === true,
		source: module.source === "updated" ? "updated" : "baseline",
		digest: stringValue(module.digest),
		hotReload: module.hotReload !== false,
		updateError: stringValue(module.updateError),
	};
	return normalized.id && normalized.name ? normalized : null;
}

async function loadResolverModules() {
  await readSettingSnapshot("modules", "/modules", (value) => {
    const modules = normalizeResolverModules(value);
    const changed = !settingSnapshotsKnown.has("modules") || JSON.stringify(modules) !== JSON.stringify(resolverModules);
    resolverModules = modules;
    renderModuleNavigation();
    if (changed && nativeWindowRole !== "main") renderResolverModules();
  });
}

function isModuleInstalled(id) {
	return resolverModules.some((module) => module.id === id && module.installed);
}

function renderResolverModules() {
	if (!els.moduleList) return;
	const dropboxSettings = document.getElementById("dropbox-settings");
	const megaSettings = document.getElementById("mega-settings");
	dropboxSettings.remove();
	megaSettings.remove();
	els.moduleList.replaceChildren();
	if (!resolverModules.length) {
		const empty = document.createElement("p");
		empty.className = "hint";
		empty.textContent = "没有可用的解析模块。";
		els.moduleList.append(empty);
		els.moduleList.append(dropboxSettings);
		els.moduleList.append(megaSettings);
		renderDropboxSuffixEditor(true);
		return;
	}
	for (const module of resolverModules) {
		const card = document.createElement("article");
		card.className = "module-card";
		card.dataset.moduleId = module.id;
		const icon = document.createElement("span");
		icon.className = "module-card-icon";
		icon.setAttribute("aria-hidden", "true");
		icon.innerHTML = iconMarkup(module.id === "google-drive" ? "google-drive" : module.id === "dropbox" ? "dropbox" : module.id === "mega" ? "mega" : "cloud");
		const copy = document.createElement("div");
		copy.className = "module-card-copy";
		const heading = document.createElement("div");
		heading.className = "module-card-heading";
		const name = document.createElement("strong");
		name.textContent = module.name;
		const version = document.createElement("span");
		version.textContent = `v${module.version} · ${module.source === "updated" ? "已更新" : "内置"}`;
		heading.append(name, version);
		const description = document.createElement("p");
		description.textContent = module.id === "google-drive" ? "解析公开文件、文件夹和 Google 文档。"
			: module.id === "dropbox" ? "下载共享文件，或将文件夹展开为独立任务。"
			: module.id === "mega" ? "下载公开文件；目录可生成 ZIP 或展开为独立文件，完成前校验完整性。需预留约两倍内容大小的空间。" : module.description;
		copy.append(heading, description);
		{
			const status = document.createElement("p");
			status.className = "hint";
			status.dataset.moduleUpdateStatus = module.id;
			status.setAttribute("role", "status");
			status.hidden = true;
			copy.append(status);
		}
		if (module.updateError) {
			const error = document.createElement("p");
			error.dataset.kdNotice = "error";
			error.textContent = `更新包未启用：${module.updateError}`;
			copy.append(error);
		}
		const actions = document.createElement("div");
		actions.className = "module-card-actions";
		actions.dataset.settingsIndependent = "";
		const toggle = document.createElement("button");
		toggle.type = "button";
		toggle.className = "kd-switch";
		toggle.setAttribute("role", "switch");
		toggle.dataset.moduleToggle = module.id;
		toggle.dataset.installed = String(module.installed);
		toggle.setAttribute("aria-checked", String(module.installed));
		toggle.setAttribute("aria-label", `${module.name} 解析模块`);
		const update = document.createElement("button");
		update.type = "button";
		update.className = "kd-button secondary compact";
		update.dataset.moduleUpdate = module.id;
		update.setAttribute("aria-label", `检查 ${module.name} 模块更新`);
		update.textContent = "检查更新";
		actions.append(toggle);
		if (module.hotReload) actions.append(update);
		if (module.hotReload && !module.capabilities?.includes("executable") && !module.capabilities?.includes("artifact")) {
			const upload = document.createElement("button");
			upload.type = "button";
			upload.className = "kd-button secondary compact";
			upload.dataset.moduleImport = module.id;
			upload.textContent = "导入更新";
			upload.setAttribute("aria-label", `导入 ${module.name} 组件更新包`);
			actions.append(upload);
		}
		if (module.source === "updated" || module.updateError) {
			const reset = document.createElement("button");
			reset.type = "button";
			reset.className = "kd-button secondary compact";
			reset.dataset.moduleReset = module.id;
			reset.setAttribute("aria-label", `将 ${module.name} 恢复到内置基线`);
			reset.textContent = "恢复基线";
			actions.append(reset);
		}
		if (pendingResolverModuleActions.has(module.id)) {
			actions.querySelectorAll("button").forEach(button => KDComponents.setBusyState(button, true));
		}
		card.append(icon, copy, actions);
		if (module.id === "dropbox") card.append(dropboxSettings);
		if (module.id === "mega") card.append(megaSettings);
		KDComponents.prepareNotices(card);
		els.moduleList.append(card);
	}
	if (!dropboxSettings.isConnected) els.moduleList.append(dropboxSettings);
	if (!megaSettings.isConnected) els.moduleList.append(megaSettings);
	renderModuleUpdateStatus();
	renderDropboxSuffixEditor(true);
}

async function onModuleAction(event) {
	const button = event.target.closest("button[data-module-toggle], button[data-module-update], button[data-module-import], button[data-module-reset]");
	if (!button) return;
	const id = button.dataset.moduleToggle || button.dataset.moduleUpdate || button.dataset.moduleImport || button.dataset.moduleReset;
	if (!id || pendingResolverModuleActions.has(id)) return;
	const installed = button.dataset.installed !== "true";
	setResolverModuleBusy(id, true);
	invalidateSettingRead("modules");
	try {
		if (button.dataset.moduleUpdate) {
			await requestUpdateOperation(id);
			showToast("正在检查模块更新。更新成功后，后续解析和重试会使用新版本。", "info");
			return;
		}
		if (button.dataset.moduleImport) {
			await importModuleUpdate(id);
			return;
		}
		if (button.dataset.moduleReset) {
			await resetModuleUpdate(id);
			return;
		}
		const saved = await requestJSON("/modules", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id, installed }),
		});
		resolverModules = resolverModules.map((module) => module.id === id
			? { ...module, installed: saved.installed === true } : module);
		renderModuleNavigation();
		renderResolverModules();
		showToast(`${stringValue(saved.name) || id} 模块已${installed ? "启用" : "停用"}。`);
	} catch (error) {
		showToast(`模块状态更新失败：${error.message}`, "error");
	} finally {
		invalidateSettingRead("modules");
		setResolverModuleBusy(id, false);
	}
}

function setResolverModuleBusy(id, busy) {
  if (busy) pendingResolverModuleActions.add(id);
  else pendingResolverModuleActions.delete(id);
  els.moduleList.querySelectorAll("button[data-module-toggle], button[data-module-update], button[data-module-import], button[data-module-reset]").forEach(button => {
    if ((button.dataset.moduleToggle || button.dataset.moduleUpdate || button.dataset.moduleImport || button.dataset.moduleReset) === id) {
      KDComponents.setBusyState(button, busy);
    }
  });
  if (id === "dropbox") renderDropboxAvailability();
  renderModuleUpdateStatus();
}

async function importModuleUpdate(id) {
	const file = await chooseModulePackageFile();
	if (!file) return;
	if (file.size <= 0 || file.size > 64 * 1024) {
		showToast("组件更新包必须小于 64 KiB。", "error");
		return;
	}
	invalidateSettingRead("modules");
	try {
		const parsed = JSON.parse(await file.text());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.id !== id) {
			throw new Error(`更新包 ID 必须是 ${id}`);
		}
		const saved = await requestJSON("/modules/package", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ package: parsed }),
		});
		replaceResolverModule(saved);
		renderResolverModules();
		showToast(`${stringValue(saved.name) || id} v${stringValue(saved.version)} 已热重载。`);
	} catch (error) {
		showToast(`组件更新失败：${error.message}`, "error");
	} finally {
	  invalidateSettingRead("modules");
	}
}

function chooseModulePackageFile() {
	return new Promise((resolve) => {
		const input = document.createElement("input");
		input.type = "file";
		input.accept = ".json,.tdmodule.json,application/json";
		const finish = (file) => {
			input.removeEventListener("change", onChange);
			input.removeEventListener("cancel", onCancel);
			resolve(file);
		};
		const onChange = () => finish(input.files?.[0] || null);
		const onCancel = () => finish(null);
		input.addEventListener("change", onChange, { once: true });
		input.addEventListener("cancel", onCancel, { once: true });
		input.click();
	});
}

async function resetModuleUpdate(id) {
	const module = resolverModules.find((candidate) => candidate.id === id);
	const confirmed = await confirmAction({
		title: "恢复内置组件基线",
		message: `删除 ${module?.name || id} 的更新包并切回内置版本吗？下载记录会保留。`,
		confirmLabel: "恢复基线",
		danger: true,
	});
	if (!confirmed) return;
	invalidateSettingRead("modules");
	try {
		const saved = await requestJSON(`/modules/package?id=${encodeURIComponent(id)}`, { method: "DELETE" });
		replaceResolverModule(saved);
		renderResolverModules();
		showToast(`${stringValue(saved.name) || id} 已恢复到内置基线。`);
	} catch (error) {
		showToast(`恢复组件基线失败：${error.message}`, "error");
	} finally {
	  invalidateSettingRead("modules");
	}
}

function replaceResolverModule(value) {
	const normalized = normalizeResolverModule(value);
	if (!normalized) return;
	resolverModules = resolverModules.map((module) => module.id === normalized.id ? normalized : module);
	renderModuleNavigation();
}

let moduleUpdatePending = false;
let moduleUpdateNotifyPending = false;
function renderModuleUpdateStatus() {
  if (nativeWindowRole === "main") return;
  const update = moduleUpdateState;
  for (const id of ["mega", "dropbox", "google-drive", "mediafire"]) {
    const name = ({ mediafire: "MediaFire", mega: "MEGA", dropbox: "Dropbox", "google-drive": "Google Drive" })[id];
    const status = els.moduleList?.querySelector(`[data-module-update-status="${id}"]`);
    const button = els.moduleList?.querySelector(`[data-module-update="${id}"]`);
    const own = update?.id === id ? update : null;
    if (status) {
      status.textContent = own?.running
        ? `${({ checking: "正在检查", downloading: "正在下载", installing: "正在校验并安装" })[own.phase] || "正在更新"} ${name}…`
        : own?.error ? `${name} 更新失败，已保留原版本。` : own?.version ? `${name} v${own.version} 已就绪。` : "";
      status.hidden = !status.textContent;
    }
    if (button) {
      const busy = update?.running === true || updateOperationsPending.has(id) || pendingResolverModuleActions.has(id);
      button.disabled = busy;
      KDComponents.setBusyState(button, busy, { manageDisabled: false });
      button.textContent = own?.error ? "重试更新" : "检查更新";
    }
  }
}

function normalizeUpdateDownload(value) {
  if (!value || typeof value !== "object") return null;
  const amount = number => boundedInt(number, 0, Number.MAX_SAFE_INTEGER, 0);
  return {
    taskId: amount(value.taskId), status: stringValue(value.status),
    completedLength: amount(value.completedLength), totalLength: amount(value.totalLength),
    downloadSpeed: amount(value.downloadSpeed),
  };
}

function updateTransferInfo(download) {
  if (!download) return null;
  const { status, totalLength, completedLength, downloadSpeed } = download;
  const running = status === "downloading";
  const title = ({ queued: "等待下载", paused: "更新已暂停", done: "校验更新", error: "下载失败" })[status] || "下载更新";
  if (status === "done" || status === "error") return { title, running, progress: null, detail: "", text: "" };
  const progress = totalLength > 0 ? Math.min(100, completedLength / totalLength * 100) : -1;
  const detail = progress < 0 ? "" : Math.floor(progress) + "%";
  const size = taskDownloadedBytes(completedLength) + (totalLength > 0 ? " / " + taskBytes(totalLength) : "");
  const speed = running && downloadSpeed > 0 ? taskBytes(downloadSpeed) + "/s" : "";
  return { title, running, progress, detail, text: [detail, size, speed].filter(Boolean).join(" · ") };
}

function normalizeModuleUpdateState(value) {
  const source = value && typeof value === "object" ? value : {};
  const download = source.download && typeof source.download === "object" ? source.download : null;
  return { id: ["mega", "dropbox", "google-drive", "mediafire"].includes(source.id) ? source.id : "", running: source.running === true,
    phase: ["checking", "downloading", "installing"].includes(source.phase) ? source.phase : "",
    version: stringValue(source.version), error: stringValue(source.error),
    download: normalizeUpdateDownload(download) };
}

async function refreshModuleUpdateState() {
  const epoch = routeEpoch;
  try {
    await readSettingSnapshot("module-update", "/modules/update", value => {
      if (systemUpdateDisposed || document.hidden || epoch !== routeEpoch) return;
      const update = normalizeModuleUpdateState(value);
      const unchanged = JSON.stringify(update) === JSON.stringify(moduleUpdateState);
      const completed = moduleUpdatePending && !update.running;
      moduleUpdateState = update;
      moduleUpdatePending = update.running;
      if (completed && (moduleUpdateNotifyPending || (currentPage === "settings" && currentSettingsPage === "engine"))) {
        if (currentPage === "settings" && currentSettingsPage === "engine") loadResolverModules().catch(() => {});
        const name = ({ mediafire: "MediaFire", mega: "MEGA", dropbox: "Dropbox", "google-drive": "Google Drive" })[update.id] || "解析";
        showToast(update.error ? `${name} 模块更新失败，已保留原版本。` : `${name} 模块已就绪：v${update.version}`, update.error ? "error" : "announcement");
        moduleUpdateNotifyPending = false;
      }
      if (!unchanged) {
        renderModuleUpdateStatus();
        renderWorkspaceNotice();
      }
    });
  } catch { /* The visible-page update refresh retries this independent read. */ }
}

function requestUpdateOperation(kind) {
  if (updateOperationsPending.has(kind)) return updateOperationsPending.get(kind);
  const commands = { truedown: "/system/update/check?background=true", "next-engine": "/system/engine/next?background=true", mediafire: "/modules/update", mega: "/modules/update", dropbox: "/modules/update", "google-drive": "/modules/update" };
  if (!Object.hasOwn(commands, kind)) return Promise.reject(new Error("未知更新操作"));
  const moduleUpdate = ["mega", "dropbox", "google-drive", "mediafire"].includes(kind);
  const key = moduleUpdate ? "module-update" : "engine";
  invalidateSettingRead(key);
  const operation = (async () => {
    const options = { method: "POST" };
    if (moduleUpdate) { options.headers = { "Content-Type": "application/json" }; options.body = JSON.stringify({ id: kind }); }
    const result = await requestJSON(commands[kind], options);
    invalidateSettingRead(key);
    if (moduleUpdate) {
      moduleUpdateState = normalizeModuleUpdateState(result);
      moduleUpdatePending = moduleUpdateState.running;
      moduleUpdateNotifyPending = moduleUpdatePending;
      if (!moduleUpdatePending && currentPage === "settings" && currentSettingsPage === "engine") await loadResolverModules();
    } else {
      systemUpdateState = normalizeSystemUpdateState(result);
      workspaceUpdateReadFailed = false;
    }
    return result;
  })();
  updateOperationsPending.set(kind, operation);
  renderWorkspaceNotice();
  operation.finally(() => {
    invalidateSettingRead(key);
    updateOperationsPending.delete(kind);
    renderModuleUpdateStatus();
    renderSystemUpdateState();
    scheduleSystemUpdateRefresh(true);
  }).catch(() => {});
  return operation;
}

async function loadSystemUpdateState() {
  const epoch = routeEpoch;
  await readSettingSnapshot("engine", "/system/update", (value) => {
    if (systemUpdateDisposed || document.hidden || epoch !== routeEpoch) return;
    const update = normalizeSystemUpdateState(value);
    const unchanged = !workspaceUpdateReadFailed && JSON.stringify(update) === JSON.stringify(systemUpdateState);
    systemUpdateFailures = 0;
    workspaceUpdateReadFailed = false;
    systemUpdateState = update;
    if (!unchanged) renderSystemUpdateState();
  });
}

function normalizeSystemUpdateState(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const trueDown = source.trueDown && typeof source.trueDown === "object" ? source.trueDown : {};
  const engine = source.engine && typeof source.engine === "object" ? source.engine : {};
  return {
    busy: stringValue(source.busy),
    error: stringValue(source.error),
    download: normalizeUpdateDownload(source.download),
    trueDown: {
      error: stringValue(trueDown.error) || (!engine.error ? stringValue(source.error) : ""),
      version: stringValue(trueDown.version) || "unknown",
      productVersion: stringValue(trueDown.productVersion),
      build: boundedInt(trueDown.build, 0, Number.MAX_SAFE_INTEGER, 0),
      supported: trueDown.supported === true,
      autoUpdate: trueDown.autoUpdate === true,
      updateAvailable: trueDown.updateAvailable === true,
      availableBuild: boundedInt(trueDown.availableBuild, 0, Number.MAX_SAFE_INTEGER, 0),
      availableVersion: stringValue(trueDown.availableVersion),
      pendingVersion: stringValue(trueDown.pendingVersion),
      pendingBuild: boundedInt(trueDown.pendingBuild, 0, Number.MAX_SAFE_INTEGER, 0),
      restartRequired: trueDown.restartRequired === true,
      restartNeedsConfirmation: trueDown.restartNeedsConfirmation !== false,
      manualRestartOnly: trueDown.manualRestartOnly === true,
      restartRetryAt: stringValue(trueDown.restartRetryAt),
      lastCheckedAt: stringValue(trueDown.lastCheckedAt),
    },
    engine: {
      error: stringValue(engine.error),
      preference: engine.preference === "next" ? "next" : "stable",
      autoUpdate: engine.autoUpdate === true,
      autoUpdateSupported: engine.autoUpdateSupported === true,
      active: engine.active === "next" ? "next" : "stable",
      activeVersion: stringValue(engine.activeVersion),
      stableVersion: stringValue(engine.stableVersion),
      nextInstalled: engine.nextInstalled === true,
      nextInstalledVersion: stringValue(engine.nextInstalledVersion),
      nextAvailableVersion: stringValue(engine.nextAvailableVersion),
      nextRecommendedVersion: stringValue(engine.nextRecommendedVersion),
      nextRollbackVersion: stringValue(engine.nextRollbackVersion),
      nextBlockedVersion: stringValue(engine.nextBlockedVersion),
      restartRequired: engine.restartRequired === true,
    },
  };
}

function updateFailureMessage(error) {
  if (/rolled back|restored the complete previous version/i.test(error)) {
    if (/could not start/i.test(error)) return "新版启动失败，已恢复上一版本。";
    if (/exited before becoming healthy/i.test(error)) return "新版在启动时退出，已恢复上一版本。";
    if (/timed out during startup/i.test(error)) return "新版启动超时，已恢复上一版本。";
    if (/could not prepare the replacement/i.test(error)) return "准备更新文件失败，已恢复上一版本。";
    if (/could not replace the installed/i.test(error)) return "替换文件失败，已恢复上一版本。";
    if (/interrupted/i.test(error)) return "更新中断，已恢复上一版本。";
    return "已恢复上一版本，可手动重试。";
  }
  if (/needs a new download|size or SHA-256|checksum|failed its SHA/i.test(error)) return "请重新下载更新包。";
  if (/interrupted|canceled|was removed/i.test(error)) return "更新已中断，可重新开始。";
  if (/HTTP (429|403)/.test(error)) return "更新服务暂时限制了请求，请稍后重试。";
  if (/timeout|deadline exceeded|check .*release|connection|HTTP 5\d\d/i.test(error)) return "连接更新服务失败，请检查网络或代理后重试。";
  return "更新失败，请重试。";
}

function pendingRestartStatus(update) {
  if (update.manualRestartOnly) return "此版本上次安装后已回滚。手动重启可再次安装。";
  if (update.autoUpdate && update.restartRetryAt && Number.isFinite(Date.parse(update.restartRetryAt))) {
    return `自动重启失败。${formatUpdateTime(update.restartRetryAt)} 后，队列空闲时会重试。`;
  }
  if (update.error) return "更新包已保留，可重新检查或重启安装。";
  return update.autoUpdate ? "更新已就绪，队列空闲时自动重启。" : "更新已就绪，重启后生效。";
}

function renderUpdateCard(id, status, message, download, error) {
  const card = document.getElementById(id);
  const transfer = card.querySelector(".update-transfer");
  const info = updateTransferInfo(download);
  const label = TrueDownI18n.t(info?.title || message, true);
  if (status.textContent !== label) status.textContent = label;
  status.classList.toggle("update-warning", Boolean(error));
  transfer.hidden = !info?.text;
  if (!transfer.hidden) {
    const bar = transfer.querySelector("progress");
    transfer.dataset.status = download.status;
    if (info.progress < 0) bar.removeAttribute("value");
    else bar.value = info.progress;
    const stats = transfer.querySelector("span");
    const text = info.text.replace(/(\d) (?=[KMGTPE]?i?B\b)/g, "$1\u00a0");
    if (stats.textContent !== text) stats.textContent = text;
  }
  const details = card.querySelector("details");
  const raw = details.querySelector("pre");
  if (raw.textContent !== error) {
    details.open = false;
    raw.textContent = error;
  }
  details.hidden = !error;
}

function engineUpdateMessage(engine) {
  const { t, format, language } = TrueDownI18n;
  const { nextInstalledVersion: installed, nextRecommendedVersion: recommended, nextBlockedVersion: blocked } = engine;
  const parts = [];
  let showRecommendation = Boolean(recommended) && recommended !== blocked;
  if (engine.restartRequired) {
    const next = engine.preference === "next";
    const selected = next ? (installed ? `NEXT v${installed}` : "NEXT") : t("内置稳定内核");
    parts.push(format("已准备 {0}。", selected),
      t(engine.autoUpdate ? "队列空闲后自动切换。" : "可手动选择内核以应用更新。"));
    if (next && installed === recommended) showRecommendation = false;
  } else if (engine.active === "next") {
    if (showRecommendation && engine.activeVersion === recommended) {
      parts.push(t("正在使用 TrueDown 推荐的 NEXT 版本。"));
      showRecommendation = false;
    }
  } else if (engine.nextInstalled) {
    if (showRecommendation && installed === recommended) {
      parts.push(format("已安装 TrueDown 推荐的 NEXT v{0}。", installed));
      showRecommendation = false;
    } else {
      parts.push(installed ? format("已安装 NEXT v{0}。", installed) : t("已安装 NEXT。"));
    }
  } else {
    if (!engine.autoUpdateSupported) return t("NEXT 目前仅支持 Windows。");
    parts.push(t("尚未安装 NEXT。"));
  }
  if (showRecommendation) parts.push(format("TrueDown 推荐使用 NEXT v{0}。", recommended));
  if (blocked) parts.push(format("已暂停自动安装 v{0}，可手动恢复推荐版本。", blocked));
  return parts.join(language === "en" ? " " : "");
}

function renderSystemUpdateState() {
  if (!systemUpdateState) return;
  renderWorkspaceNotice();
  if (nativeWindowRole === "main") return;
  const { trueDown, engine, busy, download } = systemUpdateState;
  document.getElementById("about-engine").textContent = `${engine.active === "next" ? "Aria2 Next" : "aria2"} ${engine.activeVersion}`.trimEnd();
  const targetBuild = trueDown.pendingBuild || trueDown.availableBuild;
  els.truedownUpdateVersion.textContent = targetBuild ? "Build " + targetBuild : "";
  let trueDownStatus = trueDown.supported
    ? (trueDown.lastCheckedAt ? "当前已是最新版本。" : "尚未检查更新。")
    : "自动更新适用于 Windows 正式桌面安装包。";
  if (trueDown.restartRequired) {
    trueDownStatus = pendingRestartStatus(trueDown);
  } else if (trueDown.error) {
    trueDownStatus = updateFailureMessage(trueDown.error);
  } else if (trueDown.updateAvailable) {
    trueDownStatus = "有新版本可用。";
  } else if (trueDown.supported && trueDown.lastCheckedAt) {
    trueDownStatus += `上次检查：${formatUpdateTime(trueDown.lastCheckedAt)}。`;
  }
  if (busy === "truedown") trueDownStatus = "正在检查更新…";
  if (busy === "program-update") trueDownStatus = "正在重启更新";
  renderUpdateCard("truedown-update-card", els.truedownUpdateStatus, trueDownStatus,
    busy === "truedown" ? download : null, busy === "truedown" ? "" : trueDown.error);
  els.autoUpdateTruedown.checked = trueDown.autoUpdate;
  els.autoUpdateTruedown.disabled = !trueDown.supported || Boolean(busy);
  els.checkTruedownUpdateBtn.textContent = trueDown.restartRequired ? "重新检查" : trueDown.error ? "重试更新" : "检查更新";
  els.checkTruedownUpdateBtn.disabled = !trueDown.supported || Boolean(busy) || restartingForUpdate || restartConfirmationPending;
  KDComponents.setBusyState(els.checkTruedownUpdateBtn, busy === "truedown", { manageDisabled: false });
  els.restartTruedownUpdateBtn.hidden = !trueDown.restartRequired;
  els.restartTruedownUpdateBtn.textContent = trueDown.restartRetryAt ? "立即重启" : "重启并更新";
  els.restartTruedownUpdateBtn.disabled = Boolean(busy) || restartingForUpdate || restartConfirmationPending;
  KDComponents.setBusyState(els.restartTruedownUpdateBtn, restartingForUpdate || restartConfirmationPending, { manageDisabled: false });

  const activeLabel = engine.active === "next" ? "Aria2 Next" : "内置稳定版 aria2";
  renderBitTorrentIdentity({ engine: engine.active, engineVersion: engine.activeVersion });
  els.engineVersion.textContent = `${activeLabel}${engine.activeVersion ? ` v${engine.activeVersion}` : ""}`;
  let engineStatus = engine.error ? updateFailureMessage(engine.error) : engineUpdateMessage(engine);
  if (busy === "next-engine") engineStatus = "正在检查更新…";
  if (busy === "engine-switch") engineStatus = "正在保存任务状态并切换下载内核…";
  if (busy === "engine-recovery") engineStatus = "下载内核意外退出，正在自动恢复任务…";
  if (busy === "engine-reload") engineStatus = "内核自动恢复失败，正在重载 TrueDown…";
  renderUpdateCard("engine-update-card", els.engineUpdateStatus, engineStatus,
    busy === "next-engine" ? download : null, busy === "next-engine" ? "" : engine.error);
  els.installNextEngineBtn.textContent = engine.error ? "重试更新" : engine.nextInstalled ? "检查 NEXT 更新" : "安装推荐版 NEXT";
  els.installNextEngineBtn.disabled = Boolean(busy) || !engine.autoUpdateSupported;
  const nextToggle = document.getElementById("auto-update-next");
  nextToggle.checked = engine.autoUpdate;
  nextToggle.disabled = !engine.autoUpdateSupported || Boolean(busy);
  KDComponents.setBusyState(els.installNextEngineBtn, busy === "next-engine", { manageDisabled: false });
  els.selectStableEngineBtn.disabled = Boolean(busy) || engine.preference === "stable";
  els.selectStableEngineBtn.setAttribute("aria-pressed", String(engine.preference === "stable"));
  els.selectNextEngineBtn.disabled = Boolean(busy) || !engine.nextInstalled || (engine.preference === "next" && !engine.restartRequired);
  els.selectNextEngineBtn.setAttribute("aria-pressed", String(engine.preference === "next"));
  els.rollbackNextEngineBtn.hidden = !engine.nextRollbackVersion;
  els.rollbackNextEngineBtn.disabled = Boolean(busy);
  els.rollbackNextEngineBtn.querySelector("span").textContent = `回退到 v${engine.nextRollbackVersion}`;
}

async function updateTrueDownAutoUpdate() {
  return saveAutoUpdatePreference(els.autoUpdateTruedown, "autoUpdateTrueDown", "TrueDown");
}

async function updateNextAutoUpdate() {
  return saveAutoUpdatePreference(document.getElementById("auto-update-next"), "autoUpdateNext", "Aria2 Next");
}

async function saveAutoUpdatePreference(control, key, name) {
  updatePreferenceSaving = true;
  const requested = control.checked;
  KDComponents.setBusyState(control, true);
  invalidateSettingRead("engine");
  try {
    systemUpdateState = normalizeSystemUpdateState(await requestJSON("/settings/updates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: requested }),
    }));
    renderSystemUpdateState();
    showToast(`${name} 自动更新已${requested ? "启用" : "关闭"}。`);
  } catch (error) {
    showToast(`自动更新设置失败：${error.message}`, "error");
    await reloadSystemUpdateStateQuietly();
  } finally {
    invalidateSettingRead("engine");
    updatePreferenceSaving = false;
    KDComponents.setBusyState(control, false, { manageDisabled: false });
    renderSystemUpdateState();
  }
}

async function checkTrueDownUpdate() {
  setUpdateButtonBusy(els.checkTruedownUpdateBtn, true);
  invalidateSettingRead("engine");
  try {
    systemUpdateState = normalizeSystemUpdateState(await requestUpdateOperation("truedown"));
    renderSystemUpdateState();
    if (systemUpdateState.busy === "truedown") return;
    const { trueDown } = systemUpdateState;
    if (trueDown.error) showToast(updateFailureMessage(trueDown.error), "error");
    else if (trueDown.restartRequired) showToast(trueDown.autoUpdate && !trueDown.manualRestartOnly ? "新版本已验证，任务空闲时自动重启更新。" : "新版本已验证，可手动重启更新。");
    else if (trueDown.updateAvailable) showToast(trueDown.availableVersion ? `发现 ${trueDown.availableVersion}。` : "有新版本可用。");
    else showToast("当前已是最新版本。");
  } catch (error) {
    showToast(updateFailureMessage(error.message), "error");
    await reloadSystemUpdateStateQuietly();
  } finally {
    invalidateSettingRead("engine");
    setUpdateButtonBusy(els.checkTruedownUpdateBtn, false);
    renderSystemUpdateState();
  }
}

async function restartForTrueDownUpdate() {
  if (restartConfirmationPending || restartingForUpdate || !systemUpdateState?.trueDown.restartRequired || systemUpdateState.busy) return;
  restartConfirmationPending = true;
  invalidateSettingRead("engine");
  renderSystemUpdateState();
  try {
    const latest = normalizeSystemUpdateState(await requestJSON("/system/update"));
    invalidateSettingRead("engine");
    systemUpdateState = latest;
    renderSystemUpdateState();
    if (systemUpdateDisposed || document.hidden || !latest.trueDown.restartRequired || latest.busy) return;
    const unsavedSettings = [...settingsDirtyControls.values()].some(controls => controls.size > 0);
    if (latest.trueDown.restartNeedsConfirmation || unsavedSettings) {
      const confirmed = await confirmAction({
        title: "重启并更新 TrueDown",
        message: unsavedSettings
          ? "重启会丢弃本窗口尚未保存的设置。现在检查队列并重启吗？"
          : "请先完成排队、下载中或暂停的任务以及模块更新。现在重新检查队列并重启吗？",
        confirmLabel: "检查并重启",
      });
      if (!confirmed) return;
    }
    restartingForUpdate = true;
    renderSystemUpdateState();
    await requestJSON("/system/update/restart", { method: "POST" });
    showToast("TrueDown 正在重启并应用更新。", "info");
  } catch (error) {
    showToast(`无法重启更新：${error.message}`, "error");
  } finally {
    restartConfirmationPending = false;
    restartingForUpdate = false;
    invalidateSettingRead("engine");
    renderSystemUpdateState();
    scheduleSystemUpdateRefresh(true);
  }
}

async function installNextEngine() {
  const { nextInstalled, nextRecommendedVersion } = systemUpdateState?.engine || {};
  const version = nextRecommendedVersion ? ` v${nextRecommendedVersion}` : "";
  const confirmed = await confirmAction({
    title: nextInstalled ? "手动更新 Aria2 Next" : "手动安装 Aria2 Next",
    message: nextInstalled
      ? `检查并按需安装推荐的 Aria2 Next${version}。如果正在使用 NEXT，切换版本前会保存任务进度。`
      : `安装推荐的 Aria2 Next${version}？安装后可选择“使用 NEXT”切换内核。`,
    confirmLabel: nextInstalled ? "检查并更新" : "安装",
  });
  if (!confirmed) return;
  setUpdateButtonBusy(els.installNextEngineBtn, true);
  invalidateSettingRead("engine");
  try {
    systemUpdateState = normalizeSystemUpdateState(await requestUpdateOperation("next-engine"));
    renderSystemUpdateState();
    if (systemUpdateState.busy === "next-engine") return;
    if (systemUpdateState.busy === "engine-switch") {
      showToast("Aria2 Next 已验证，正在热切换下载内核…", "info");
      systemUpdateState = await waitForEngineTransition();
    }
    showToast(systemUpdateState.engine.error
      ? `Aria2 Next 已安装，但运行期切换未完成：${systemUpdateState.engine.error}`
      : systemUpdateState.engine.active === "next"
        ? `当前已使用 Aria2 Next${systemUpdateState.engine.activeVersion ? ` v${systemUpdateState.engine.activeVersion}` : ""}。`
        : "Aria2 Next 已验证并安装；需要时可选择“使用 NEXT”。",
    systemUpdateState.engine.error ? "error" : "success");
  } catch (error) {
    showToast(nextInstalled ? `Aria2 Next 更新失败：${error.message}` : `Aria2 Next 安装失败：${error.message}`, "error");
    await reloadSystemUpdateStateQuietly();
  } finally {
    invalidateSettingRead("engine");
    setUpdateButtonBusy(els.installNextEngineBtn, false);
    renderSystemUpdateState();
  }
}

async function selectDownloadEngine(engine) {
  const rollback = engine === "previous-next";
  const rollbackVersion = systemUpdateState?.engine.nextRollbackVersion;
  const targetKind = rollback ? "next" : engine;
  const label = rollback ? `NEXT v${rollbackVersion}` : engine === "next" ? "Aria2 Next" : "内置稳定内核";
  const button = rollback ? els.rollbackNextEngineBtn : engine === "next" ? els.selectNextEngineBtn : els.selectStableEngineBtn;
  if (rollback && (!rollbackVersion || !await confirmAction({
    title: "回退下载内核",
    message: `切换到已保留的 NEXT v${rollbackVersion}，任务状态会保存。自动更新将暂时跳过当前版本，直到你手动恢复推荐版本或 TrueDown 推荐另一个版本。`,
    confirmLabel: "回退",
  }))) return;
  setUpdateButtonBusy(button, true);
  invalidateSettingRead("engine");
  try {
    systemUpdateState = normalizeSystemUpdateState(await requestJSON("/system/engine/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine }),
    }));
    renderSystemUpdateState();
    if (systemUpdateState.busy === "engine-switch") {
      showToast(`已选择 ${label}，正在保存任务并切换…`, "info");
      systemUpdateState = await waitForEngineTransition();
    }
    const switched = systemUpdateState.engine.active === targetKind && !systemUpdateState.engine.restartRequired && (!rollback || systemUpdateState.engine.activeVersion === rollbackVersion);
    showToast(switched
      ? `已切换到 ${label}。`
      : `下载内核切换未完成：${systemUpdateState.engine.error || "已恢复原内核"}`,
    switched ? "success" : "error");
  } catch (error) {
    showToast(`切换下载内核失败：${error.message}`, "error");
    await reloadSystemUpdateStateQuietly();
  } finally {
    invalidateSettingRead("engine");
    setUpdateButtonBusy(button, false);
    renderSystemUpdateState();
  }
}

async function reloadSystemUpdateStateQuietly() {
  try {
    await loadSystemUpdateState();
  } catch {
    renderSystemUpdateState();
  }
}

function setUpdateButtonBusy(button, busy) {
  KDComponents.setBusyState(button, busy);
}

function formatUpdateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(TrueDownI18n.language, { dateStyle: "medium", timeStyle: "short" });
}

async function loadAuthSettings() {
  await readSettingSnapshot("auth", "/auth/settings", applyAuthSettings);
}

function applyAuthSettings(settings) {
  tokenAuthEnabled = settings.enabled === true;
  tokenAuthManaged = settings.managed === true;
  els.tokenAuthEnabled.checked = tokenAuthEnabled;
  els.tokenAuthEnabled.disabled = tokenAuthManaged;
  els.copyApiTokenBtn.disabled = !tokenAuthEnabled;
  els.tokenAuthStatus.textContent = tokenAuthManaged
    ? "认证由启动参数或远程监听策略管理，不能在当前页面关闭。"
    : tokenAuthEnabled
      ? "已启用；浏览器集成需要填写下方可复制的 API Key。"
      : "已关闭；浏览器集成的 API Key 请保持为空。";
}

async function updateAuthSettings() {
  const requested = els.tokenAuthEnabled.checked;
  KDComponents.setBusyState(els.tokenAuthEnabled, true);
  invalidateSettingRead("auth");
  try {
    const settings = await requestJSON("/auth/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: requested }),
    });
    applyAuthSettings(settings);
    showToast(settings.enabled ? "API Key 认证已启用，当前页面连接保持有效。" : "API Key 认证已关闭。");
    await loadTasks({ force: true });
  } catch (error) {
    showToast(`更新认证设置失败：${error.message}`, "error");
    try {
      await loadAuthSettings();
    } catch {
      els.tokenAuthEnabled.checked = tokenAuthEnabled;
    }
  } finally {
    invalidateSettingRead("auth");
    els.tokenAuthEnabled.disabled = tokenAuthManaged;
    KDComponents.setBusyState(els.tokenAuthEnabled, false, { manageDisabled: false });
  }
}

async function copyAPIToken() {
  KDComponents.setBusyState(els.copyApiTokenBtn, true);
  try {
    const copied = await invokeNative("copy_api_token");
    showToast(copied ? "API Key 已复制，请粘贴到浏览器扩展设置。" : "API Key 认证当前未启用。");
  } catch (error) {
    showToast(`复制 API Key 失败：${error.message}`, "error");
  } finally {
    els.copyApiTokenBtn.disabled = !tokenAuthEnabled;
    KDComponents.setBusyState(els.copyApiTokenBtn, false, { manageDisabled: false });
  }
}
