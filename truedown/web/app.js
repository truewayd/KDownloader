const ACTIVE_POLL_INTERVAL_MS = 2500;
const IDLE_POLL_INTERVAL_MS = 10000;
const PAGE_SIZE = 100;
const MAX_SELECTED_TASKS = 50000;
let taskSelectionSerial = 0;
let taskSelectionLoading = false;
let selectedTaskScope = "";
let taskBatchRunning = false;
let taskBatchProgress = "";
const LEGACY_THEME_KEY = "truedown-theme";
const DOWNLOAD_DEFAULTS_KEY = "truedown-download-defaults-v1";
const MAX_SPEED_BPS = 2 ** 50;
const DEFAULT_EXCLUDED_EXTENSIONS = Object.freeze([
  ".psd", ".clip", ".sai", ".sai2", ".kra", ".xcf", ".procreate", ".afphoto", ".afdesign", ".blend",
]);
const DEFAULT_DOWNLOAD_RULES = Object.freeze({
  enabled: true,
  filterMode: "project",
  excludedExtensions: null,
  dropboxMode: "direct",
  megaMode: "archive",
});
const DEFAULT_RUNTIME_SETTINGS = Object.freeze({
  concurrentDownloads: 3,
  globalDownloadLimitBps: 0,
  btUserAgent: "qBittorrent/5.2.3",
  btPeerIdPrefix: "-qB5230-",
});
const KNOWN_NEXT_LIBTORRENT_VERSIONS = Object.freeze({
  "2.6.6": "2.1.1",
});
const DEFAULT_TRACKER_RESEARCH_SETTINGS = Object.freeze({
  enabled: false,
  minimumLeechers: 3,
  downloadMultiplierMin: 0,
  downloadMultiplierMax: 0.001,
  uploadMultiplierMin: 2,
  uploadMultiplierMax: 8,
  bonusKiBPerSecond: 15,
  bonusChancePercent: 5,
  reportDownloadAsZero: false,
  pretendToSeed: false,
  onlyTrackerTraffic: true,
  onlyLocalConnections: true,
  engine: "stable",
  engineVersion: "",
  requiredRPC: "aria2.replaceBtTrackers",
  minimumNextVersion: "2.5.7",
  supportKnown: false,
  supported: false,
  active: false,
  configuredTorrents: 0,
  rewrittenTrackers: 0,
  forwardedAnnounces: 0,
  lastError: "",
});
const DEFAULT_DOWNLOAD_SETTINGS = Object.freeze({
  folder: "",
  connections: 16,
  speed: 0,
  speedUnit: 1048576,
  maxTries: 5,
  retryWait: 3,
  proxy: "",
  proxyMode: "system",
  userAgent: "",
  referer: "",
  headers: "",
  allocation: "none",
  checkIntegrity: false,
  remoteTime: true,
  useHead: false,
  extra: "",
});

const statusMeta = {
  downloading: { label: "下载中" },
  queued: { label: "排队中" },
  paused: { label: "已暂停" },
  error: { label: "出错" },
  done: { label: "已完成" },
};

const els = {};
const selectedTaskIDs = new Set();
const taskStatusByID = new Map();
const taskLinkByID = new Map();
const updateTaskIDs = new Set();
const activeTaskActions = new Set();
const taskPages = new TaskPageStore((url, options) => apiFetch(url, options));
let trueDownToast = null;
let pollTimer = 0;
let searchTimer = 0;
let currentTasks = [];
let currentSummary = emptySummary();
let currentOffset = 0;
let currentTotal = 0;
let currentFilter = "all";
let currentCategory = "";
let currentModule = "";
let currentSearch = "";
let taskColumnOrder = Object.keys(taskSortColumns);
let currentSort = "status";
let currentSortOrder = "asc";
let loadTasksPromise = null;
let taskLoadTarget = null;
let taskLoadSerial = 0;
let taskChangePromise = null;
let taskChangeTimer = 0;
let taskChangeReady = false;
let taskRenderedRevision = -1;
let lastTaskRenderSignature = "";
let lastTaskRenderScope = "";
let modalReturnFocus = null;
let tokenAuthEnabled = false;
let tokenAuthManaged = false;
let downloadSettings = loadDownloadSettings();
let downloadRules = {
  filterMode: DEFAULT_DOWNLOAD_RULES.filterMode,
  enabled: DEFAULT_DOWNLOAD_RULES.enabled,
  excludedExtensions: DEFAULT_DOWNLOAD_RULES.excludedExtensions,
  dropboxMode: DEFAULT_DOWNLOAD_RULES.dropboxMode,
  megaMode: DEFAULT_DOWNLOAD_RULES.megaMode,
};
let runtimeSettings = { ...DEFAULT_RUNTIME_SETTINGS };
let trackerResearchSettings = { ...DEFAULT_TRACKER_RESEARCH_SETTINGS };
let resolverModules = [];
let systemUpdateState = null;
let dialogReturnFocus = null;
let dialogResolver = null;
let dialogHasInput = false;
let dialogValidator = null;
let dialogInertRoots = [];

document.addEventListener("DOMContentLoaded", async () => {
  cacheElements();
  KDComponents.prepareNotices();
  KDComponents.prepareDecorativeIcons();
  KDComponents.installTooltips();
  trueDownToast = KDComponents.createToast(els.toast, { duration: 3200, spriteURL: "/icons.svg" });
  initTheme();
  bindEvents();
  if (nativeWindowRole === "browser" || nativeWindowRole === "task-details") initTaskDetails();
  if (isNativeTaskWindow()) await initNativeTaskForm();
  else if (nativeWindowRole === "task-details") await initNativeTaskDetails();
  else initWorkspace();
  if (nativeWindowRole === "main") {
    subscribeToCreatedTasks();
    invokeNative("desktop_ready").catch((error) => showToast(error.message, "error"));
  }
});

function cacheElements() {
  [
	"auto-update-truedown",
    "batch-pause-btn",
    "batch-copy-btn",
    "batch-remove-btn",
    "batch-resume-btn",
    "batch-selection-count",
    "batch-toolbar",
    "cfg-conns",
	"cfg-allocation",
	"cfg-check-integrity",
	"cfg-dropbox-mode",
	"cfg-mega-mode",
    "cfg-collection-layout",
    "cfg-extra",
    "cfg-filter-mode",
    "cfg-folder",
    "cfg-global-speed",
    "cfg-global-speed-unit",
    "cfg-headers",
    "cfg-proxy",
    "cfg-proxy-mode",
    "cfg-referer",
    "cfg-remote-time",
    "cfg-use-head",
    "cfg-speed",
    "cfg-speed-unit",
    "cfg-task-concurrency",
    "cfg-tries",
    "cfg-user-agent",
    "cfg-wait",
    "clear-done-btn",
	"check-truedown-update-btn",
	"copy-application-log-btn",
	"clear-application-log-btn",
	"application-log-enabled",
    "copy-api-token-btn",
    "download-form",
    "dialog-cancel-btn",
    "dialog-close-btn",
    "dialog-confirm-btn",
    "dialog-error",
    "dialog-eyebrow",
    "dialog-form",
    "dialog-input",
    "dialog-input-field",
    "dialog-input-label",
    "dialog-message",
    "dialog-overlay",
    "dialog-title",
    "m-conns",
    "m-extra",
    "m-folder",
    "m-headers",
    "m-link",
    "m-name",
    "m-queueid",
    "m-referer",
    "m-speed",
	"m-torrent-file",
    "m-tries",
    "m-wait",
    "modal-cancel-btn",
    "modal-close-btn",
    "modal-eyebrow",
    "modal-msg",
    "modal-title",
	"module-list",
	"engine-update-status",
	"engine-version",
	"install-next-engine-btn",
	"rollback-next-engine-btn",
    "new-task-btn",
    "open-downloads-btn",
    "overlay",
    "pause-queue-btn",
    "retry-all-btn",
    "resume-queue-btn",
	"restart-truedown-update-btn",
	"select-next-engine-btn",
	"select-stable-engine-btn",
    "settings-btn",
    "settings-form",
    "settings-load-status",
    "settings-save-status",
    "startup-enabled",
    "startup-status",
    "settings-reset-btn",
    "submit-task-btn",
    "task-count",
    "task-detail-actions",
    "task-filter",
    "task-search",
    "task-load-status",
    "tasks-container",
    "tasks-wrap",
    "token-auth-enabled",
    "token-auth-status",
    "toast",
	"tracker-bonus-chance-percent",
	"tracker-bonus-kib-per-second",
	"tracker-download-multiplier-max",
	"tracker-download-multiplier-min",
	"tracker-minimum-leechers",
	"tracker-pretend-seed",
	"tracker-report-download-zero",
	"tracker-research-enabled",
	"tracker-research-status",
	"tracker-upload-multiplier-max",
	"tracker-upload-multiplier-min",
	"bt-client-identity",
    "cfg-bt-user-agent",
    "cfg-bt-peer-id-prefix",
	"application-log-output",
	"application-log-status",
	"truedown-update-status",
	"truedown-update-version",
  ].forEach((id) => {
    els[toCamel(id)] = document.getElementById(id);
  });
}

