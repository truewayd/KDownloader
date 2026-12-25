import assert from "node:assert/strict";
import { dashboardSource as source } from "./helpers/truedownSource.mjs";
import test from "node:test";
import vm from "node:vm";
import "../shared/components.js";

function declaration(name) {
  const match = source.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n\\}`));
  assert.ok(match, name);
  return match[0];
}
function control(value = "") {
  const attributes = new Map();
  return {
    value, inert: false, textContent: "", files: [],
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    classList: { toggle() {} },
  };
}
const busyComponents = { setBusyState(button, busy) { button.setAttribute("aria-busy", busy); } };

test("settings bind the complete defaults snapshot to its revision before awaiting another save", async () => {
  let finishRuntime;
  const requests = [];
  const fields = new Map();
  const els = new Proxy({}, { get(_target, key) {
    if (!fields.has(key)) fields.set(key, control());
    return fields.get(key);
  } });
  const context = vm.createContext({
    els, document: {}, currentPage: "settings", currentSettingsPage: "general",
    settingsReady: new Set(["general"]), settingsMessages: new Map(), settingsDirtyControls: new Map(),
    EDITABLE_SETTINGS_PAGES: new Set(["general"]), settingsPanels: () => [],
    taskDefaultsRevision: 7, downloadSettings: { connections: 16, extra: "old value", folder: "D:\\Downloads" },
    DEFAULT_DOWNLOAD_SETTINGS: { connections: 16 }, KDComponents: busyComponents,
    optionalInt: () => 3, parseHeaders() {}, validateSettingsSpeed() {},
    invalidateSettingRead() {}, displaySpeed: () => ({ value: 0, unit: 1048576 }), renderQueueCapacity() {},
    normalizeServerRuntimeSettings: value => value, showToast() {},
    renderSettingsCategory() {}, applyTaskDefaults() {},
    requestJSON: (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      if (url === "/settings/runtime") return new Promise(resolve => { finishRuntime = resolve; });
      return Promise.resolve({});
    },
  });
  vm.runInContext(declaration("saveDownloadSettings"), context);
  const pending = context.saveDownloadSettings({ preventDefault() {} });
  assert.equal(els.settingsForm.inert, true, "the current category cannot be edited during a save");
  context.taskDefaultsRevision = 8;
  context.downloadSettings = { connections: 16, extra: "concurrent advanced change" };
  finishRuntime({ concurrentDownloads: 3, globalDownloadLimitBps: 0 });
  await pending;
  assert.equal(requests[1].body.values.extra, "old value");
  assert.equal(requests[1].body.values.folder, "D:\\Downloads", "download and network must not read the file-management directory control");
  assert.equal(requests[1].body.revision, 7, "the server must reject an old snapshot after a concurrent change");
  assert.equal(els.settingsForm.inert, false);
});

test("task speed zero overrides a nonzero default while blank inherits it", () => {
  const fields = { mSpeed: control("0"), mConns: control("64"), mTries: control("5"), mWait: control("3"), mExtra: control("") };
  const context = vm.createContext({
    els: fields, downloadSettings: { connections: 16, maxTries: 5, retryWait: 3 },
    settingsSpeedBps: () => 1024, settingsExtraArgs: () => [],
  });
  vm.runInContext(["buildOpts", "optionalInt", "optionalIntAllowZero", "lines"].map(declaration).join("\n"), context);
  assert.equal(vm.runInContext("buildOpts('m').maxSpeedBps", context), 0);
  assert.equal(vm.runInContext("buildOpts('m').connections", context), 64);
  fields.mSpeed.value = "";
  assert.equal(vm.runInContext("buildOpts('m').maxSpeedBps", context), 1024);
});

test("task submission locks the form once and closes immediately after successful dispatch", async () => {
  let complete;
  let dispatches = 0;
  let closed = 0;
  const messages = [];
  const fields = Object.fromEntries([
    "downloadForm", "submitTaskBtn", "mTorrentFile", "mLink", "mHeaders", "mReferer", "mFolder", "mName",
  ].map((name) => [name, control()]));
  const context = vm.createContext({
    els: fields, KDComponents: busyComponents, modalMode: "single", downloadSettings: {},
    parseLinks: () => ["https://example.test/file.zip"], parseHeaders: () => ({}), mergeHeaders: () => ({}),
    emptyToUndefined: () => undefined, optionalInt: () => 0, buildOpts: () => ({}), buildModuleOptions: () => ({}),
    mapLimitSettled: () => { dispatches++; return new Promise((resolve) => { complete = resolve; }); },
    loadTasks: async () => true, closeModal: () => { closed++; },
    showToast: (text) => messages.push(text), showModalMsg: (text) => { throw new Error(text); },
    formatStartOutcome: () => "Created", schedulePoll() {},
    window: { setTimeout() { assert.fail("success must not schedule a close against a future dialog"); } },
  });
  vm.runInContext(["isNativeTaskWindow", "submitTask", "setSubmitting", "buildTaskTransport"].map(declaration).join("\n"), context);
  const pending = vm.runInContext("submitTask({preventDefault(){}})", context);
  assert.equal(fields.downloadForm.inert, true);
  assert.equal(fields.downloadForm.getAttribute("aria-busy"), "true");
  await vm.runInContext("submitTask({preventDefault(){}})", context);
  assert.equal(dispatches, 1);
  complete([{ status: "fulfilled", value: "OK 1" }]);
  await pending;
  assert.equal(closed, 1);
  assert.deepEqual(messages, ["Created"]);
  assert.equal(fields.downloadForm.inert, false);
  assert.equal(fields.downloadForm.getAttribute("aria-busy"), "false");
});

test("modal errors and normal status messages have distinct live-region semantics", () => {
  const message = control();
  const context = vm.createContext({ els: { modalMsg: message } });
  vm.runInContext(declaration("showModalMsg"), context);
  vm.runInContext("showModalMsg('Failed', true)", context);
  assert.equal(message.getAttribute("role"), "alert");
  assert.equal(message.getAttribute("aria-live"), "assertive");
  vm.runInContext("showModalMsg('Ready')", context);
  assert.equal(message.getAttribute("role"), "status");
  assert.equal(message.getAttribute("aria-live"), "polite");
});

test("modal keyboard navigation recovers focus that starts outside the active dialog", () => {
  let focused = "";
  let prevented = false;
  const visible = { tabIndex: 0, matches: () => false, getClientRects: () => [1], checkVisibility: () => true, closest: () => null };
  const first = { ...visible, focus() { focused = "first"; } };
  const last = { ...visible, focus() { focused = "last"; } };
  const closedOverlay = { classList: { contains: () => false } };
  const overlay = { classList: { contains: () => true }, getRootNode: () => ({ activeElement: null }), querySelectorAll: () => [first, last] };
  const context = vm.createContext({
    KDComponents: globalThis.KDComponents,
    els: { dialogOverlay: closedOverlay, settingsOverlay: closedOverlay, overlay },
    document: { activeElement: {} },
    event: { key: "Tab", shiftKey: true, preventDefault() { prevented = true; } },
  });
  vm.runInContext(["isNativeTaskWindow", "onDocumentKeydown"].map(declaration).join("\n"), context);
  vm.runInContext("onDocumentKeydown(event)", context);
  assert.equal(focused, "last");
  assert.equal(prevented, true);
});

test("busy modal keyboard navigation keeps focus on the overlay while its form is inert", () => {
  let focused = false;
  let prevented = false;
  const inertInput = { tabIndex: 0, matches: () => false, closest: () => ({ inert: true }) };
  const closedOverlay = { classList: { contains: () => false } };
  const overlay = {
    classList: { contains: () => true }, getRootNode: () => ({ activeElement: null }), querySelectorAll: () => [inertInput],
    focus() { focused = true; },
  };
  const context = vm.createContext({
    KDComponents: globalThis.KDComponents,
    els: { dialogOverlay: closedOverlay, settingsOverlay: closedOverlay, overlay },
    event: { key: "Tab", preventDefault() { prevented = true; } },
  });
  vm.runInContext(["isNativeTaskWindow", "onDocumentKeydown"].map(declaration).join("\n"), context);
  vm.runInContext("onDocumentKeydown(event)", context);
  assert.equal(focused, true);
  assert.equal(prevented, true);
});

test("closing a nested dialog preserves the scroll lock of an underlying modal", () => {
  let locked = false;
  let settingsOpen = true;
  const closedOverlay = { classList: { contains: () => false } };
  const context = vm.createContext({
    els: {
      dialogOverlay: closedOverlay, settingsOverlay: closedOverlay,
      overlay: { classList: { contains: () => settingsOpen } },
    },
    document: { body: { classList: { toggle(name, active) { assert.equal(name, "modal-open"); locked = active; } } } },
  });
  vm.runInContext(declaration("syncModalScrollLock"), context);
  vm.runInContext("syncModalScrollLock()", context);
  assert.equal(locked, true);
  settingsOpen = false;
  vm.runInContext("syncModalScrollLock()", context);
  assert.equal(locked, false);
});

test("settings navigation stays immediate and a late category read never overwrites another page", async () => {
  let complete;
  let loads = 0;
  let rendered = 0;
  const runtimeRead = new Promise(resolve => { complete = resolve; });
  const panels = { general: { inert: false }, engine: { inert: false } };
  const content = { dataset: {}, scrollTop: 120 };
  const fields = Object.fromEntries(["settingsFooter", "settingsSaveStatus", "settingsReloadBtn", "settingsSaveBtn", "settingsResetBtn", "settingsLoadStatus"].map((name) => [name, control()]));
  fields.settingsLoadStatus.dataset = {};
  fields.btClientIdentity = control();
  const context = vm.createContext({
    els: fields, currentPage: "settings", currentSettingsPage: "general", routeEpoch: 1,
    KDComponents: { setPageLoading(root, loading) { root.dataset.loading = root.ariaBusy = String(loading); } },
    settingsLoads: new Map(), settingsReady: new Set(), settingsRendered: new Set(), settingsMessages: new Map(),
    cancelReadRetry() {}, scheduleReadRetry() {},
    EDITABLE_SETTINGS_PAGES: new Set(["general", "engine"]),
    scheduleSystemUpdateRefresh() {}, scheduleLANRefresh() {}, loadSystemUpdateState() {},
    trackerResearchSettings: {}, renderBitTorrentIdentity() {},
    document: { querySelectorAll: () => [], querySelector: selector => selector === ".settings-content" ? content : null, getElementById: () => control() },
    settingsPanels: (page) => [panels[page]],
    loadServerRuntimeSettings: () => { loads++; return runtimeRead; },
    loadServerTaskDefaults() {}, loadServerDownloadRules() {}, loadCollectionLayout() {}, loadSettingsOverview() {}, loadStartupSettings() {},
    loadFileGroupDefinitions() {}, loadFileGroupsEditor() { assert.fail("Engine must not create the file group editor"); },
    loadResolverModules() {}, loadAuthSettings() {}, loadTrackerResearchSettings() {},
    renderSettingsCategory() { rendered++; }, renderSettingsOverview() {},
  });
  vm.runInContext(declaration("initializeSettingsCategory") + "\n" + declaration("loadSettingsPage"), context);
  const first = context.loadSettingsPage();
  assert.equal(content.scrollTop, 0, "a new category starts at its title");
  assert.equal(content.dataset.loading, "true", "conceal controls while their snapshots are incomplete");
  content.scrollTop = 80;
  const second = context.loadSettingsPage();
  assert.equal(content.scrollTop, 80, "same-category refresh preserves scrolling");
  await Promise.resolve();
  assert.equal(loads, 1);
  assert.equal(panels.general.inert, true);
  context.currentSettingsPage = "engine";
  context.routeEpoch++;
  const engineLoad = context.loadSettingsPage();
  await Promise.resolve();
  assert.equal(panels.engine.inert, true, "engine identity also waits for runtime settings");
  complete();
  await engineLoad;
  assert.equal(rendered, 1);
  assert.equal(panels.engine.inert, false);
  assert.equal(content.dataset.loading, "false");
  await Promise.all([first, second]);
  assert.equal(rendered, 1, "late runtime settings must not reset an advanced draft");
  assert.equal(context.settingsReady.has("general"), true);
  assert.equal(content.dataset.loading, "false", "a late category must not conceal the active category");
});

test("single-task removal preserves selection on failure and clears it before a successful refresh", async () => {
  const selectedTaskIDs = new Set([7]);
  const taskStatusByID = new Map([[7, "done"]]);
  let fail = true;
  let synced = 0;
  const context = vm.createContext({
    currentPage: "tasks", selectedTaskIDs, taskStatusByID, taskLinkByID: new Map([[7, "https://example.test/7"]]), updateTaskIDs: new Set(),
    requestJSON: async () => fail ? { failed: [{ error: "database unavailable" }] } : { succeeded: [7] },
    syncSelectionControls() { synced++; }, showToast() {},
    loadTasks: async () => { assert.equal(selectedTaskIDs.size, 0); assert.equal(taskStatusByID.size, 0); },
  });
  vm.runInContext(declaration("runTaskAction"), context);
  await assert.rejects(context.runTaskAction("remove", 7, "Removed"), /database unavailable/);
  assert.equal(selectedTaskIDs.has(7), true);
  assert.equal(taskStatusByID.get(7), "done");
  assert.equal(synced, 0);
  fail = false;
  await context.runTaskAction("remove", 7, "Removed");
  assert.equal(synced, 1);
});

test("a pending row operation stays busy after polling and cannot be dispatched twice", async () => {
  const button = control();
  button.dataset = { action: "pause", id: "7" };
  let complete;
  let writes = 0;
  const context = vm.createContext({
    els: { tasksContainer: { querySelectorAll: () => [button] } },
    activeTaskActions: new Set(), KDComponents: busyComponents, updateTaskIDs: new Set(), taskDetailData: null,
    runTaskAction: () => { writes++; return new Promise((resolve) => { complete = resolve; }); },
    iconMarkup: () => "", showToast() {},
  });
  vm.runInContext(["onTaskAction", "setTaskActionBusy", "actionButton"].map(declaration).join("\n"), context);
  const event = { target: { closest: () => button } };
  const pending = context.onTaskAction(event);
  await context.onTaskAction(event);
  assert.equal(writes, 1);
  assert.equal(button.getAttribute("aria-busy"), "true");
  assert.match(context.actionButton("pause", 7, "Pause"), /disabled aria-busy="true"/);
  complete();
  await pending;
  assert.equal(context.activeTaskActions.size, 0);
  assert.doesNotMatch(context.actionButton("pause", 7, "Pause"), /disabled/);
});

test("a changed task page preserves keyboard focus on the same row control", () => {
  const row = { dataset: { taskId: "7" } };
  const original = { dataset: { selectTask: "" }, closest: () => row };
  let restored = false;
  const replacement = { dataset: { selectTask: "" }, closest: () => row, focus() { restored = true; } };
  const context = vm.createContext({
    document: { activeElement: original },
    els: { tasksContainer: { contains: (element) => element === original, querySelectorAll: () => [replacement], querySelector: () => ({ dataset: { sort: "status:asc" }, querySelector: () => ({}) }) } },
    currentTasks: [], currentTotal: 1, selectedTaskIDs: new Set(), taskStatusByID: new Map(), taskLinkByID: new Map(), updateTaskIDs: new Set(),
    fileGroupsState: { revision: 0 }, taskDetailReturnID: 0, currentCategory: "", currentModule: "", currentOffset: 0, currentFilter: "all", currentSearch: "", currentSort: "status", currentSortOrder: "asc",
    lastTaskRenderSignature: "", syncSelectionControls() {}, taskRow: () => "", sortableHeading: () => "",
    reconcileTaskRows() { context.document.activeElement = null; },
    updateTaskViewport() {},
  });
  vm.runInContext(["renderTasks", "taskControlKey", "rememberTaskMetadata"].map(declaration).join("\n"), context);
  context.renderTasks([{ id: 7, status: "downloading", progress: "25%" }]);
  assert.equal(restored, true);
});

test("returning from task details never steals focus moved during the page request", () => {
  const heading = {};
  let focused = 0;
  const context = vm.createContext({
    taskDetailReturnID: 7,
    document: { activeElement: {}, getElementById: () => heading },
    els: { tasksContainer: { querySelector: () => ({ focus() { focused++; } }) } },
  });
  vm.runInContext(declaration("restoreTaskReturnFocus"), context);
  context.restoreTaskReturnFocus();
  assert.equal(focused, 0);
  assert.equal(context.taskDetailReturnID, 0);
  context.document.activeElement = heading;
  context.restoreTaskReturnFocus();
  assert.equal(focused, 0, "later polling cannot restore a consumed return target");
});

test("progress polling retains every row control and changes only its progress label", () => {
  const task = { id: 7, revision: 1, status: "downloading", name: "file.zip", progress: "25%" };
  const progress = { textContent: "20%", dataset: { tooltip: "20%" } };
  const checkbox = { checked: true };
  const row = {
    dataset: { taskId: "7" },
    taskShape: JSON.stringify([task.status, task.outputName, task.name, task.folder, task.link, task.error, task.category, "Other", "file", task.updateDownload]),
    querySelector: (query) => query === ".progress-line" ? progress : checkbox,
  };
  const body = { children: [row], insertBefore() { assert.fail("unchanged rows must not be moved"); } };
  const context = vm.createContext({
    document: { createElement() { assert.fail("progress-only refresh must not parse replacement HTML"); } },
    currentOffset: 0, selectedTaskIDs: new Set([7]),
    taskCategoryMeta: () => ({ label: "Other", icon: "file" }), taskProgressLabel: task => task.progress,
    renderTaskProgress: control => { control.value = 25; }, taskBytes: () => "-", taskSpeed: () => "-", taskRemaining: () => "-", taskDate: () => "-",
  });
  vm.runInContext(declaration("reconcileTaskRows"), context);
  context.reconcileTaskRows(body, [task]);
  assert.equal(body.children[0], row);
  assert.equal(progress.textContent, "25%");
  assert.equal(progress.dataset.tooltip, "25%");
  assert.equal(checkbox.checked, true);
  context.reconcileTaskRows(body, [{ ...task, progress: "50%" }], "restarted-core");
  assert.equal(progress.textContent, "50%", "a restarted core may reuse task IDs and revisions");
  assert.equal(body.children[0], row, "restart updates values while preserving controls");
});

test("a settings read started before a mutation cannot overwrite its persisted result", async () => {
  let complete;
  let value = "saved";
  const context = vm.createContext({
    settingReadVersions: new Map(), settingReadRequests: new Map(), settingSnapshotsKnown: new Set(),
    requestJSON: () => new Promise((resolve) => { complete = resolve; }),
  });
  vm.runInContext(["invalidateSettingRead", "readSettingSnapshot"].map(declaration).join("\n"), context);
  const pending = context.readSettingSnapshot("runtime", "/settings/runtime", (next) => { value = next; });
  context.invalidateSettingRead("runtime");
  complete("stale");
  await pending;
  assert.equal(value, "saved");
});
test("legacy defaults import never overwrites an already configured profile", async () => {
  let reads = 0, writes = 0, removed = false;
  const context = vm.createContext({
    DEFAULT_DOWNLOAD_SETTINGS: { connections: 16 }, taskDefaultsRevision: 0, taskDefaultsLoad: null,
    DOWNLOAD_DEFAULTS_KEY: "legacy", downloadSettings: {},
    localStorage: { getItem: () => '{"connections":8}', removeItem: () => { removed = true; } },
    loadDownloadSettings: () => ({ connections: 8 }),
    requestJSON: async (_path, options) => {
      if (options?.method === "POST") { writes++; throw Object.assign(new Error("conflict"), { status: 409 }); }
      reads++;
      return reads === 1 ? { revision: 0, values: { connections: 16 } } : { revision: 2, values: { connections: 4 } };
    },
  });
  vm.runInContext(["applyTaskDefaults", "loadServerTaskDefaults"].map(declaration).join("\n"), context);
  await Promise.all([context.loadServerTaskDefaults(), context.loadServerTaskDefaults()]);
  assert.equal(writes, 1);
  assert.equal(reads, 2);
  assert.equal(context.downloadSettings.connections, 4);
  assert.equal(removed, true);
  context.applyTaskDefaults({ revision: 1, values: { connections: 32 } });
  assert.equal(context.downloadSettings.connections, 4, "late reads must not regress persisted preferences");
});

test("failed legacy preferences import retains local data for retry", async () => {
  let removed = false;
  const context = vm.createContext({
    DEFAULT_DOWNLOAD_SETTINGS: {}, taskDefaultsRevision: 0, taskDefaultsLoad: null,
    DOWNLOAD_DEFAULTS_KEY: "legacy", downloadSettings: {},
    localStorage: { getItem: () => '{}', removeItem: () => { removed = true; } },
    loadDownloadSettings: () => ({}),
    requestJSON: async (_path, options) => {
      if (options?.method === "POST") throw new Error("disk full");
      return { revision: 0, values: {} };
    },
  });
  vm.runInContext(["applyTaskDefaults", "loadServerTaskDefaults"].map(declaration).join("\n"), context);
  await assert.rejects(context.loadServerTaskDefaults(), /disk full/);
  assert.equal(removed, false);
  assert.equal(context.taskDefaultsLoad, null);
});
