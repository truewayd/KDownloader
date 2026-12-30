// Contextual sidebar suggestions. Update work stays owned by the core.
let workspaceNoticeTarget = "about";
let workspaceNoticeCommand = null;
let workspaceUpdateReadFailed = false;
let workspaceDownloadLimitBps = 0;
let workspaceLimitRead = null;
let workspaceLimitDisplay = "";
let workspaceNoticeDisplay = "";
let workspaceAnnouncedTitle = "";
const suggestionLifetime = 120000;
const ignoredSuggestions = new Map();
let workspaceClipboard = null, clipboardRevision = 0, clipboardExpiry = 0;
let workspaceCompletion = null, completionTimer = 0, lastDone, lastQueueEpoch;
let workspaceUpdateRound = "", suggestionDisplay = "", visibleSuggestions = "";

// Only fresh queue snapshots can start a completion round. History at startup is silent.
function observeWorkspaceCompletions(done, epoch) {
  if (epoch !== lastQueueEpoch || done < lastDone) {
    workspaceCompletion = null;
    clearTimeout(completionTimer);
  } else if (done > lastDone) {
    const continuing = workspaceCompletion?.expires > Date.now() && ignoredSuggestions.get("completed") !== workspaceCompletion;
    const count = (continuing ? workspaceCompletion.count : 0) + done - lastDone;
    workspaceCompletion = { count, expires: Date.now() + suggestionLifetime };
    clearTimeout(completionTimer);
    completionTimer = setTimeout(() => {
      workspaceCompletion = null;
      renderWorkspaceSuggestions();
    }, suggestionLifetime);
  }
  lastDone = done;
  lastQueueEpoch = epoch;
}

function showClipboardHint(hint) {
  if (hint?.count > 0 && hint.revision !== clipboardRevision) {
    clipboardRevision = hint.revision;
    clipboardExpiry = Date.now() + suggestionLifetime;
  }
  workspaceClipboard = hint?.count > 0 && clipboardExpiry > Date.now() ? hint : null;
  renderWorkspaceSuggestions();
}

function watchWorkspaceClipboard() {
  if (nativeWindowRole !== "main") return;
  let timer, disposed = false, version = 0;
  const available = () => !disposed && !document.hidden && document.hasFocus();
  const check = async () => {
    clearTimeout(timer);
    const request = ++version;
    if (!available()) return;
    const hint = await invokeNative("task_clipboard_hint").catch(() => null);
    if (request !== version || !available()) return;
    showClipboardHint(hint);
    // Windows checks a sequence number. Other desktops inspect only on activation.
    if (window.__TRUEDOWN_PLATFORM__ === "windows") timer = setTimeout(check, 1500);
    else if (workspaceClipboard) timer = setTimeout(() => showClipboardHint(null), clipboardExpiry - Date.now());
  };
  const events = [[window, "focus"], [window, "blur"], [document, "visibilitychange"]];
  for (const [target, name] of events) target.addEventListener(name, check);
  window.addEventListener("pagehide", () => {
    disposed = true;
    clearTimeout(timer);
    for (const [target, name] of events) target.removeEventListener(name, check);
  }, { once: true });
  check();
}