function bindEvents() {
  els.newTaskBtn.addEventListener("click", () => openModal());
  els.settingsResetBtn.addEventListener("click", resetDownloadSettings);
  els.settingsForm.addEventListener("submit", saveDownloadSettings);
  els.settingsForm.addEventListener("input", markSettingsDraft);
  els.cfgCollectionLayout.addEventListener("change", changeCollectionLayout);
  els.settingsForm.addEventListener("change", (event) => {
    if (event.target === els.cfgFilterMode) changeDropboxFilterMode();
    if (event.target === els.cfgDropboxMode) renderDropboxSuffixEditor(true);
    if (!event.target.closest("[data-settings-independent]")) { markSettingsDraft(event); saveDownloadSettings(event); }
  });
  els.startupEnabled.addEventListener("change", updateStartupSettings);
  document.getElementById("tray-single").addEventListener("change", saveTraySettings);
  document.getElementById("tray-double").addEventListener("change", saveTraySettings);
  els.trackerPretendSeed.addEventListener("change", syncTrackerSeedControls);
  els.modalCloseBtn.addEventListener("click", closeModal);
  els.modalCancelBtn.addEventListener("click", closeModal);
  els.overlay.addEventListener("click", (event) => {
    if (event.target === els.overlay) closeModal();
  });
  document.addEventListener("keydown", onDocumentKeydown);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      cancelDialog();
      window.clearTimeout(pollTimer);
      stopTaskReads();
      return;
    }
    if (isNativeTaskWindow()) {
      refreshNativeTaskFormOnActivation();
      return;
    }
    refreshAndSchedule();
  });
  window.addEventListener("pagehide", () => { cancelDialog(); window.clearTimeout(pollTimer); stopTaskReads(); }, { once: true });
  window.addEventListener("hashchange", cancelDialog);

  els.downloadForm.addEventListener("submit", submitTask);
  bindNativeTaskPreferences();
  bindDownloadDrops();
  els.retryAllBtn.addEventListener("click", requeueAllErrorTasks);
  els.pauseQueueBtn.addEventListener("click", () => runQueueAction("pause"));
  els.resumeQueueBtn.addEventListener("click", () => runQueueAction("resume"));
  els.openDownloadsBtn.addEventListener("click", openDownloadsDirectory);
  els.clearDoneBtn.addEventListener("click", clearDone);
  els.tasksContainer.addEventListener("click", onTaskAction);
  els.tasksContainer.addEventListener("click", onTaskSort);
  bindTaskColumnSorting(els.tasksContainer, els.tasksWrap);
  els.tasksContainer.addEventListener("change", onTaskSelection);
  els.taskSearch.addEventListener("input", () => {
    document.getElementById("task-search-clear").hidden = !els.taskSearch.value;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(applyTaskSearch, 250);
  });
  els.taskSearch.addEventListener("search", applyTaskSearch);
  document.getElementById("task-search-clear").addEventListener("click", () => {
    els.taskSearch.value = "";
    applyTaskSearch();
    els.taskSearch.focus();
  });
  els.taskFilter.addEventListener("change", () => {
    currentFilter = els.taskFilter.value;
    resetTaskViewport();
    lastTaskRenderSignature = "";
    refreshAndSchedule(true);
  });
  if (nativeWindowRole === "main" || nativeWindowRole === "browser") initTaskViewport();
  els.batchPauseBtn.addEventListener("click", () => runSelectedAction("pause", "暂停"));
  els.batchCopyBtn.addEventListener("click", copySelectedTaskLinks);
  els.batchResumeBtn.addEventListener("click", () => runSelectedAction("resume", "继续"));
  els.batchRemoveBtn.addEventListener("click", () => runSelectedAction("remove", "移除", true));
  document.getElementById("batch-clear-btn").addEventListener("click", clearTaskSelection);
  els.batchToolbar.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); clearTaskSelection(); }
  });
  els.copyApiTokenBtn.addEventListener("click", copyAPIToken);
  els.tokenAuthEnabled.addEventListener("change", updateAuthSettings);
	els.moduleList.addEventListener("click", onModuleAction);
  els.autoUpdateTruedown.addEventListener("change", updateTrueDownAutoUpdate);
  document.getElementById("auto-update-next").addEventListener("change", updateNextAutoUpdate);
  els.cfgProxyMode.addEventListener("change", renderProxyMode);
  els.checkTruedownUpdateBtn.addEventListener("click", checkTrueDownUpdate);
	els.copyApplicationLogBtn.addEventListener("click", copyApplicationLog);
	els.clearApplicationLogBtn.addEventListener("click", clearApplicationLog);
	els.applicationLogEnabled.addEventListener("change", updateApplicationLogEnabled);
  els.restartTruedownUpdateBtn.addEventListener("click", restartForTrueDownUpdate);
  els.installNextEngineBtn.addEventListener("click", installNextEngine);
  els.selectStableEngineBtn.addEventListener("click", () => selectDownloadEngine("stable"));
  els.selectNextEngineBtn.addEventListener("click", () => selectDownloadEngine("next"));
  els.rollbackNextEngineBtn.addEventListener("click", () => selectDownloadEngine("previous-next"));
  els.dialogForm.addEventListener("submit", submitDialog);
  els.dialogCloseBtn.addEventListener("click", cancelDialog);
  els.dialogCancelBtn.addEventListener("click", cancelDialog);
  els.dialogOverlay.addEventListener("click", (event) => {
    if (event.target === els.dialogOverlay) cancelDialog();
  });
}

function applyTaskSearch() {
  window.clearTimeout(searchTimer);
  document.getElementById("task-search-clear").hidden = !els.taskSearch.value;
  const next = els.taskSearch.value.trim();
  if (next === currentSearch) return;
  currentSearch = next;
  resetTaskViewport();
  lastTaskRenderSignature = "";
  refreshAndSchedule(true);
}

function initTheme() {
  localStorage.removeItem(LEGACY_THEME_KEY);
  document.documentElement.removeAttribute("data-theme");
}

function onDocumentKeydown(event) {
  const activeOverlay = els.dialogOverlay.classList.contains("open") ? els.dialogOverlay :
    !isNativeTaskWindow() && els.overlay.classList.contains("open") ? els.overlay : null;
  if (!activeOverlay) {
    if (typeof currentPage !== "undefined" && currentPage === "tasks" && els.tasksWrap?.contains(event.target)) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && !event.target.matches("input:not([type=checkbox]), textarea, [contenteditable=true]")) {
        event.preventDefault();
        const checkbox = els.tasksContainer.querySelector("[data-select-page]");
        if (checkbox && !checkbox.disabled) { checkbox.checked = true; void onTaskSelection({ target: checkbox }); }
      } else if (event.key === "Escape") { event.preventDefault(); clearTaskSelection(); }
    }
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    if (activeOverlay === els.dialogOverlay) cancelDialog();
    else closeModal();
    return;
  }
  KDComponents.trapTabKey(event, activeOverlay);
}

