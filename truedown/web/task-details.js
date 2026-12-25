let taskDetailID = 0;
let taskDetailTab = "info";
let taskDetailData = null;
let taskDetailTimer = 0;
let taskDetailRead = 0;
let taskDetailAbort = null;
let taskDetailReturnID = 0;
const taskDetailDrafts = new Map();
let nativeDetailRevision = -1;
let nativeDetailOpen = false;
let nativeDetailDisposed = false;
const taskSettingControls = { connections: "task-setting-connections", maxSpeedBps: "task-setting-speed", maxTries: "task-setting-tries", retryWait: "task-setting-wait" };

async function openTaskDetails(id) {
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (typeof nativeWindowRole !== "undefined" && nativeWindowRole === "main") {
    try {
      await invokeNative("open_task_details", { id });
    } catch (error) {
      showToast(`打开任务详情失败：${error.message}`, "error");
    }
    return;
  }
  taskDetailReturnID = id;
  location.hash = `task/${id}/info`;
}

function applyNativeTaskDetails(state) {
  if (nativeDetailDisposed || !Number.isSafeInteger(state?.revision) || state.revision <= nativeDetailRevision
    || !Number.isSafeInteger(state.id) || state.id <= 0 || typeof state.open !== "boolean") return;
  nativeDetailRevision = state.revision;
  nativeDetailOpen = state.open;
  stopTaskDetails();
  if (!state.open) return;
  const tab = taskDetailID === state.id ? taskDetailTab : "info";
  routeEpoch++;
  history.replaceState(null, "", `#task/${state.id}/${tab}`);
  showTaskDetails(state.id, tab);
  document.getElementById(`task-${tab}-tab`).focus({ preventScroll: true });
}

async function initNativeTaskDetails() {
  currentPage = "task";
  document.documentElement.dataset.workspacePage = "task";
  document.title = "任务详情";
  document.querySelectorAll("[data-page]").forEach((element) => { element.hidden = element.dataset.page !== "task"; });
  document.getElementById("task-detail-back").hidden = true;
  const changeTab = () => {
    const [page, id, tab] = location.hash.slice(1).split("/");
    if (!nativeDetailOpen || page !== "task" || Number(id) !== taskDetailID || !["info", "settings"].includes(tab)) return;
    routeEpoch++;
    showTaskDetails(taskDetailID, tab);
  };
  window.addEventListener("hashchange", changeTab);
  window.addEventListener("pagehide", () => {
    nativeDetailDisposed = true;
    nativeDetailOpen = false;
    window.removeEventListener("hashchange", changeTab);
    stopTaskDetails();
  }, { once: true });
  try {
    // Subscribe before reading the current target. Revisions reject a late
    // snapshot when another task was opened during initialization.
    await listenNativeEvent("truedown:task-details", ({ payload }) => applyNativeTaskDetails(payload));
    if (!nativeDetailDisposed) applyNativeTaskDetails(await invokeNative("task_details_state"));
  } catch (error) {
    if (!nativeDetailDisposed) document.getElementById("task-detail-status").textContent = `读取任务窗口失败：${error.message}`;
  }
}