function renderWorkspaceSuggestions() {
  const group = document.getElementById("workspace-suggestions");
  if (!group) return;
  const { downloading, error, paused, queued, downloadSpeed } = currentSummary;
  const clipboard = clipboardExpiry > Date.now() ? workspaceClipboard : null;
  const completed = workspaceCompletion?.expires > Date.now() ? workspaceCompletion : null;
  const rounds = {
    update: workspaceUpdateRound,
    clipboard: clipboard?.revision,
    failed: error > 0,
    completed,
    traffic: downloading > 0,
    paused: paused > 0 && !downloading && !queued,
  };
  const speed = `${taskDownloadedBytes(downloadSpeed)}/s`;
  const signature = [speed, downloading, error, paused, queued, clipboard?.count, completed?.count].join(":");
  if (suggestionDisplay !== signature) {
    suggestionDisplay = signature;
    document.getElementById("workspace-speed").textContent = speed;
    const traffic = document.getElementById("workspace-traffic-action");
    traffic.dataset.tooltip = `下载速度 ${speed} · ${downloading} 个任务正在下载 · ${error} 个任务出错 · 查看全部任务`;
    traffic.setAttribute("aria-label", traffic.dataset.tooltip);
    for (const [id, detail, label] of [
      ["clipboard-count", `检测到 ${clipboard?.count || 0} 个链接`, "从剪贴板新建"],
      ["error-count", `${error} 个任务出错`, "查看失败任务"],
      ["completed-count", `刚完成 ${completed?.count || 0} 项`, "查看已完成任务"],
      ["paused-count", `${paused} 个任务已暂停`, "恢复全部下载"],
    ]) {
      const node = document.getElementById(id);
      if (node.detail === detail) continue;
      node.detail = detail;
      node.textContent = detail;
      const button = node.closest("button");
      button.dataset.tooltip = `${label} · ${detail}`;
      button.setAttribute("aria-label", button.dataset.tooltip);
    }
  }
  // DOM order is priority order and keyboard order. Displacement never dismisses a round.
  const focus = document.activeElement;
  const visible = [];
  for (const item of group.children) {
    const key = item.dataset.suggestion, round = rounds[key];
    if (key !== "clipboard" && !round) ignoredSuggestions.delete(key);
    const show = Boolean(round) && ignoredSuggestions.get(key) !== round && visible.length < 2;
    item.round = round;
    if (item.hidden !== !show) item.hidden = !show;
    if (show) visible.push(item);
  }
  const empty = visible.length === 0;
  if (group.hidden !== empty) group.hidden = empty;
  const titles = { update: workspaceAnnouncedTitle, clipboard: "从剪贴板新建", failed: "查看失败任务",
    completed: "查看已完成任务", traffic: "下载概览", paused: "恢复全部下载" };
  const names = visible.map(item => titles[item.dataset.suggestion]).join(" · ");
  if (names !== visibleSuggestions) {
    visibleSuggestions = names;
    document.getElementById("workspace-notice-announcement").textContent = names;
  }
  if (group.contains(focus) && !focus.checkVisibility()) {
    const next = visible.flatMap(item => [...item.querySelectorAll("button")]).find(button => !button.disabled && button.checkVisibility());
    (next || document.getElementById("settings-btn")).focus({ preventScroll: true });
  }
}

function dismissSuggestion(item) {
  if (!item || item.hidden) return;
  ignoredSuggestions.set(item.dataset.suggestion, item.round);
  renderWorkspaceSuggestions();
}

function initWorkspaceSuggestions() {
  const group = document.getElementById("workspace-suggestions");
  if (!group || !["main", "browser"].includes(nativeWindowRole)) return;
  for (const item of group.children) {
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "suggestion-dismiss";
    dismiss.dataset.tooltip = "本轮忽略";
    dismiss.setAttribute("aria-label", "本轮忽略");
    dismiss.innerHTML = iconMarkup("close");
    dismiss.addEventListener("click", () => dismissSuggestion(item));
    item.append(dismiss);
  }
  group.addEventListener("keydown", event => {
    if (event.key !== "Delete") return;
    event.preventDefault();
    if (!event.repeat) dismissSuggestion(event.target.closest("[data-suggestion]"));
  });
  group.addEventListener("click", async event => {
    const button = event.target.closest(".sidebar-action");
    const item = button?.closest("[data-suggestion]");
    if (!item || item.hidden || button.id) return;
    switch (item.dataset.suggestion) {
      case "clipboard": {
        const revision = item.round;
        const hint = await invokeNative("task_clipboard_hint").catch(() => null);
        if (hint?.revision !== revision || !hint.count || Date.now() >= clipboardExpiry) {
          showClipboardHint(hint);
          return;
        }
        if (item.hidden || item.round !== revision) return;
        dismissSuggestion(item);
        await openModal();
        break;
      }
      case "failed":
      case "completed":
        dismissSuggestion(item);
        showWorkspaceTasks(item.dataset.suggestion === "failed" ? "error" : "done");
        break;
      case "paused":
        if (!els.resumeQueueBtn.disabled) els.resumeQueueBtn.click();
        break;
    }
  });
  watchWorkspaceClipboard();
  window.addEventListener("pagehide", () => clearTimeout(completionTimer), { once: true });
}

function showWorkspaceTasks(filter) {
  window.clearTimeout(searchTimer);
  currentCategory = "";
  currentModule = "";
  currentSearch = "";
  els.taskSearch.value = "";
  document.getElementById("task-search-clear").hidden = true;
  els.taskFilter.value = filter;
  els.taskFilter.dispatchEvent(new Event("change", { bubbles: true }));
  if (currentPage !== "tasks") location.hash = "tasks";
}