async function openModal() {
  if (els.downloadForm.inert || els.newTaskBtn.getAttribute("aria-busy") === "true") return;
  if (typeof nativeWindowRole !== "undefined" && nativeWindowRole !== "browser") {
    KDComponents.setBusyState(els.newTaskBtn, true);
    try {
      await invokeNative("open_auxiliary", { kind: "new-task" });
    } catch (error) {
      showToast(`打开下载窗口失败：${error.message}`, "error");
    } finally {
      KDComponents.setBusyState(els.newTaskBtn, false);
    }
    return;
  }
  const returnFocus = document.activeElement;
  const epoch = routeEpoch;
  KDComponents.setBusyState(els.newTaskBtn, true);
  try {
    await Promise.all([loadServerTaskDefaults(), loadServerDownloadRules(), loadResolverModules()]);
  } catch (error) {
    showToast(`读取新任务默认值失败：${error.message}`, "error");
    return;
  } finally {
    KDComponents.setBusyState(els.newTaskBtn, false);
    if (epoch === routeEpoch && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }
  if (epoch !== routeEpoch) return;
  modalReturnFocus = returnFocus;
  configureTaskForm();
  els.overlay.classList.add("open");
  els.overlay.setAttribute("aria-hidden", "false");
  els.overlay.removeAttribute("inert");
  document.body.classList.add("modal-open");
  els.mLink.focus();
}

function configureTaskForm() {
	if (typeof refreshMediaCapabilities === "function" && !isNativeTaskWindow()) refreshMediaCapabilities();
	els.mTorrentFile.value = "";
	els.mTorrentFile.disabled = false;
  if (typeof updateTorrentSelection === "function") updateTorrentSelection();
  els.modalEyebrow.textContent = "新建下载";
  els.modalTitle.textContent = "新建下载任务";
  els.submitTaskBtn.textContent = "开始下载";
  els.mLink.rows = 3;
  els.mLink.placeholder = "https://example.com/file.zip\nmagnet:?xt=urn:btih:...\n可粘贴含多个链接的文字，自动提取并去重";
  els.mLink.onpaste = () => {
    setTimeout(() => {
      if (els.downloadForm.inert) return;
      try {
        const links = parseLinks(els.mLink.value);
        if (!links.length) return;
        els.mLink.value = links.join("\n");
        els.mLink.dispatchEvent(new Event("input", { bubbles: true }));
        showModalMsg(`已识别 ${links.length} 个链接，请确认后开始下载。`);
      } catch (error) { showModalMsg(error.message, true); }
    }, 0);
  };
  els.mName.disabled = false;
  els.mName.placeholder = "单个 HTTP(S) 任务可指定；多个链接自动命名";
  els.mFolder.placeholder = downloadSettings.folder || "留空使用默认下载目录";

}


function buildModuleOptions() {
  const options = {};
  if (isModuleInstalled("dropbox")) options.dropbox = {
    mode: downloadRules.dropboxMode,
    applyFilter: downloadRules.dropboxMode === "expand" && downloadRules.enabled,
  };
  if (isModuleInstalled("google-drive")) options["google-drive"] = {};
  if (isModuleInstalled("mediafire")) options.mediafire = {};
  if (isModuleInstalled("mega")) options.mega = {
    mode: downloadRules.megaMode,
    applyFilter: downloadRules.megaMode === "expand" && downloadRules.enabled,
  };
  return options;
}

function closeModal() {
  if (typeof cancelLinkProbe === "function") cancelLinkProbe();
  if (isNativeTaskWindow()) {
    invokeNative("close_auxiliary").catch((error) => showModalMsg(`关闭窗口失败：${error.message}`, true));
    return;
  }
  if (!els.overlay.classList.contains("open")) return;
  els.overlay.classList.remove("open");
  els.overlay.setAttribute("aria-hidden", "true");
  els.overlay.setAttribute("inert", "");
  syncModalScrollLock();
  showModalMsg("");
  if (modalReturnFocus instanceof HTMLElement && modalReturnFocus.isConnected) {
    modalReturnFocus.focus();
  }
  modalReturnFocus = null;
}

function showDialog({
  title,
  message,
  eyebrow = "确认操作",
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  inputLabel = "",
  inputType = "text",
  validate = null,
}) {
  if (dialogResolver) throw new Error("已有对话框正在等待处理");
  dialogReturnFocus = document.activeElement;
  dialogHasInput = Boolean(inputLabel);
  dialogValidator = validate;
  els.dialogEyebrow.textContent = eyebrow;
  els.dialogTitle.textContent = title;
  els.dialogMessage.textContent = message;
  els.dialogConfirmBtn.textContent = confirmLabel;
  els.dialogCancelBtn.textContent = cancelLabel;
  els.dialogConfirmBtn.className = `kd-button ${danger ? "danger" : "primary"}`;
  els.dialogInputField.hidden = !dialogHasInput;
  els.dialogInputLabel.textContent = inputLabel;
  els.dialogInput.type = inputType;
  els.dialogInput.value = "";
  els.dialogError.hidden = true;
  els.dialogError.textContent = "";
  els.dialogOverlay.classList.add("open");
  els.dialogOverlay.setAttribute("aria-hidden", "false");
  els.dialogOverlay.removeAttribute("inert");
  dialogInertRoots = [...document.body.children]
    .filter(element => element !== els.dialogOverlay && !element.matches("script, .native-titlebar") && !element.inert);
  dialogInertRoots.forEach(element => { element.inert = true; });
  document.body.classList.add("modal-open");
  (dialogHasInput ? els.dialogInput : danger ? els.dialogCancelBtn : els.dialogConfirmBtn).focus();
  return new Promise((resolve) => { dialogResolver = resolve; });
}

function submitDialog(event) {
  event.preventDefault();
  const value = dialogHasInput ? els.dialogInput.value : true;
  const error = dialogValidator ? dialogValidator(value) : "";
  if (error) {
    els.dialogError.textContent = error;
    els.dialogError.hidden = false;
    els.dialogInput.focus();
    return;
  }
  settleDialog(value);
}

function cancelDialog() {
  if (window.__TAURI__?.core?.invoke) invokeNative("confirmation_cancel").catch(() => {});
  settleDialog(dialogHasInput ? null : false);
}

function settleDialog(value) {
  if (!dialogResolver) return;
  const resolve = dialogResolver;
  dialogResolver = null;
  dialogValidator = null;
  els.dialogOverlay.classList.remove("open");
  els.dialogOverlay.setAttribute("aria-hidden", "true");
  els.dialogOverlay.setAttribute("inert", "");
  dialogInertRoots.forEach(element => { element.inert = false; });
  dialogInertRoots = [];
  els.dialogInput.value = "";
  syncModalScrollLock();
  if (dialogReturnFocus instanceof HTMLElement && dialogReturnFocus.isConnected) {
    dialogReturnFocus.focus();
  }
  dialogReturnFocus = null;
  resolve(value);
}

async function confirmAction(options) {
  if (window.__TAURI__?.core?.invoke) {
    const { title, message, confirmLabel = "确认", cancelLabel = "取消", danger = false,
      kind = danger ? "warning" : "info" } = options;
    const translate = (value, fragments = false) => window.TrueDownI18n?.t(value, fragments) ?? value;
    try {
      return await invokeNative("confirm_action", {
        options: {
          title: translate(title, true),
          message: translate(message, true),
          confirmLabel: translate(confirmLabel),
          cancelLabel: translate(cancelLabel), kind,
        },
      });
    } catch (error) {
      showToast(`无法打开确认窗口：${error.message || error}`, "error");
      return false;
    }
  }
  return showDialog(options);
}

function syncModalScrollLock() {
  document.body.classList.toggle("modal-open", [els.overlay, els.dialogOverlay]
    .some((overlay) => overlay.classList.contains("open")));
}

async function submitTask(event) {
  event.preventDefault();
  if (els.downloadForm.inert) return;
  if (isNativeTaskWindow() && !nativeTaskFormReady) {
    await initNativeTaskForm();
    return;
  }
  const torrentFile = els.mTorrentFile.files?.[0] || null;
  let links;
  try {
    links = parseLinks(els.mLink.value);
  } catch (error) {
    showModalMsg(error.message, true);
    return;
  }
  if (!links.length && !torrentFile) {
    showModalMsg("请填写下载链接、Magnet，或选择 .torrent 文件", true);
    return;
  }
  if (links.length && torrentFile) {
    showModalMsg("链接和 .torrent 文件只能选择一种来源", true);
    return;
  }
  if (torrentFile && torrentFile.size > 4 * 1024 * 1024) {
    showModalMsg(".torrent 文件不能超过 4 MiB", true);
    return;
  }

  if (isNativeTaskWindow()) {
    // Singleton windows retain explicit draft fields, while blank fields must
    // inherit the preferences currently saved in the separate Settings window.
    setSubmitting(true);
    try {
      await refreshNativeTaskPreferences();
    } catch (error) {
      showModalMsg(`读取当前下载默认值失败：${error.message}`, true);
      return;
    } finally {
      setSubmitting(false);
    }
  }

  let transport;
  try {
    transport = buildTaskTransport();
  } catch {
    showModalMsg("Headers JSON 格式错误", true);
    return;
  }

  const sharedBody = {
    ...transport,
    folder: emptyToUndefined(els.mFolder.value) || emptyToUndefined(downloadSettings.folder),
    name: links.length === 1 ? emptyToUndefined(els.mName.value) : undefined,
    queueId: optionalInt("mQueueid") || undefined,
	moduleOptions: buildModuleOptions(),
  };

  try {
    const media = typeof selectedMediaOptions === "function" ? selectedMediaOptions() : null;
    if (media) {
      if (torrentFile || links.some(isBitTorrentLink)) throw new Error("媒体下载只接受 HTTP(S) 链接");
      sharedBody.opts.media = media;
      sharedBody.moduleOptions = {};
    }
  } catch (error) { showModalMsg(error.message, true); return; }

  setSubmitting(true);
  try {
    if (torrentFile) {
      const torrentBase64 = await fileToBase64(torrentFile);
      const result = await requestText("/start-bt-download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          torrentBase64,
          folder: sharedBody.folder,
          opts: sharedBody.opts,
        }),
      });
      if (!isNativeTaskWindow()) await loadTasks({ force: true });
      const message = result.includes("DUPLICATE") ? "已复用现有 Torrent 任务" : "Torrent 任务已创建";
      els.mTorrentFile.value = "";
      if (typeof updateTorrentSelection === "function") updateTorrentSelection();
      if (isNativeTaskWindow()) await finishNativeTaskForm(message);
      else { closeModal(); showToast(message); }
      return;
    }
    const outcomes = await mapLimitSettled(links, 8, (link) =>
      requestText(isBitTorrentLink(link) ? "/start-bt-download" : "/start-headless-download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isBitTorrentLink(link)
          ? buildBitTorrentStartBody(link, sharedBody)
          : buildStartBody(link, sharedBody)),
      }),
    );
    const created = outcomes.filter((outcome) => outcome.status === "fulfilled").map((outcome) => outcome.value);
    const failed = outcomes.filter((outcome) => outcome.status === "rejected");
    const duplicateCount = created.filter((text) => text.includes("DUPLICATE")).length;
    const forwardedCount = created.filter((text) => text.startsWith("OK FORWARD ")).length;
    if (!isNativeTaskWindow()) await loadTasks({ force: true });
    if (failed.length) {
      els.mLink.value = failed.map((outcome) => outcome.item).join("\n");
      showModalMsg(
        forwardedCount
          ? `已登记 ${forwardedCount} 项转发，失败 ${failed.length} 项：${failed[0].reason?.message || "请求失败"}`
          : `已创建 ${created.length} 项，失败 ${failed.length} 项：${failed[0].reason?.message || "请求失败"}`,
        true,
      );
      return;
    }
    const summary = duplicateCount
      ? `已接收 ${created.length} 项，其中 ${duplicateCount} 项复用原记录并检查更新`
      : `已创建 ${created.length} 个任务`;
    const message = forwardedCount
      ? TrueDownI18n.format("已登记 {0} 项局域网转发，可在设置中查看回执", forwardedCount)
      : links.length === 1
      ? formatStartOutcome(created[0], duplicateCount > 0)
      : summary;
    els.mLink.value = "";
    if (isNativeTaskWindow()) await finishNativeTaskForm(message);
    else { closeModal(); showToast(message); }
  } catch (error) {
    showModalMsg(`创建失败：${error.message}`, true);
  } finally {
    setSubmitting(false);
    schedulePoll();
  }
}

