import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = file => readFileSync(new URL("../" + file, import.meta.url), "utf8").replace(/\r\n?/g, "\n");
const components = source("shared/components.js");
const shared = source("shared/ui.js");
const popup = source("popup/popup.js");
const settings = source("settings.js");
const ready = { provider: "relay", enabled: true, seeded: true, lastSuccess: Date.now() };

function harness() {
  const messages = [], events = {}, timers = new Map();
  const document = { hidden: false, addEventListener(name, handler) { events[name] = handler; } };
  const context = vm.createContext({
    document, chrome: { runtime: { sendMessage(message, reply) { messages.push({ message, reply }); } } },
    KDI18n: { get: (key, args = []) => [key, ...args].join(" ") },
    setTimeout(handler, ms) { timers.set(handler, ms); return handler; },
    clearTimeout(handler) { timers.delete(handler); },
  });
  vm.runInContext(components, context);
  vm.runInContext(shared, context);
  return { context, messages, timers, visibility(hidden) { document.hidden = hidden; events.visibilitychange(); } };
}

test("sync readers collapse bursts, skip superseded results and suspend while hidden", async () => {
  const { context, messages, timers, visibility } = harness();
  const observed = [];
  const reader = context.KDUI.createSyncReader(s => observed.push(s), () => observed.push("failed"), { idle: 30000 });
  const first = reader.refresh();
  for (let i = 0; i < 40; i++) assert.equal(reader.refresh(), first);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message.action, "historySync.status");
  messages[0].reply({ success: false });
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 2);
  messages[1].reply({ status: ready });
  await first;
  assert.deepEqual(observed, [ready]);
  assert.deepEqual([...timers.values()], [30000]);
  const old = reader.refresh();
  const busy = { ...ready, running: true };
  reader.publish(busy);
  messages[2].reply({ status: ready });
  await old;
  assert.deepEqual(observed, [ready, busy]);
  assert.deepEqual([...timers.values()], [2000]);
  const stale = reader.refresh();
  visibility(true);
  messages[3].reply({ success: false });
  await stale;
  assert.equal(timers.size, 0);
  await reader.refresh();
  assert.equal(messages.length, 4);
  visibility(false);
  messages[4].reply({ success: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observed, [ready, busy, "failed"]);
  assert.deepEqual([...timers.values()], [5000]);
  const off = reader.refresh();
  messages[5].reply({ status: { provider: "off" } });
  await off;
  assert.equal(timers.size, 0);
});

test("sync summary prioritizes a live retry and keeps error, queue and completed states distinct", () => {
  const { context: { KDUI } } = harness();
  const failed = { ...ready, error: "network", pending: 3, retryAt: Date.now() + 60000 };
  const error = KDUI.syncSummary(failed);
  assert.equal(error.state, "error");
  assert.equal(error.title, "cloudNetwork");
  assert.match(error.detail, /cloudPending 3.*cloudRetry.*cloudLast/);
  const running = KDUI.syncSummary({ ...failed, running: true }, true);
  assert.equal(running.state, "running");
  assert.equal(running.title, "cloudBusy");
  assert.equal(running.detail, "cloudPending 3");
  assert.equal(KDUI.syncSummary({ ...ready, pending: 2 }).state, "queued");
  assert.equal(KDUI.syncSummary(ready).state, "ready");
  assert.equal(KDUI.syncSummary({ provider: "gist" }).state, "off");
  assert.equal(KDUI.syncError("unrecognized detail"), "cloudNetwork");
});

function element() {
  const attrs = {}, hidden = new Set();
  return {
    dataset: {}, disabled: false,
    setAttribute(name, value) { attrs[name] = value; },
    removeAttribute(name) { delete attrs[name]; },
    getAttribute(name) { return attrs[name] ?? null; },
    classList: {
      toggle(name, on) { if (on) hidden.add(name); else hidden.delete(name); },
      contains(name) { return hidden.has(name); },
    },
    append(child) { child.parentElement = this; },
    before(child) { child.parentElement = this.parentElement; },
  };
}

test("backup errors use localized actions and keep response bodies out of notifications", () => {
  const { context: { KDUI } } = harness();
  for (const [error, key] of [
    [new Error("No GitHub token configured"), "gistAccessRequired"],
    [new Error("Gist update failed: 403 Forbidden - private response"), "gistAccessRequired"],
    [new Error("Gist fetch failed: 404 Not Found"), "gistIdRequired"],
    [new Error("History changed during export; retry the export"), "historyChanged"],
    [new Error("History import file exceeds the 64 MiB safety limit"), "historyFileSize"],
    [new Error("History import exceeds the 1,000,000 record safety limit"), "historyRecordCount"],
    [new Error("Request timed out"), "historyTaskPending"],
    [new Error("Gist upload completed, but configuration changed; current settings were preserved"), "gistConfigChanged"],
    [new Error("busy"), "syncConflict"],
    [new Error("unknown response with private details"), "gistUploadFailed"],
  ]) assert.equal(KDUI.actionError(error, "gistUploadFailed"), key);
  assert.equal(KDUI.actionError(new SyntaxError("file content"), "historyImportFailed"), "historyFileInvalid");
  assert.equal(KDUI.actionError(new SyntaxError("file content"), "watchImportFailed"), "watchFileInvalid");
});