// Read separately from editable settings so sidebar refreshes cannot replace drafts.
function refreshWorkspaceLimit() {
  if (workspaceLimitRead) return workspaceLimitRead;
  workspaceLimitRead = (async () => {
    try {
      const value = await requestJSON("/settings/runtime");
      workspaceDownloadLimitBps = normalizeServerRuntimeSettings(value).globalDownloadLimitBps;
    } catch {
      workspaceDownloadLimitBps = 0;
    } finally {
      workspaceLimitRead = null;
      renderWorkspaceLimit();
    }
  })();
  return workspaceLimitRead;
}

function renderWorkspaceLimit() {
  workspaceChart.setLimit(workspaceDownloadLimitBps);
  const button = document.getElementById("workspace-limit-action");
  if (!button) return;
  const hidden = currentSummary.downloading <= 0 || workspaceDownloadLimitBps <= 0;
  const label = `全局限速 ${taskDownloadedBytes(workspaceDownloadLimitBps)}/s`;
  const display = `${hidden}:${label}`;
  if (display === workspaceLimitDisplay) return;
  workspaceLimitDisplay = display;
  button.hidden = hidden;
  document.getElementById("workspace-limit-label").textContent = label;
  button.dataset.tooltip = `${label}，点击调整下载速度限制`;
  button.setAttribute("aria-label", button.dataset.tooltip);
}

function transferCommand(download, owner) {
  if (!download?.taskId || !["queued", "downloading", "paused"].includes(download.status)) return null;
  const resume = download.status === "paused";
  return {
    owner, taskId: download.taskId, kind: resume ? "resume" : "pause",
    label: resume ? "继续下载更新" : "暂停更新下载", icon: resume ? "play" : "pause",
  };
}

async function changeUpdateTransfer({ owner, taskId, kind }) {
  if (activeTaskActions.has(taskId) || taskBatchRunning) return;
  const module = !["truedown", "next-engine"].includes(owner);
  const key = module ? "module-update" : "engine";
  setTaskActionBusy(taskId, true);
  renderWorkspaceNotice();
  try {
    if (!await confirmUpdateTaskAction(kind)) return;
    // A confirmation may outlive the original transfer, even with a filtered task list.
    const latest = module
      ? normalizeModuleUpdateState(await requestJSON("/modules/update"))
      : normalizeSystemUpdateState(await requestJSON("/system/update"));
    const current = transferCommand(latest.download, module ? latest.id : latest.busy);
    if (systemUpdateDisposed || document.hidden || (module && !latest.running) || current?.owner !== owner ||
        current.taskId !== taskId || current.kind !== kind || taskBatchRunning) return;
    invalidateSettingRead(key);
    await runTaskAction(kind, taskId, kind === "pause" ? "任务已暂停。" : "任务已继续。");
  } catch (error) {
    showToast(`操作失败：${error.message}`, "error");
  } finally {
    setTaskActionBusy(taskId, false);
    invalidateSettingRead(key);
    renderWorkspaceNotice();
    scheduleSystemUpdateRefresh(true);
  }
}