function taskBytes(value) {
  if (!Number.isFinite(value) || value <= 0) return "\u2014";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const unit = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / 1024 ** unit).toFixed(unit ? 1 : 0)} ${units[unit]}`;
}
function taskDownloadedBytes(value) { return value === 0 ? "0 B" : taskBytes(value); }
function taskProgressPercent(task) {
  if (task.status === "done") return 100;
  if (task.media) return task.media.live || !(task.media.duration > 0) ? 0 : Math.max(0, Math.min(100, 100 * task.media.progress));
  const percent = task.totalLength > 0 && Number.isFinite(task.completedLength) ? 100 * task.completedLength / task.totalLength : parseFloat(task.progress);
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0;
}
function renderTaskProgress(control, task) {
  if (task.status !== "done" && task.media && (task.media.live || !(task.media.duration > 0))) {
    control.removeAttribute("value");
    return;
  }
  const percent = taskProgressPercent(task);
  if (control.value !== percent || !control.hasAttribute("value")) control.value = percent;
}
function taskProgressLabel(task) {
  if (task.requiresMediaEngine) return task.status === "paused" ? "需要 NEXT 3 · 保持暂停" : "等待 NEXT 3";
  if (task.error) return "\u4e0b\u8f7d\u5931\u8d25";
  if (task.media && task.status !== "done") {
    const states = { probing: "分析媒体", finalizing: "正在封装", recording: "正在录制", paused: "已暂停", "awaiting-selection": "等待选择" };
    if (task.media.live) return `${states[task.media.state] || "直播"} · ${Math.floor(task.media.completedDuration / 1000)} 秒`;
    if (states[task.media.state]) return states[task.media.state];
    if (!(task.media.duration > 0)) return "等待媒体信息";
  }
  return task.status === "queued" ? "\u7b49\u5f85\u4e0b\u8f7d" : `${taskProgressPercent(task).toFixed(1)}%`;
}
function taskSpeed(task) { return task.status === "downloading" && task.downloadSpeed > 0 ? `${taskBytes(task.downloadSpeed)}/s` : "\u2014"; }
function taskRemaining(task) {
  if (task.media && task.status !== "done") return "\u2014";
  if (task.status !== "downloading" || !(task.downloadSpeed > 0) || !(task.totalLength > task.completedLength)) return "\u2014";
  const seconds = Math.ceil((task.totalLength - task.completedLength) / task.downloadSpeed);
  return seconds < 60 ? `${seconds} \u79d2` : seconds < 3600 ? `${Math.ceil(seconds / 60)} \u5206\u949f` : `${(seconds / 3600).toFixed(1)} \u5c0f\u65f6`;
}
const taskDateFormatter = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
function taskDate(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? taskDateFormatter.format(date) : "\u2014";
}

function initTaskDetails() {
  document.getElementById("task-detail-back").addEventListener("click", () => {
    if (typeof nativeWindowRole === "undefined" || nativeWindowRole !== "task-details") location.hash = "tasks";
  });
  document.getElementById("task-detail-actions").addEventListener("click", onTaskAction);
  document.getElementById("task-settings-form").addEventListener("input", () => {
    const draft = taskDetailDrafts.get(taskDetailID);
    if (!draft) return;
    for (const [key, id] of Object.entries(taskSettingControls)) draft.values[key] = document.getElementById(id).value;
    draft.dirty = true;
    draft.message = "\u6709\u672a\u4fdd\u5b58\u7684\u4fee\u6539\u3002";
    document.getElementById("task-settings-status").textContent = draft.message;
  });
  document.getElementById("task-settings-form").addEventListener("submit", saveTaskDetails);
  document.addEventListener("visibilitychange", () => {
    stopTaskDetails();
    if (currentPage === "task" && !document.hidden) loadTaskDetails();
  });
  window.addEventListener("pagehide", stopTaskDetails, { once: true });
}

function stopTaskDetails() {
  taskChart.clear();
  clearTimeout(taskDetailTimer);
  taskDetailRead++;
  taskDetailAbort?.abort();
}

function restoreTaskReturnFocus() {
  if (!taskDetailReturnID) return;
  const id = taskDetailReturnID;
  taskDetailReturnID = 0;
  if (document.activeElement !== document.getElementById("tasks-title")) return;
  const row = els.tasksContainer.querySelector(`[data-task-id="${id}"]`);
  const control = [...(row?.querySelectorAll('[data-action="details"], [data-task-menu]') || [])]
    .find(button => button.checkVisibility() && !button.disabled);
  control?.focus({ preventScroll: true });
}

function showTaskDetails(id, tab) {
  stopTaskDetails();
  taskDetailID = id;
  taskDetailTab = tab === "settings" ? "settings" : "info";
  taskDetailData = null;
  const content = document.querySelector(".task-detail-scroll");
  KDComponents.setPageLoading(content, true);
  syncTaskSettingsBusy();
  const heading = document.getElementById("task-detail-title");
  heading.removeAttribute("data-i18n-ignore");
  heading.textContent = "任务信息";
  document.getElementById("task-info-grid").replaceChildren();
  document.getElementById("task-location-grid").replaceChildren();
  renderTaskTransfer(null);
  document.getElementById("task-detail-percent").textContent = "";
  document.getElementById("task-detail-actions").replaceChildren();
  delete document.getElementById("task-detail-actions").dataset.status;
  document.getElementById("task-detail-progress").removeAttribute("value");
  document.getElementById("task-settings-fields").disabled = true;
  document.getElementById("task-settings-save").disabled = true;
  document.getElementById("task-info-panel").hidden = taskDetailTab !== "info";
  document.getElementById("task-settings-form").hidden = taskDetailTab !== "settings";
  for (const name of ["info", "settings"]) {
    const link = document.getElementById(`task-${name}-tab`);
    link.href = `#task/${id}/${name}`;
    if (name === taskDetailTab) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  document.getElementById("task-detail-status").textContent = "\u6b63\u5728\u8bfb\u53d6\u4efb\u52a1\u2026";
  document.getElementById("task-settings-status").textContent = taskDetailDrafts.get(id)?.message || "";
  loadTaskDetails();
}