function setSubmitting(isSubmitting) {
  if (isSubmitting && typeof cancelLinkProbe === "function") cancelLinkProbe();
  els.downloadForm.inert = isSubmitting;
  els.downloadForm.setAttribute("aria-busy", String(isSubmitting));
  KDComponents.setBusyState(els.submitTaskBtn, isSubmitting);
  els.submitTaskBtn.textContent = isSubmitting ? "提交中…" : "开始下载";
}

function formatStartOutcome(value, duplicate) {
  const folder = /^OK\s+(\d+)\s+FILES(?:\s+(\d+)\s+FILTERED)?(?:\s+(\d+)\s+DUPLICATE)?$/.exec(value);
  if (folder) {
    const filtered = Number(folder[2] || 0);
    const duplicates = Number(folder[3] || 0);
    return `目录解析完成：加入 ${folder[1]} 个文件${filtered ? `，过滤 ${filtered} 个` : ""}${duplicates ? `，复用 ${duplicates} 个续传任务` : ""}`;
  }
  if (duplicate) return "已复用原记录并检查更新";
  const task = /^OK\s+(\d+)$/.exec(value.trim());
  return task ? `已创建任务 #${task[1]}` : "任务已创建";
}

function buildStartBody(link, sharedBody) {
  return {
    downloadSource: { link, headers: sharedBody.headers, downloadPage: sharedBody.downloadPage },
    folder: sharedBody.folder,
    name: sharedBody.name,
    queueId: sharedBody.queueId,
    opts: sharedBody.opts,
	moduleOptions: sharedBody.moduleOptions,
  };
}

function buildOpts(prefix) {
  const extraFromModal = lines(`${prefix}Extra`);
  return {
    connections: optionalInt(`${prefix}Conns`) || downloadSettings.connections,
    maxSpeedBps: optionalIntAllowZero(`${prefix}Speed`, settingsSpeedBps()),
    maxTries: optionalInt(`${prefix}Tries`) || downloadSettings.maxTries,
    retryWait: optionalInt(`${prefix}Wait`) || downloadSettings.retryWait,
    extraArgs: extraFromModal.length ? extraFromModal : settingsExtraArgs(),
    proxyMode: downloadSettings.proxyMode,
  };
}

function buildTaskTransport() {
  const headers = mergeHeaders(parseHeaders(downloadSettings.headers), parseHeaders(els.mHeaders.value));
  if (downloadSettings.userAgent && !hasHeader(headers, "user-agent")) headers["User-Agent"] = downloadSettings.userAgent;
  return {
    headers,
    downloadPage: emptyToUndefined(els.mReferer.value) || emptyToUndefined(downloadSettings.referer),
    opts: buildOpts("m"),
  };
}

async function onTaskAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const id = Number(button.dataset.id);
  const action = button.dataset.action;
  if (action === "details") {
    await openTaskDetails(id);
    return;
  }
  if (action === "copy-link") {
    await copyTaskLink(button.dataset.link || taskLinkByID.get(id) || "");
    return;
  }
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (activeTaskActions.has(id)) return;
  setTaskActionBusy(id, true);
  try {
    const update = updateTaskIDs.has(id) || (taskDetailData?.id === id && taskDetailData.updateDownload === true);
    if (update && !await confirmUpdateTaskAction(action)) return;
    if (action === "requeue") {
      await runTaskAction("requeue", id, "任务已重新排队。");
    }
    if (action === "pause") await runTaskAction("pause", id, "任务已暂停。");
    if (action === "resume") await runTaskAction("resume", id, "任务已继续。");
    if (action === "finish-media") await runTaskAction("finish-media", id, "正在结束录制并保存文件，请等待完成。");
    if (action === "preview") await invokeNative("open_task_preview", { id });
    if (action === "open-file") {
      await requestText(`/tasks/open-file?id=${encodeURIComponent(id)}`, { method: "POST" });
      showToast("已打开下载文件。");
    }
    if (action === "open-folder") {
      await requestText(`/tasks/open-folder?id=${encodeURIComponent(id)}`, { method: "POST" });
      showToast("已打开任务下载目录。");
    }
    if (action === "remove") {
      const status = taskStatusByID.get(id) ?? (taskDetailData?.id === id ? taskDetailData.status : undefined);
      if (!update && status !== "done" && !await confirmAction({
        title: "移除下载任务",
        message: "正在下载的任务会停止，并删除未完成文件。此操作无法撤销。",
        confirmLabel: "移除任务",
        danger: true,
      })) return;
      await runTaskAction("remove", id, "任务已移除。");
    }
  } catch (error) {
    showToast(`操作失败：${error.message}`, "error");
  } finally {
    setTaskActionBusy(id, false);
  }
}

async function confirmUpdateTaskAction(action) {
  const options = {
    pause: { title: "暂停更新下载", message: "暂停后，可从侧栏或任务列表继续下载更新。", confirmLabel: "暂停更新" },
    remove: { title: "移除更新下载", message: "将移除任务并删除未完成的更新文件。已就绪的版本会保留。", confirmLabel: "移除更新", danger: true },
    requeue: { title: "重新下载更新文件", message: "此操作仅重试原文件。要安装最新版本，请在设置中检查更新。", confirmLabel: "重试下载", kind: "warning" },
  }[action];
  return !options || await confirmAction(options);
}

function clearTaskSelection() {
  taskSelectionSerial++;
  taskSelectionLoading = false;
  resetTaskSelectionSnapshot();
  els.tasksWrap.focus({ preventScroll: true });
  syncSelectionControls();
}

function rememberTaskMetadata(task) {
  taskStatusByID.set(task.id, task.status);
  taskLinkByID.set(task.id, task.link || "");
  if (task.updateDownload === true) updateTaskIDs.add(task.id); else updateTaskIDs.delete(task.id);
}

function resetTaskSelectionSnapshot() {
  selectedTaskIDs.clear();
  taskStatusByID.clear();
  taskLinkByID.clear();
  updateTaskIDs.clear();
  currentTasks.forEach(rememberTaskMetadata);
}

async function runTaskAction(action, id, successMessage) {
  const result = await requestJSON("/tasks/batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ids: [id] }),
  });
  if (result.failed?.length) throw new Error(result.failed[0].error || "操作失败");
  if (action === "remove") {
    selectedTaskIDs.delete(id);
    taskStatusByID.delete(id);
    taskLinkByID.delete(id);
    updateTaskIDs.delete(id);
    syncSelectionControls();
  }
  showToast(successMessage);
  if (currentPage === "tasks") await loadTasks({ force: true });
  if (currentPage === "task") await loadTaskDetails();
}