function renderWorkspaceNotice() {
  renderWorkspaceLimit();
  const host = document.getElementById("workspace-notice");
  if (!host) return;
  const state = systemUpdateState;
  let title = "", detail = "", tooltip = "", icon = "info", progress = null, running = false;
  workspaceNoticeTarget = "about";
  workspaceNoticeCommand = null;
  if (workspaceUpdateReadFailed) {
    title = "\u8fde\u63a5\u91cd\u8bd5\u4e2d";
    tooltip = "\u66f4\u65b0\u72b6\u6001\u6682\u4e0d\u53ef\u7528\uff0c\u6b63\u5728\u81ea\u52a8\u91cd\u8bd5";
  } else if (state) {
    const { trueDown = {}, engine = {}, busy, error, download } = state;
    if (busy) {
      const next = busy === "next-engine";
      workspaceNoticeTarget = ["truedown", "program-update"].includes(busy) ? "about" : "engine";
      icon = "download";
      title = busy === "truedown" ? "\u68c0\u67e5\u66f4\u65b0" : next ? "\u68c0\u67e5\u5185\u6838" : "\u5207\u6362\u5185\u6838";
      if (busy === "engine-recovery") title = "\u6062\u590d\u5185\u6838";
      if (busy === "engine-reload") title = "\u91cd\u8f7d\u4e2d";
      if (busy === "program-update") title = "\u91cd\u542f\u66f4\u65b0\u4e2d";
      tooltip = title + " \u00b7 \u67e5\u770b\u8be6\u60c5";
      if (download && ["truedown", "next-engine"].includes(busy)) {
        const product = next ? "NEXT" : "TrueDown";
        const transfer = updateTransferInfo(download);
        ({ title, detail, progress, running } = transfer);
        tooltip = [product, title, transfer.text].filter(Boolean).join(" · ");
        workspaceNoticeCommand = transferCommand(download, busy);
      }
    } else if (moduleUpdateState?.running) {
      workspaceNoticeTarget = "engine";
      const name = ({ mediafire: "MediaFire", mega: "MEGA", dropbox: "Dropbox", "google-drive": "Google Drive" })[moduleUpdateState.id] || "解析";
      icon = moduleUpdateState.id === "mediafire" ? "cloud" : moduleUpdateState.id || "download";
      title = `${moduleUpdateState.phase === "installing" ? "安装" : "更新"} ${name} 模块`;
      tooltip = title + " · 查看详情";
      const moduleDownload = moduleUpdateState.download;
      if (moduleDownload) {
        const transfer = updateTransferInfo(moduleDownload);
        ({ progress, running, detail } = transfer);
        if (moduleDownload.status === "paused") title = `${name} 更新已暂停`;
        tooltip = [title, transfer.text].filter(Boolean).join(" · ");
        workspaceNoticeCommand = transferCommand(moduleDownload, moduleUpdateState.id);
      }
    } else if (trueDown.restartRequired) {
      title = trueDown.restartRetryAt ? "重启失败" : "重启更新";
      tooltip = (trueDown.pendingVersion || "build " + trueDown.pendingBuild) + " · " + TrueDownI18n.t(pendingRestartStatus(trueDown), true);
      icon = "refresh";
      workspaceNoticeTarget = "restart";
      workspaceNoticeCommand = { kind: "restart", label: trueDown.restartRetryAt ? "立即重启" : "重启并安装 TrueDown 更新", icon: "refresh" };
    } else if (trueDown.error || (error && !engine.error)) {
      title = "TrueDown 更新失败";
      tooltip = updateFailureMessage(trueDown.error || error);
      workspaceNoticeCommand = { kind: "truedown", product: "TrueDown", label: "重试 TrueDown 更新", icon: "retry" };
    } else if (engine.error) {
      title = "NEXT 更新失败";
      tooltip = updateFailureMessage(engine.error);
      workspaceNoticeTarget = "engine";
      workspaceNoticeCommand = { kind: "next-engine", product: "NEXT", label: "重试 NEXT 更新", icon: "retry" };
    } else if (moduleUpdateState?.error) {
      const name = ({ mediafire: "MediaFire", mega: "MEGA", dropbox: "Dropbox", "google-drive": "Google Drive" })[moduleUpdateState.id] || "解析";
      title = `${name} 更新失败`;
      tooltip = `${name} 模块更新失败，已保留原版本。`;
      icon = moduleUpdateState.id === "mediafire" ? "cloud" : moduleUpdateState.id || "download";
      workspaceNoticeTarget = "engine";
      workspaceNoticeCommand = { kind: moduleUpdateState.id, product: name, label: `重试 ${name} 模块更新`, icon: "retry" };
    } else if (engine.restartRequired) {
      title = "\u5185\u6838\u5df2\u5c31\u7eea";
      tooltip = engine.autoUpdate ? "\u961f\u5217\u7a7a\u95f2\u540e\u81ea\u52a8\u5207\u6362" : "\u524d\u5f80\u8bbe\u7f6e\u5e94\u7528\u66f4\u65b0";
      workspaceNoticeTarget = "engine";
      workspaceNoticeCommand = { kind: engine.preference === "next" ? "select-next" : "select-stable", label: "应用已验证的下载内核", icon: "check" };
    } else if (trueDown.updateAvailable) {
      title = "\u53d1\u73b0\u65b0\u7248\u672c";
      tooltip = trueDown.availableVersion || "\u524d\u5f80\u8bbe\u7f6e\u66f4\u65b0";
      workspaceNoticeCommand = { kind: "truedown", product: "TrueDown", label: "安装 TrueDown 更新", icon: "download" };
    }
  }
  if (!title) workspaceNoticeTarget = "tasks";
  workspaceAnnouncedTitle = title;
  workspaceUpdateRound = !title ? "" : state?.busy || (moduleUpdateState?.running ? "module-" + moduleUpdateState.id :
    [title, state?.trueDown?.availableVersion, state?.trueDown?.pendingBuild].join(":"));
  renderWorkspaceSuggestions();
  const transfer = workspaceNoticeCommand?.taskId;
  const pending = Boolean(workspaceNoticeCommand && (updateOperationsPending.has(workspaceNoticeCommand.kind) ||
    (transfer && activeTaskActions.has(transfer)) || restartingForUpdate || restartConfirmationPending));
  const card = progress !== null || Boolean(state?.error);
  const display = JSON.stringify([title, detail, tooltip, icon, progress, running,
    workspaceNoticeCommand, pending, Boolean(state?.busy), restartingForUpdate, card]);
  if (display === workspaceNoticeDisplay) return;
  workspaceNoticeDisplay = display;
  const button = document.getElementById("workspace-notice-action");
  const command = document.getElementById("workspace-notice-command");
  host.dataset.actionable = String(Boolean(workspaceNoticeCommand));
  host.toggleAttribute("data-transfer-control", Boolean(transfer));
  if (!workspaceNoticeCommand && document.activeElement === command) button.focus({ preventScroll: true });
  command.hidden = !workspaceNoticeCommand;
  if (workspaceNoticeCommand) {
    command.dataset.tooltip = workspaceNoticeCommand.label;
    command.setAttribute("aria-label", workspaceNoticeCommand.label);
    command.querySelector("use").setAttribute("href", "/icons.svg#icon-" + workspaceNoticeCommand.icon);
    command.disabled = pending || (Boolean(state?.busy) && !transfer);
    KDComponents.setBusyState(command, pending, { manageDisabled: false });
  }
  document.getElementById("workspace-notice-title").textContent = title;
  document.getElementById("workspace-notice-detail").textContent = detail;
  button.dataset.tooltip = tooltip || title;
  button.dataset.tooltipKind = card ? "card" : "label";
  KDComponents.setBusyState(button, restartingForUpdate);
  const description = tooltip.includes(title) ? tooltip : [title, tooltip].filter(Boolean).join(" · ");
  button.setAttribute("aria-label", restartingForUpdate ? "正在重启更新" : description);
  const statusIcon = button.querySelector(".icon");
  statusIcon.toggleAttribute("hidden", progress !== null);
  statusIcon.querySelector("use").setAttribute("href", "/icons.svg#icon-" + icon);
  const ring = document.getElementById("workspace-notice-progress");
  ring.hidden = progress === null;
  ring.dataset.indeterminate = String(progress === -1);
  ring.dataset.running = String(running);
  if (progress === null || progress < 0) ring.removeAttribute("aria-valuenow");
  else ring.setAttribute("aria-valuenow", String(Math.floor(progress)));
  ring.querySelector(".notice-progress-value").setAttribute("stroke-dasharray", (progress === null || progress < 0 ? 25 : progress) + " 100");
}