async function loadTaskDetails() {
  if (currentPage !== "task" || document.hidden) return;
  if (typeof nativeWindowRole !== "undefined" && nativeWindowRole === "task-details" && (!nativeDetailOpen || nativeDetailDisposed)) return;
  clearTimeout(taskDetailTimer);
  taskDetailAbort?.abort();
  const controller = new AbortController();
  taskDetailAbort = controller;
  const id = taskDetailID, epoch = routeEpoch, version = ++taskDetailRead;
  const current = () => currentPage === "task" && routeEpoch === epoch && taskDetailID === id && taskDetailRead === version;
  try {
    const detail = await requestJSON(`/tasks/detail?id=${id}`, { signal: controller.signal });
    if (!current()) return;
    if (detail.id !== id || !detail.settings) throw new Error("\u4efb\u52a1\u54cd\u5e94\u65e0\u6548");
    const unchanged = JSON.stringify(detail) === JSON.stringify(taskDetailData)
      && !document.getElementById("task-detail-status").textContent;
    if (detail.groups) applyFileGroups(detail.groups);
    taskDetailData = detail;
    taskChart.sample(detail.status === "downloading" ? id : null, detail.downloadSpeed, detail.settings.maxSpeedBps);
    if (taskStatusByID.has(id)) taskStatusByID.set(id, detail.status);
    if (!unchanged) renderTaskDetails(detail);
    const content = document.querySelector(".task-detail-scroll");
    KDComponents.setPageLoading(content, false);
    document.getElementById("task-detail-status").textContent = "";
  } catch (error) {
    if (!current() || error.name === "AbortError") return;
    taskChart.clear();
    document.getElementById("task-detail-status").textContent = error.status === 404 ? "\u6b64\u4efb\u52a1\u5df2\u88ab\u79fb\u9664\u3002" : `读取失败，正在自动重试：${error.message}`;
    document.getElementById("task-settings-save").disabled = true;
    document.getElementById("task-detail-actions").replaceChildren();
    renderTaskTransfer(null);
    delete document.getElementById("task-detail-actions").dataset.status;
  } finally {
    if (current()) taskDetailTimer = setTimeout(loadTaskDetails, 2500);
  }
}