function setTaskActionBusy(id, busy) {
  if (busy) activeTaskActions.add(id);
  else activeTaskActions.delete(id);
  const selector = `button[data-id="${id}"]`;
  els.tasksContainer.querySelectorAll(selector).forEach((control) => KDComponents.setBusyState(control, busy));
  els.taskDetailActions?.querySelectorAll(selector).forEach((control) => KDComponents.setBusyState(control, busy));
}

async function onTaskSelection(event) {
  if (taskBatchRunning) return;
  const checkbox = event.target;
  if (checkbox.matches("[data-select-page]")) {
    if (!checkbox.checked) { clearTaskSelection(); return; }
    const serial = ++taskSelectionSerial;
    const scope = taskSelectionScope();
    taskSelectionLoading = true;
    syncSelectionControls();
    try {
      const params = new URLSearchParams({ status: currentFilter, search: currentSearch, category: currentCategory });
      if (currentModule) params.set("module", currentModule);
      const result = await requestJSON(`/tasks/selection?${params}`);
      if (serial !== taskSelectionSerial || scope !== taskSelectionScope() || currentPage !== "tasks") return;
      resetTaskSelectionSnapshot();
      for (const task of result.tasks) {
        selectedTaskIDs.add(task.id);
        rememberTaskMetadata(task);
      }
    } catch (error) {
      if (serial === taskSelectionSerial) showToast(`全选失败：${error.message}`, "error");
    } finally {
      if (serial === taskSelectionSerial) { taskSelectionLoading = false; syncSelectionControls(); }
    }
    return;
  }
  if (!checkbox.matches("[data-select-task]")) return;
  const id = Number(checkbox.value);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (checkbox.checked && selectedTaskIDs.size >= MAX_SELECTED_TASKS) {
    checkbox.checked = false;
    showToast(`最多选择 ${MAX_SELECTED_TASKS} 个任务。`, "error");
    return;
  }
  if (checkbox.checked) selectedTaskIDs.add(id);
  else selectedTaskIDs.delete(id);
  syncSelectionControls();
}

async function runSelectedAction(action, label, requiresConfirmation = false) {
  if (taskSelectionLoading || taskBatchRunning) return;
  const ids = [...selectedTaskIDs];
  if (!ids.length) {
    showToast("请先选择任务。", "error");
    return;
  }
  const includesUpdate = ids.some(id => updateTaskIDs.has(id));
  if (includesUpdate && action === "pause" && !await confirmUpdateTaskAction(action)) return;
  if (requiresConfirmation && !await confirmAction({
    title: `移除 ${ids.length} 个任务`,
    message: "将停止所选任务，删除未完成的文件并保留已完成的文件。" + (includesUpdate ? "已就绪的更新会保留，可在设置中重新下载中断的更新。" : ""),
    confirmLabel: "批量移除",
    danger: true,
  })) return;
  setBatchBusy(true);
  try {
    let succeeded = 0, failed = 0, firstFailure;
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const batch = await requestJSON("/tasks/batch", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ids: ids.slice(offset, offset + 1000) }),
      });
      succeeded += batch.succeeded?.length || 0;
      failed += batch.failed?.length || 0;
      firstFailure ??= batch.failed?.[0];
      if (action === "remove") for (const id of batch.succeeded || []) {
        selectedTaskIDs.delete(id);
        taskStatusByID.delete(id);
        taskLinkByID.delete(id);
        updateTaskIDs.delete(id);
      }
      taskBatchProgress = `已处理 ${Math.min(offset + 1000, ids.length)} / ${ids.length} 项`;
      renderBatchCount(taskBatchProgress);
    }
    const detail = firstFailure ? `；${firstFailure.error}` : "";
    showToast(`${label}成功 ${succeeded} 项${failed ? `，失败 ${failed} 项${detail}` : ""}`, failed ? "error" : "success");
  } catch (error) {
    showToast(`${label}中断${taskBatchProgress ? `（${taskBatchProgress}）` : ""}：${error.message}；请检查任务状态后再操作。`, "error");
  } finally {
    setBatchBusy(false);
    await loadTasks({ force: true });
    schedulePoll();
  }
}

function setBatchBusy(busy) {
  taskBatchRunning = busy;
  if (!busy) taskBatchProgress = "";
  [els.batchPauseBtn, els.batchResumeBtn, els.batchRemoveBtn, els.batchCopyBtn].forEach((button) => {
    KDComponents.setBusyState(button, busy);
  });
  syncSelectionControls();
}

async function runQueueAction(action) {
  const pause = action === "pause";
  const button = pause ? els.pauseQueueBtn : els.resumeQueueBtn;
  KDComponents.setBusyState(button, true);
  try {
    if (pause) {
      // Queue actions affect tasks outside the current viewport and filters.
      const state = normalizeSystemUpdateState(await requestJSON("/system/update"));
      if (state.busy && ["queued", "downloading"].includes(state.download?.status)
          && !await confirmUpdateTaskAction("pause")) return;
    }
    const result = await requestJSON(`/queue/${action}`, { method: "POST" });
    const succeeded = result.succeeded?.length || 0;
    const failed = result.failed?.length || 0;
    const verb = pause ? "暂停" : "恢复";
    showToast(`${verb}队列：成功 ${succeeded} 项${failed ? `，失败 ${failed} 项` : ""}`, failed ? "error" : "success");
    await loadTasks({ force: true });
  } catch (error) {
    showToast(`队列操作失败：${error.message}`, "error");
  } finally {
    KDComponents.setBusyState(button, false, { manageDisabled: false });
    updateMetrics(currentSummary);
    schedulePoll();
  }
}

async function openDownloadsDirectory() {
  KDComponents.setBusyState(els.openDownloadsBtn, true);
  try {
    await requestText("/system/open-downloads", { method: "POST" });
    showToast("已打开 TrueDown 下载目录。");
  } catch (error) {
    showToast(`无法打开下载目录：${error.message}`, "error");
  } finally {
    KDComponents.setBusyState(els.openDownloadsBtn, false);
  }
}

async function requeueAllErrorTasks() {
  if (els.retryAllBtn.getAttribute("aria-busy") === "true") return;
  if (!currentSummary.error) {
    showToast("没有需要重试的任务。");
    return;
  }
  KDComponents.setBusyState(els.retryAllBtn, true);
  try {
    let succeeded = 0;
    let failed = 0;
    let remaining = currentSummary.error;
    while (remaining > 0) {
      const result = await requestJSON("/tasks/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "requeue-errors", ids: [] }),
      });
      const batchSucceeded = result.succeeded?.length || 0;
      const batchFailed = result.failed?.length || 0;
      succeeded += batchSucceeded;
      failed += batchFailed;
      remaining = safeCount(result.remaining);
      if (batchFailed || batchSucceeded === 0) break;
    }
    const remainingText = remaining ? `，仍有 ${remaining} 个待处理` : "";
    showToast(`已重新排队 ${succeeded} 个任务${failed ? `，失败 ${failed} 个` : ""}${remainingText}`, failed || remaining ? "error" : "success");
    await loadTasks({ force: true });
  } catch (error) {
    showToast(`重试失败：${error.message}`, "error");
  } finally {
    KDComponents.setBusyState(els.retryAllBtn, false, { manageDisabled: false });
    updateMetrics(currentSummary);
    schedulePoll();
  }
}

async function clearDone() {
  if (!currentSummary.done) {
    showToast("没有已完成任务可清理。");
    return;
  }
  try {
    const result = await requestText("/tasks/clear-done", { method: "POST" });
    taskSelectionSerial++;
    taskSelectionLoading = false;
    resetTaskSelectionSnapshot();
    syncSelectionControls();
    const cleared = /^OK\s+(\d+)$/.exec(result.trim());
    showToast(cleared ? `已清除 ${cleared[1]} 条已完成任务记录` : "已清除已完成任务记录");
    await loadTasks({ force: true });
  } catch (error) {
    showToast(`清理失败：${error.message}`, "error");
  } finally {
    schedulePoll();
  }
}

async function refreshAndSchedule(force = false) {
  window.clearTimeout(pollTimer);
  await loadTasks({ force });
  schedulePoll();
}

function schedulePoll() {
  window.clearTimeout(pollTimer);
  if (document.hidden || currentPage !== "tasks") return;
  const active = currentSummary.queued + currentSummary.downloading > 0;
  pollTimer = window.setTimeout(refreshAndSchedule, taskChangeReady ? IDLE_POLL_INTERVAL_MS : active ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS);
  watchTaskChanges();
}