document.addEventListener("DOMContentLoaded", () => {
  initWorkspaceSuggestions();
  document.getElementById("workspace-traffic-action")?.addEventListener("click", () => showWorkspaceTasks("all"));
  document.getElementById("workspace-notice-command")?.addEventListener("click", async () => {
    const command = workspaceNoticeCommand;
    if (!command) return;
    if (command.taskId) { await changeUpdateTransfer(command); return; }
    if (command.kind === "restart") { await restartForTrueDownUpdate(); return; }
    if (["select-next", "select-stable"].includes(command.kind)) { await selectDownloadEngine(command.kind === "select-next" ? "next" : "stable"); return; }
    try {
      await requestUpdateOperation(command.kind);
      showToast(`已提交 ${command.product} 更新请求。`);
    } catch (error) {
      showToast(`无法启动 ${command.product} 更新：${error.message}`, "error");
      scheduleSystemUpdateRefresh(true);
    }
  });
  document.getElementById("workspace-limit-action")?.addEventListener("click", () => {
    if (nativeWindowRole === "main") {
      invokeNative("open_auxiliary", { kind: "settings" }).catch(error => showToast(error.message, "error"));
    } else location.hash = "settings/general";
  });
  document.getElementById("workspace-notice-action")?.addEventListener("click", () => {
    if (workspaceNoticeTarget === "tasks") {
      showWorkspaceTasks("all");
      return;
    }
    if (workspaceNoticeTarget === "restart") { restartForTrueDownUpdate(); return; }
    if (nativeWindowRole === "main") {
      invokeNative("open_auxiliary", { kind: workspaceNoticeTarget }).catch(error => showToast(error.message, "error"));
    } else location.hash = `settings/${workspaceNoticeTarget}`;
  });
});