function renderTaskDetails(task) {
  const name = task.outputName || task.name;
  const heading = document.getElementById("task-detail-title");
  heading.toggleAttribute("data-i18n-ignore", Boolean(name));
  document.querySelector("title").toggleAttribute("data-i18n-ignore", Boolean(name));
  heading.textContent = name || `任务 #${task.id}`;
  document.title = heading.textContent;
  const errorMessage = task.error && formatTaskError(task);
  const facts = [
    ...(task.requiresMediaEngine ? [["引擎要求", "任务已保存，尚未开始。请在设置中启用支持媒体下载的 NEXT 3。"]] : []),
    ...(task.media ? [["媒体类型", `${task.media.protocol.toUpperCase()}${task.media.live ? " · 直播" : ""}`], ["已接收分片", taskDownloadedBytes(task.media.downloadedLength)]] : []),
    ...(task.updateDownload ? [["任务用途", "应用更新 · 下载完成后由更新服务校验，安装状态请在设置中查看"]] : []),
    ["\u6587\u4ef6\u540d", task.outputName || task.name, true],
    ["\u72b6\u6001", statusMeta[task.status]?.label], ["\u6587\u4ef6\u5927\u5c0f", taskBytes(task.totalLength || task.sizeHint)],
    ["\u5df2\u4e0b\u8f7d", taskDownloadedBytes(task.status === "done" ? task.totalLength : task.completedLength || 0)],
    ["\u4e0b\u8f7d\u901f\u5ea6", taskSpeed(task)], ["\u5269\u4f59\u65f6\u95f4", taskRemaining(task)],
    ["续传支持", "未报告"],
    ...(errorMessage ? [["\u9519\u8bef\u4fe1\u606f", errorMessage, errorMessage === task.error]] : []),
  ];
  renderTaskFacts("task-info-grid", facts);
  renderTaskFacts("task-location-grid", [
    ["分组", taskCategoryMeta(task.category).label], ["保存目录", task.folder], ["下载链接", task.link],
    ["添加时间", taskDate(task.createdAt)], ["引擎状态", task.progress],
  ]);
  renderTaskTransfer(task.transfer, task.status);
  document.getElementById("task-detail-percent").textContent = taskProgressLabel(task);
  renderTaskProgress(document.getElementById("task-detail-progress"), task);
  renderTaskDetailActions(task);
  if (taskDetailTab === "settings") renderTaskSettings(task);
}

function renderTaskFacts(id, facts) {
  const grid = document.getElementById(id);
  facts.forEach(([label, value, literal = false], i) => {
    if (!grid.children[i * 2]) grid.append(document.createElement("dt"), document.createElement("dd"));
    if (grid.children[i * 2].textContent !== label) grid.children[i * 2].textContent = label;
    const text = String(value || "\u2014");
    const field = grid.children[i * 2 + 1];
    field.toggleAttribute("data-i18n-ignore", literal);
    if (field.textContent !== text) field.textContent = text;
  });
  while (grid.children.length > facts.length * 2) grid.lastChild.remove();
}

function renderTaskDetailActions(task) {
  const actions = document.getElementById("task-detail-actions");
  const canFinish = task.media?.live && ["downloading", "paused", "queued"].includes(task.status) && task.media.state !== "finalizing";
  const shape = JSON.stringify([task.id, task.status, task.link, canFinish]);
  if (actions.dataset.status !== shape) {
    const focused = actions.contains(document.activeElement) ? document.activeElement.dataset.action : null;
    actions.innerHTML = `<button class="text-button icon-only" type="button" data-action="copy-link" data-link="${esc(task.link)}" aria-label="\u590d\u5236\u94fe\u63a5" data-tooltip="\u590d\u5236\u94fe\u63a5">${iconMarkup("copy")}</button>` + actionButton("open-folder", task.id, "\u6253\u5f00\u76ee\u5f55", false, "folder-open")
      + (task.status === "done" ? actionButton("preview", task.id, "预览文件", false, "search") + actionButton("open-file", task.id, "\u6253\u5f00\u6587\u4ef6") : task.status === "error" ? actionButton("requeue", task.id, "\u91cd\u8bd5", false, "retry") : task.status === "paused" ? actionButton("resume", task.id, "\u7ee7\u7eed", false, "play") : actionButton("pause", task.id, "\u6682\u505c", false, "pause"));
    actions.dataset.status = shape;
    const primary = actions.lastElementChild;
    primary.className = "kd-button secondary compact";
    const label = document.createElement("span");
    label.textContent = primary.getAttribute("aria-label");
    primary.append(label);
    if (canFinish) {
      actions.insertAdjacentHTML("beforeend", actionButton("finish-media", task.id, "结束录制并保存", false, "check"));
      const finish = actions.lastElementChild;
      finish.className = "kd-button secondary compact";
      const text = document.createElement("span"); text.textContent = "结束录制并保存"; finish.append(text);
    }
    if (focused) (actions.querySelector(`[data-action="${focused}"]`) || actions.querySelector("button"))?.focus({ preventScroll: true });
  }
}