test("popup uses the selected provider, retries once and routes setup errors to settings", async () => {
  const { context, messages } = harness();
  const controls = Object.fromEntries(["popup-relay", "popup-relay-status", "popup-relay-run", "sync-progress"].map(id => [id, element()]));
  const panel = controls["popup-relay"], button = controls["popup-relay-run"], progress = controls["sync-progress"];
  const title = {}, detail = {}, icon = element(), calls = [], tabs = [], notices = [];
  button.parentElement = panel;
  button.querySelector = () => icon;
  controls["popup-relay-status"].querySelector = selector => selector === "strong" ? title : detail;
  context.document.getElementById = id => controls[id];
  context.chrome.tabs = { create: async target => tabs.push(target.url) };
  context.chrome.runtime.getURL = path => "extension/" + path;
  context.gistPanel = element();
  context.gistUploadBtn = element();
  context.gistDownloadBtn = element();
  context.t = context.KDI18n.get;
  context.KDUI = { ...context.KDUI, createSyncProgress: () => status => { progress.running = status.running || status.gistStage; } };
  context.showSuccess = context.showError = text => notices.push(text);
  context.safeSendMessage = (message, timeout, options) => new Promise(resolve => calls.push({ message, timeout, options, resolve }));
  vm.runInContext(popup.slice(popup.indexOf("const syncProgress ="), popup.indexOf("let globalProgressRevision")), context);
  context.renderPopupSync({ provider: "gist", gistStage: "upload" });
  assert.equal(context.gistPanel.classList.contains("kd-hidden"), false);
  assert.equal(context.gistUploadBtn.disabled, true);
  assert.equal(context.gistDownloadBtn.disabled, true);
  await context.runPopupGist(context.gistDownloadBtn, () => assert.fail("Gist already running"));
  context.renderPopupSync({ provider: "gist" });
  let finish;
  const upload = context.runPopupGist(context.gistUploadBtn, () => new Promise(resolve => { finish = resolve; }));
  assert.equal(context.gistUploadBtn.getAttribute("aria-busy"), "true");
  context.renderPopupSync({ provider: "gist" });
  assert.equal(context.gistDownloadBtn.disabled, true);
  await context.runPopupGist(context.gistDownloadBtn, () => assert.fail("duplicate click"));
  finish();
  await new Promise(setImmediate);
  messages.shift().reply({ status: { provider: "gist" } });
  await upload;
  assert.equal(context.gistUploadBtn.disabled, false);
  assert.equal(context.gistDownloadBtn.disabled, false);
  assert.equal(progress.parentElement, context.gistPanel);
  assert.equal(panel.classList.contains("kd-hidden"), true);
  await context.runPopupSync();
  assert.equal(calls.length, 0);
  context.renderPopupSync({ ...ready, error: "network" });
  assert.equal(context.gistPanel.classList.contains("kd-hidden"), true);
  assert.equal(progress.parentElement, panel);
  assert.equal(button.getAttribute("aria-label"), "cloudRetryNow");
  const first = context.runPopupSync();
  await context.runPopupSync();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.action, "historySync.run");
  assert.equal(calls[0].options.retries, 0);
  assert.equal(button.disabled, true);
  calls[0].resolve({ status: { ...ready, running: true, error: "network" } });
  await first;
  assert.equal(button.disabled, true);
  assert.equal(progress.running, true);
  assert.deepEqual(notices, []);
  context.renderPopupSync({ ...ready, error: "permission" });
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-label"), "syncOpenSettings");
  assert.match(icon.getAttribute("href"), /#icon-settings$/);
  await context.runPopupSync();
  assert.deepEqual(tabs, ["extension/settings.html#history-sync"]);
  assert.equal(calls.length, 1);
  context.renderPopupSync({ provider: "off" });
  assert.equal(panel.classList.contains("kd-hidden"), true);
  assert.equal(context.gistPanel.classList.contains("kd-hidden"), true);
  assert.doesNotMatch(popup, /action: "gist.getConfig"/);
});

test("an obsolete backend probe cannot enable a changed form or release a newer probe's save lock", async () => {
  const { context } = harness();
  const control = element(), progress = element(), calls = [], errors = [];
  Object.assign(context, {
    resolutionProbe: null, settingsLoaded: true, t: key => key,
    $: id => id === "backend-auto-resolve" ? control : progress,
    backendFormConfig: () => ({}),
    updateBackendVisibility() { control.disabled = Boolean(context.resolutionProbe); },
    setSaveAvailable(value) { context.canSave = value; },
    showToast: (...args) => errors.push(args),
    sendMessage: () => new Promise((resolve, reject) => calls.push({ resolve, reject })),
  });
  vm.runInContext(settings.slice(settings.indexOf("function setResolutionProbe"), settings.indexOf("function bindEvents()")), context);
  control.checked = true;
  const first = context.checkResolution();
  assert.equal(context.canSave, false);
  assert.equal(control.getAttribute("aria-busy"), "true");
  context.invalidateProbe();
  assert.equal(context.canSave, true);
  control.checked = true;
  const second = context.checkResolution();
  calls[0].reject(Error("stale"));
  await first;
  assert.deepEqual(errors, []);
  assert.equal(control.disabled, true);
  assert.equal(context.canSave, false);
  calls[1].resolve();
  await second;
  assert.equal(control.checked, true);
  assert.equal(control.disabled, false);
  assert.equal(context.canSave, true);
  assert.equal(progress.textContent, "");
});