async function loadTasks({ force = false, viewport = false } = {}) {
  if (currentPage !== "tasks" || document.hidden) return false;
  if (els.tasksWrap.dataset.loading !== "false") KDComponents.setPageLoading(els.tasksWrap, true, { variant: "list" });
  const epoch = routeEpoch;
  const url = taskPageURL();
  if (taskLoadTarget?.url === url && taskLoadTarget.epoch === epoch && (!force || taskLoadTarget.force)) {
    if (force) taskLoadTarget.refreshAgain = true;
    return loadTasksPromise;
  }
  if (force) taskPages.invalidate();
  const serial = ++taskLoadSerial;
  const current = () => serial === taskLoadSerial && epoch === routeEpoch && currentPage === "tasks" && !document.hidden && url === taskPageURL();
  taskLoadTarget = { url, epoch, force };
  const cached = viewport && taskPages.peek(url);
  if (cached && !applyTaskPage(cached.page, url)) { taskLoadTarget = null; return loadTasks(); }
  const pending = (async () => {
    try {
      const entry = await (cached && Date.now() - cached.time < 500 ? cached : taskPages.request(url));
      if (!current() || !entry) return false;
      if (taskLoadTarget.refreshAgain) { taskLoadTarget = null; return loadTasks({ force: true }); }
      if (entry !== cached && !applyTaskPage(entry.page, url)) {
        taskLoadTarget = null;
        return loadTasks();
      }
      if (entry !== cached) workspaceChart.sample(currentSummary.downloading ? entry.page.epoch || "queue" : null,
        currentSummary.downloadSpeed, workspaceDownloadLimitBps);
      prefetchTaskViewport();
      return true;
    } catch (error) {
      if (!current()) return false;
      console.error("loadTasks:", error);
      if (currentPage === "tasks" && els.taskLoadStatus) {
        els.taskLoadStatus.textContent = `连接暂时不可用，正在自动重试：${error.message}`;
        els.taskLoadStatus.hidden = false;
      }
      return false;
    } finally {
      if (serial === taskLoadSerial) { loadTasksPromise = null; taskLoadTarget = null; }
    }
  })();
  loadTasksPromise = pending;
  return pending;
}

function applyTaskPage(page, url) {
  if (els.taskLoadStatus) els.taskLoadStatus.hidden = true;
  const overview = taskPages.overview || page;
  if (overview.groups) {
    applyFileGroups(overview.groups);
    if (currentCategory && !overview.groups.groups.some(group => group.id === currentCategory)) {
      currentCategory = "";
      resetTaskViewport();
      updateTaskNavigation();
      return false;
    }
  }
  currentTotal = safeCount(page.total);
  currentSummary = normalizeSummary(overview.summary);
  observeWorkspaceCompletions(currentSummary.done, overview.epoch);
  if (currentOffset >= currentTotal && currentOffset > 0) {
    currentOffset = Math.max(0, currentTotal - PAGE_SIZE);
    return false;
  }
  KDComponents.setPageLoading(els.tasksWrap, false, { variant: "list" });
  renderTasks(page.tasks, page.epoch);
  if (Number.isSafeInteger(page.revision)) taskRenderedRevision = page.revision;
  restoreTaskReturnFocus();
  updateMetrics(currentSummary);
  return true;
}

function watchTaskChanges() {
  if (taskChangePromise || taskChangeTimer || taskRenderedRevision < 0 || currentPage !== "tasks" || document.hidden) return;
  const after = taskRenderedRevision;
  taskChangePromise = requestJSON(`/tasks/changes?after=${after}`).then(async result => {
    if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error("Invalid task revision");
    taskChangeReady = true;
    if (currentPage !== "tasks" || document.hidden) return;
    if (result.revision !== taskRenderedRevision && !await loadTasks()) taskChangeReady = false;
  }).catch(() => { taskChangeReady = false; }).finally(() => {
    taskChangePromise = null;
    if (currentPage !== "tasks" || document.hidden) return;
    // Coalesce bursts and back off failures; never spin against a stale body.
    taskChangeTimer = window.setTimeout(() => { taskChangeTimer = 0; watchTaskChanges(); }, taskChangeReady ? 100 : ACTIVE_POLL_INTERVAL_MS);
  });
}

function stopTaskReads() {
  workspaceChart.clear();
  taskLoadSerial++;
  taskLoadTarget = null;
  loadTasksPromise = null;
  taskPages.invalidate({ keepCache: true });
  window.clearTimeout(taskChangeTimer);
  taskChangeTimer = 0;
}

function taskPageURL(offset = currentOffset) {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String(offset),
    status: currentFilter,
    sort: currentSort,
    order: currentSortOrder,
  });
  if (currentSearch) params.set("search", currentSearch);
  if (currentCategory) params.set("category", currentCategory);
  if (currentModule) params.set("module", currentModule);
  return `/tasks?${params}`;
}

function renderTasks(tasks, epoch = "") {
  const scope = JSON.stringify([
    epoch, currentOffset, currentTotal, currentFilter, currentCategory, currentModule,
    fileGroupsState.revision, currentSearch, currentSort, currentSortOrder,
  ]);
  // The page store reuses the row array for 304 and rowsUnchanged responses.
  if (lastTaskRenderSignature && scope === lastTaskRenderScope && tasks === currentTasks) return;
  const focused = document.activeElement;
  const focusKey = els.tasksContainer.contains(focused) ? taskControlKey(focused) : "";
  for (const { id } of currentTasks) {
    if (!selectedTaskIDs.has(id)) { taskStatusByID.delete(id); taskLinkByID.delete(id); updateTaskIDs.delete(id); }
  }
  tasks.forEach(rememberTaskMetadata);
  currentTasks = tasks;
  lastTaskRenderScope = scope;
  const signature = scope + JSON.stringify(tasks.map((task) => Number.isSafeInteger(task.revision)
    ? [task.id, task.revision, task.media, task.requiresMediaEngine] : [
    task.id, task.status, task.outputName, task.name, task.folder, task.link, task.progress, task.error, task.category, task.totalLength, task.sizeHint, task.completedLength, task.downloadSpeed, task.createdAt, task.updateDownload, task.media, task.requiresMediaEngine,
  ]));
  if (signature === lastTaskRenderSignature) {
    syncSelectionControls();
    return;
  }
  lastTaskRenderSignature = signature;

  if (!currentTasks.length) {
    els.tasksContainer.innerHTML = emptyMarkup();
    els.tasksWrap.removeAttribute("data-overflow-left");
    els.tasksWrap.removeAttribute("data-overflow-right");
    syncSelectionControls();
    if (focusKey) els.taskSearch.focus({ preventScroll: true });
    return;
  }
  let table = els.tasksContainer.querySelector(".tasks-table");
  if (!table) {
    const spacer = '<tbody class="task-spacer" aria-hidden="true"><tr><td class="select-cell"></td><td class="spacer-data"></td><td class="task-actions-cell"></td></tr></tbody>';
    els.tasksContainer.innerHTML = `
    <table class="tasks-table">
      <colgroup>
        <col class="col-select">${taskColumnOrder.map(field => `<col class="col-${field}">`).join("")}<col class="col-fill"><col class="col-actions">
      </colgroup>
      <thead><tr>
        <th scope="col" class="select-cell"><input type="checkbox" data-select-page aria-label="全选当前筛选结果中的任务"></th>
        ${taskColumnOrder.map(field => sortableHeading(field, taskSortColumns[field])).join("")}
        <th class="col-fill" aria-hidden="true"></th>
        <th scope="col" class="task-actions-cell task-actions-heading"><span>操作</span></th>
      </tr></thead>
      ${spacer}<tbody class="task-rows"></tbody>${spacer}
    </table>`;
    table = els.tasksContainer.querySelector(".tasks-table");
    window.TrueDownI18n?.localize(table.tHead);
    applyTaskColumnLayout(table);
  }
  const sortKey = `${currentSort}:${currentSortOrder}`;
  if (table.dataset.sort !== sortKey) {
    for (const button of table.querySelectorAll("button[data-sort-field]")) {
      const field = button.dataset.sortField;
      const heading = button.closest("th");
      const active = currentSort === field;
      if (active) heading.setAttribute("aria-sort", currentSortOrder === "asc" ? "ascending" : "descending");
      else heading.removeAttribute("aria-sort");
      button.dataset.sortOrder = active ? currentSortOrder : "none";
      const icon = active ? currentSortOrder === "asc" ? "arrow-up" : "arrow-down" : "arrow-up-down";
      button.querySelector("use").setAttribute("href", `/icons.svg#icon-${icon}`);
      button.setAttribute("aria-label", `按${taskSortColumns[field]}${active && currentSortOrder === "asc" ? "降序" : "升序"}排列`);
    }
    table.dataset.sort = sortKey;
  }
  reconcileTaskRows(table.querySelector(".task-rows"), currentTasks, epoch, fileGroupsState.revision);
  updateTaskViewport(table);
  syncSelectionControls();
  if (focusKey && document.activeElement !== focused) {
    const controls = Array.from(els.tasksContainer.querySelectorAll("button, input"));
    const nextFocus = controls.find((control) => taskControlKey(control) === focusKey)
      || els.tasksWrap;
    nextFocus?.focus({ preventScroll: true });
  }
}