function renderTaskSettings(task) {
  let draft = taskDetailDrafts.get(task.id);
  if (!draft && taskDetailDrafts.size >= 32) {
    // Only clean snapshots may be reclaimed; dirty and in-flight drafts are owned by the user.
    const disposable = [...taskDetailDrafts].find(([, value]) => !value.dirty && !value.saving);
    if (disposable) taskDetailDrafts.delete(disposable[0]);
    else {
      for (const id of Object.values(taskSettingControls)) document.getElementById(id).value = "";
      document.getElementById("task-settings-fields").disabled = true;
      document.getElementById("task-settings-fields").hidden = true;
      syncTaskSettingsBusy();
      document.getElementById("task-settings-status").textContent = "已有 32 个任务保留未保存或正在保存的设置。请先返回其中一个任务完成保存，再编辑此任务。";
      return;
    }
  }
  const latest = Object.fromEntries(Object.entries(task.settings).map(([key, value]) => [key, String(value)]));
  if (!draft || !draft.dirty && !draft.saving && draft.revision !== task.settingsRevision) {
    draft = { revision: task.settingsRevision, values: { ...latest }, base: latest, dirty: false, message: "" };
  } else if (draft.dirty && !draft.saving && draft.revision !== task.settingsRevision) {
    draft.values = reconcileReadDraft(draft.base || {}, draft.values, latest);
    draft.base = latest;
    draft.revision = task.settingsRevision;
    draft.message = "已同步最新设置，草稿已保留，请确认后保存。";
  }
  taskDetailDrafts.delete(task.id);
  taskDetailDrafts.set(task.id, draft);
  for (const [key, id] of Object.entries(taskSettingControls)) {
    const control = document.getElementById(id);
    if (document.activeElement !== control && control.value !== String(draft.values[key])) control.value = draft.values[key];
    control.disabled = task.status === "done" || task.status === "downloading" && key !== "maxSpeedBps";
  }
  document.getElementById("task-settings-fields").disabled = Boolean(draft.saving);
  document.getElementById("task-settings-fields").hidden = false;
  syncTaskSettingsBusy();
  document.getElementById("task-settings-status").textContent = draft.message || "";
}

function syncTaskSettingsBusy() {
  const saving = Boolean(taskDetailDrafts.get(taskDetailID)?.saving);
  const button = document.getElementById("task-settings-save");
  button.disabled = saving || !taskDetailDrafts.has(taskDetailID) || !taskDetailData || taskDetailData.status === "done";
  KDComponents.setBusyState(button, saving, { manageDisabled: false });
}

async function saveTaskDetails(event) {
  event.preventDefault();
  const id = taskDetailID, draft = taskDetailDrafts.get(id), epoch = routeEpoch;
  if (!draft || draft.saving || document.getElementById("task-settings-save").disabled) return;
  const values = Object.fromEntries(Object.entries(draft.values).map(([key, value]) => [key, Number(value)]));
  draft.saving = true;
  stopTaskDetails();
  document.getElementById("task-settings-fields").disabled = true;
  syncTaskSettingsBusy();
  try {
    const task = await requestJSON(`/tasks/detail?id=${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: draft.revision, values }) });
    const savedValues = Object.fromEntries(Object.entries(task.settings).map(([key, value]) => [key, String(value)]));
    Object.assign(draft, { revision: task.settingsRevision, values: savedValues, base: { ...savedValues }, dirty: false, message: "\u6b64\u4efb\u52a1\u7684\u8bbe\u7f6e\u5df2\u4fdd\u5b58\u3002" });
  } catch (error) {
    draft.message = error.status === 409 ? "设置已变更，正在自动同步，草稿已保留。" : `\u4fdd\u5b58\u5931\u8d25\uff1a${error.message}`;
  } finally {
    draft.saving = false;
    syncTaskSettingsBusy();
    if (currentPage === "task" && taskDetailID === id && epoch === routeEpoch) {
      document.getElementById("task-settings-status").textContent = draft.message;
      await loadTaskDetails();
    }
  }
}