function taskControlKey(control) {
  if (!control?.dataset) return "";
  if (control.dataset.sortField) return `sort:${control.dataset.sortField}`;
  if (control.dataset.selectPage !== undefined) return "page";
  const taskID = control.closest("[data-task-id]")?.dataset.taskId;
  if (!taskID) return "";
  if (control.dataset.taskMenu !== undefined) return JSON.stringify([taskID, "menu"]);
  return JSON.stringify([taskID, control.dataset.action || "select"]);
}

function sortableHeading(field, label) {
  const active = currentSort === field;
  const ariaSort = active ? ` aria-sort="${currentSortOrder === "desc" ? "descending" : "ascending"}"` : "";
  const order = active ? currentSortOrder : "none";
  const icon = order === "asc" ? "arrow-up" : order === "desc" ? "arrow-down" : "arrow-up-down";
  return `<th scope="col" class="task-heading-${field} col-${field}" data-task-column="${field}"${ariaSort}><button class="sort-button" type="button" data-sort-field="${field}" data-sort-order="${order}" data-tooltip="拖动以调整列顺序" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" aria-label="按${label}${active && currentSortOrder === "asc" ? "降序" : "升序"}排列">${label}<span class="sort-indicator" aria-hidden="true">${iconMarkup(icon)}</span></button><span class="task-resizer" role="separator" aria-orientation="vertical" aria-label="调整${label}列宽" tabindex="0"></span></th>`;
}

function onTaskSort(event) {
  const button = event.target.closest("button[data-sort-field]");
  if (!button) return;
  const field = button.dataset.sortField;
  if (!Object.hasOwn(taskSortColumns, field)) return;
  if (currentSort === field) {
    currentSortOrder = currentSortOrder === "asc" ? "desc" : "asc";
  } else {
    currentSort = field;
    currentSortOrder = "asc";
  }
  resetTaskViewport();
  lastTaskRenderSignature = "";
  refreshAndSchedule(true);
}

function taskNameLabels(preview, name) {
  return {
    open: TrueDownI18n.format(preview ? "预览文件：{0}" : "任务详情：{0}", name),
    select: TrueDownI18n.format("选择任务 {0}", name),
  };
}

function taskRow(task) {
  const status = statusMeta[task.status] ? task.status : "queued";
  const statusLabel = statusMeta[status].label;
  const progress = task.error ? `! ${formatTaskError(task)}` : task.progress || "-";
  const fileName = task.outputName || task.name || `任务 #${task.id}`;
  const names = taskNameLabels(status === "done", fileName);
  const category = taskCategoryMeta(task.category);
  const actions = [];
  if (status === "done") actions.push(actionButton("preview", task.id, "预览文件", false, "search"), actionButton("open-file", task.id, "打开文件", false, "file"));
  actions.push(actionButton("open-folder", task.id, "打开下载目录", false, "folder-open"));
  if (status === "done") actions.push(actionButton("details", task.id, "任务详情", false, "info"));
  if (status === "error") actions.push(actionButton("requeue", task.id, "重试", false, "retry"));
  if (status === "queued" || status === "downloading") actions.push(actionButton("pause", task.id, "暂停", false, "pause"));
  if (status === "paused") actions.push(actionButton("resume", task.id, "继续", false, "play"));
  actions.push(actionButton("remove", task.id, "移除", true, "trash"));
  const cells = {
    file: `<td class="col-file"><div class="task-file-cell">${iconMarkup(task.updateDownload ? "refresh" : category.icon)}<div><button class="task-name task-name-button" type="button" data-action="${status === "done" ? "preview" : "details"}" data-id="${task.id}" aria-label="${esc(names.open)}" data-tooltip="${esc(fileName)}"><td-file-name aria-hidden="true">${esc(fileName)}</td-file-name></button><div class="task-folder"${!task.updateDownload && category.userNamed ? " data-i18n-ignore" : ""}>${task.updateDownload ? '<span class="update-task-label">应用更新</span> · ' + (status === "done" ? '下载完成，安装状态见设置' : status === "error" ? '请从设置重新发起' : '下载后自动校验') : esc(category.label)}</div></div></div></td>`,
    status: `<td class="col-status"><span class="status-badge status-${status}" data-tooltip="${statusLabel}"><span class="status-label">${statusLabel}</span></span></td>`,
    progress: `<td class="col-progress"><div class="progress-line" data-tooltip="${esc(progress)}">${esc(taskProgressLabel(task))}</div><progress class="task-progress" max="100" value="${taskProgressPercent(task)}" aria-label="下载进度"></progress></td>`,
    size: `<td class="col-size task-size">${taskBytes(task.totalLength || task.sizeHint)}</td>`,
    speed: `<td class="col-speed task-speed">${taskSpeed(task)}</td>`,
    remaining: `<td class="col-remaining task-remaining">${taskRemaining(task)}</td>`,
    created: `<td class="col-created task-created">${esc(taskDate(task.createdAt))}</td>`,
  };
  return `
    <tr data-task-id="${task.id}" data-update-download="${task.updateDownload === true}" data-status="${status}">
      <td class="select-cell"><input type="checkbox" data-select-task data-i18n-ignore value="${task.id}" aria-label="${esc(names.select)}"${selectedTaskIDs.has(task.id) ? " checked" : ""}></td>
      ${taskColumnOrder.map(field => cells[field]).join("")}
      <td class="col-fill" aria-hidden="true"></td>
      <td class="task-actions-cell"><div class="row-actions">${actions.join("")}<button class="text-button icon-only" type="button" data-task-menu aria-haspopup="menu" aria-expanded="false" aria-label="更多任务操作" data-tooltip="更多任务操作">${iconMarkup("more-horizontal")}</button></div></td>
    </tr>`;
}

function requiresCleanHTTPRestart(message) {
  return String(message || "").toLowerCase().includes("the requested byte range is no longer satisfiable");
}

function formatTaskError(task) {
  if (!requiresCleanHTTPRestart(task.error)) return task.error;
  const link = String(task.link || "");
  if (/^https?:/i.test(link) && isBitTorrentLink(link)) {
    return "HTTP 416：获取 .torrent 元数据时的旧续传位置已失效，BT 连接尚未开始。";
  }
  return "HTTP 416：旧续传位置与当前远端文件不一致。";
}

function actionButton(action, id, label, danger = false, icon = "file") {
  const busy = activeTaskActions.has(id) ? ' disabled aria-busy="true" aria-disabled="true"' : "";
  return `<button class="text-button icon-only${danger ? " text-button-danger" : ""}" type="button" data-action="${action}" data-id="${id}" aria-label="${label}" data-tooltip="${label}"${busy}>${iconMarkup(icon)}</button>`;
}

function iconMarkup(name) {
  return `<svg class="icon" aria-hidden="true" focusable="false"><use href="/icons.svg#icon-${name}"></use></svg>`;
}

function syncSelectionControls() {
  const scope = taskSelectionScope();
  if (selectedTaskScope !== scope) {
    selectedTaskScope = scope;
    resetTaskSelectionSnapshot();
    taskSelectionSerial++;
    taskSelectionLoading = false;
  }
  let mountedSelected = 0;
  const disabled = taskSelectionLoading || taskBatchRunning;
  els.tasksContainer.querySelectorAll("[data-select-task]").forEach(input => {
    const selected = selectedTaskIDs.has(Number(input.value));
    if (selected) mountedSelected++;
    if (input.checked !== selected) input.checked = selected;
    if (input.disabled !== disabled) input.disabled = disabled;
    input.closest("tr").classList.toggle("is-selected", selected);
  });
  const selectPage = els.tasksContainer.querySelector("[data-select-page]");
  if (selectPage) {
    selectPage.checked = currentTotal > 0 && selectedTaskIDs.size === currentTotal && currentTasks.every(task => selectedTaskIDs.has(task.id));
    selectPage.indeterminate = selectedTaskIDs.size > 0 && !selectPage.checked;
    selectPage.disabled = taskSelectionLoading || taskBatchRunning;
    KDComponents.setBusyState(selectPage, taskSelectionLoading, { manageDisabled: false, busyLabel: "正在选择全部筛选结果" });
  }
  els.batchToolbar.hidden = selectedTaskIDs.size === 0 && !taskBatchRunning;
  const count = `已选择 ${selectedTaskIDs.size} 项`;
  renderBatchCount(taskBatchProgress || (selectedTaskIDs.size > mountedSelected ? count + "（含未显示任务）" : count));
}

function renderBatchCount(text) {
  const label = els.batchSelectionCount;
  if (label.selectionText === text) return;
  label.selectionText = text;
  label.textContent = text;
}

function taskSelectionScope() { return JSON.stringify([currentFilter, currentSearch, currentCategory, currentModule]); }

function updateMetrics(summary) {
  const total = String(summary.total);
  if (els.taskCount.textContent !== total) els.taskCount.textContent = total;
  els.retryAllBtn.disabled = summary.error === 0 || els.retryAllBtn.getAttribute("aria-busy") === "true";
  els.clearDoneBtn.disabled = summary.done === 0;
  els.pauseQueueBtn.disabled = summary.queued + summary.downloading === 0 || els.pauseQueueBtn.getAttribute("aria-busy") === "true";
  els.resumeQueueBtn.disabled = summary.paused === 0 || els.resumeQueueBtn.getAttribute("aria-busy") === "true";
  updateFileGroupCounts();
  renderWorkspaceNotice();
}

function emptyMarkup() {
  const filtered = currentFilter !== "all" || Boolean(currentCategory || currentModule);
  const searched = Boolean(currentSearch);
  const title = searched ? "没有匹配的任务" : filtered ? "此筛选下暂无任务" : "暂无任务";
  const detail = searched ? "请尝试其他文件名或链接关键词。" : filtered ? "请选择其他筛选条件。" : "选择「新建下载」，添加链接或导入 Torrent 文件。";
  const illustration = searched || filtered ? "no-results" : "empty-downloads";
  return `<div class="empty-state"><img class="empty-illustration" src="/${illustration}.png" width="192" height="192" alt="" aria-hidden="true" draggable="false"><h2>${title}</h2><p>${detail}</p></div>`;
}

function buildBitTorrentStartBody(link, sharedBody) {
  return {
    link,
    headers: sharedBody.headers,
    downloadPage: sharedBody.downloadPage,
    folder: sharedBody.folder,
    opts: sharedBody.opts,
  };
}

function isBitTorrentLink(link) {
  try {
    const parsed = new URL(link);
    return parsed.protocol === "magnet:" || parsed.pathname.toLowerCase().endsWith(".torrent");
  } catch {
    return false;
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const result = String(reader.result || "");
      const separator = result.indexOf(",");
      if (separator < 0) {
        reject(new Error("无法读取 .torrent 文件"));
        return;
      }
      resolve(result.slice(separator + 1));
    }, { once: true });
    reader.addEventListener("error", () => reject(new Error("无法读取 .torrent 文件")), { once: true });
    reader.readAsDataURL(file);
  });
}

function settingsSpeedBps() {
  return Math.round(downloadSettings.speed * downloadSettings.speedUnit);
}

function settingsExtraArgs() {
  const args = [];
  if (downloadSettings.proxyMode === "custom" && downloadSettings.proxy) args.push(`--all-proxy=${downloadSettings.proxy}`);
  args.push(`--file-allocation=${downloadSettings.allocation}`);
  args.push(`--check-integrity=${downloadSettings.checkIntegrity}`);
  args.push(`--remote-time=${downloadSettings.remoteTime}`);
  return [...args, ...downloadSettings.extra.split("\n").map((line) => line.trim()).filter(Boolean)];
}

function parseHeaders(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      Object.values(parsed).some((item) => typeof item !== "string")) {
    throw new Error("Headers 必须是字符串键值的 JSON 对象");
  }
  return parsed;
}

function hasHeader(headers, name) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function mergeHeaders(defaults, overrides) {
  const merged = { ...defaults };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = Object.keys(merged).find((key) => key.toLowerCase() === name.toLowerCase());
    if (previous) delete merged[previous];
    merged[name] = value;
  }
  return merged;
}

function stringValue(value) {
  return typeof value === "string" ? value : "";
}

function boundedInt(value, min, max, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function boundedNumber(value, min, max, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

async function mapLimitSettled(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function run() {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason, item: items[index] };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function copyTaskLink(link) {
  if (!link) {
    showToast("没有可复制的下载链接。", "error");
    return;
  }
  try {
    await writeClipboard(link);
    showToast("下载链接已复制。");
  } catch (error) {
    showToast(`复制失败：${error.message}`, "error");
  }
}

async function copySelectedTaskLinks() {
  if (taskSelectionLoading) return;
  const links = [...selectedTaskIDs].map(id => taskLinkByID.get(id));
  if (!links.length || links.some(link => !link)) {
    showToast("所选任务中有不可复制的下载链接。", "error");
    return;
  }
  try {
    await writeClipboard(links.join("\n"));
    showToast(`已复制 ${links.length} 个任务的下载链接。`);
  } catch (error) {
    showToast(`复制失败：${error.message}`, "error");
  }
}

async function writeClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.className = "clipboard-fallback";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("浏览器拒绝访问剪贴板");
}

function showModalMsg(text, isError = false) {
  els.modalMsg.setAttribute("role", isError ? "alert" : "status");
  els.modalMsg.setAttribute("aria-live", isError ? "assertive" : "polite");
  els.modalMsg.setAttribute("aria-atomic", "true");
  els.modalMsg.textContent = text;
  els.modalMsg.classList.toggle("err", isError);
}

function showToast(text, type = "success") {
  trueDownToast?.show(text, type);
}

async function waitForEngineTransition() {
  const deadline = Date.now() + 90_000;
  let lastError = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    try {
      const state = normalizeSystemUpdateState(await requestJSON("/system/update"));
      systemUpdateState = state;
      renderSystemUpdateState();
      if (!["engine-switch", "engine-recovery", "engine-reload"].includes(state.busy)) {
        return state;
      }
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(lastError?.message || "等待下载内核切换超时");
}

function optionalInt(key) {
  const value = els[key].value.trim();
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function optionalIntAllowZero(key, fallback) {
  const value = els[key].value.trim();
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

function lines(key) {
  return els[key].value.trim().split("\n").map((line) => line.trim()).filter(Boolean);
}

function parseLinks(value) {
  if (typeof value !== "string" || value.length > 65536) throw new Error("链接内容不能超过 65536 个字符");
  const links = value.match(/(?:https?:\/\/|magnet:\?)[^\s<>"`\u3002\uff0c\uff1b\u201c\u201d]+/gi) || [];
  if (value.trim() && !links.length) throw new Error("未识别到 HTTP(S) 或 BitTorrent Magnet 链接");
  if (links.length > 5000) throw new Error("单次最多添加 5000 个链接");
  const unique = [];
  const seen = new Set();
  const standalone = new Set(value.split(/\r?\n/).map(line => line.trim()));
  for (let link of links) {
    if (!standalone.has(link)) {
      link = link.replace(/[.,;!'\u2019]+$/, "");
      for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
        let excess = link.split(close).length - link.split(open).length;
        while (excess-- > 0 && link.endsWith(close)) link = link.slice(0, -1);
      }
    }
    let parsed;
    try {
      parsed = new URL(link);
    } catch {
      throw new Error(`下载链接无效：${link}`);
    }
    const isHTTP = (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname;
    const isMagnet = parsed.protocol === "magnet:" && parsed.searchParams.getAll("xt").some((value) => {
      const topic = value.toLowerCase();
      return topic.startsWith("urn:btih:") || topic.startsWith("urn:btmh:");
    });
    if ((!isHTTP && !isMagnet) || parsed.username || parsed.password) {
      throw new Error(`仅支持不含凭据的 HTTP(S) 或 BitTorrent Magnet 链接：${link}`);
    }
    // Encoded hash separators in copied MEGA URLs still carry the decryption key.
    if (/^(?:www\.)?mega\.(?:nz|co\.nz)$/i.test(parsed.hostname) && !parsed.hash
      && /^\/(?:file|folder)\/[^/]+%23/i.test(parsed.pathname)) {
      const separator = parsed.pathname.toLowerCase().indexOf("%23");
      parsed.hash = parsed.pathname.slice(separator + 3);
      parsed.pathname = parsed.pathname.slice(0, separator);
    }
    const normalized = parsed.toString();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
    }
  }
  return unique;
}

function normalizeSummary(value) {
  return {
    total: safeCount(value.total), queued: safeCount(value.queued), downloading: safeCount(value.downloading),
    paused: safeCount(value.paused), done: safeCount(value.done), error: safeCount(value.error),
    downloadSpeed: safeCount(value.downloadSpeed), groupCounts: value.groupCounts || {},
  };
}

function emptySummary() {
  return { total: 0, queued: 0, downloading: 0, paused: 0, done: 0, error: 0, downloadSpeed: 0, groupCounts: {} };
}

function safeCount(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function emptyToUndefined(value) {
  const trimmed = value.trim();
  return trimmed || undefined;
}

function compactUrl(value) {
  if (!value) return "—";
  try {
    const url = new URL(value);
    return `${url.hostname}${url.pathname}`;
  } catch {
    return value;
  }
}

function reducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function esc(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function toCamel(value) {
  return value.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}
