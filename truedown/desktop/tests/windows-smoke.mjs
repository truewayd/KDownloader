import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { readToastPlacement, assertToastBounds } from "./toast-layout.mjs";

// Keep the exact failing assertion available through the public Checks API.
// This observer does not catch the error or change the process exit status.
process.on("uncaughtExceptionMonitor", error => {
  const message = `${error.stack || error.message}${error.condition ? `\nCondition: ${error.condition}` : ""}`;
  console.error(`::error::${message.slice(0, 16000).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
});

if (process.platform !== "win32") throw new Error("This acceptance test requires Windows WebView2");
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.resolve(process.argv[2] || path.join(desktop, "target/debug"));
const shellName = process.argv[3] || "TrueDown.exe";
const fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "truedown-window-review-")));
const installation = path.join(fixture, "Application with spaces");
const profile = path.join(fixture, "Profile with spaces");
await fs.mkdir(installation);
// First launch imports this flat preference and creates the isolated profile layout.
await fs.mkdir(profile);
await fs.writeFile(path.join(profile, "truedown.updates.json"), JSON.stringify({
  schemaVersion: 1, autoUpdateTrueDown: false, autoUpdateNext: false, enginePreference: "stable",
}));
for (const name of [shellName, "truedown-core.exe", "truedown-cli.exe", "aria2c.exe"]) {
  await fs.copyFile(path.join(source, name), path.join(installation, name));
}
async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}
async function waitUntil(check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Native acceptance test timed out");
}
const port = await freePort(), debugPort = await freePort();
function launchDesktop(background = true) { return spawn(path.join(installation, shellName), [...(background ? ["--background"] : []), "--data-dir", profile], {
  windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env, TRUEDOWN_DESKTOP_TEST: "1", TRUEDOWN_ADDR: `127.0.0.1:${port}`,
    TRUEDOWN_DESKTOP_TEST_SMALL_WORK_AREA: "1",
    TRUEDOWN_DESKTOP_TEST_DEBUG_PORT: String(debugPort),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "",
    TRUEDOWN_API_TOKEN: "", TRUEDOWN_REQUIRE_TOKEN: "", TRUEDOWN_TLS_CERT: "", TRUEDOWN_TLS_KEY: "",
  },
}); }
const child = launchDesktop();
let launchError;
child.on("error", error => { launchError = error; });
let startupDiagnostics = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { startupDiagnostics = (startupDiagnostics + chunk.toString()).slice(-16000); });
let browser, main, downloadFixture;
const invoke = (page, command, args) => page.evaluate(({ command, args }) => window.__TAURI__.core.invoke(command, args), { command, args });
const isNavigationContextError = error => /\bExecution context was destroyed\b|\bCannot find context with specified id\b/.test(error?.message || "");
// Hidden WebView2 windows may suspend animation frames and page timers. Poll
// from the driver, with one evaluation at a time and a fixed overall deadline.
async function waitForNativeCondition(page, predicate, arg) {
  let deadlineTimer, pollTimer, finishPoll, stopped = false, evaluating = false;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      const error = new Error("Native condition timed out after 10000ms");
      error.name = "TimeoutError";
      error.conditionFailure = "deadline";
      error.evaluationPending = evaluating;
      error.condition = String(predicate);
      reject(error);
    }, 10000);
  });
  const poll = async () => {
    while (!stopped) {
      let ready;
      evaluating = true;
      try { ready = await page.evaluate(predicate, arg); }
      catch (error) {
        if (stopped) return;
        // Initial navigation replaces the execution context. Only this known
        // transient error may retry; closed pages and script errors must fail.
        if (page.isClosed() || !isNavigationContextError(error)) throw error;
      }
      finally { evaluating = false; }
      if (stopped) return;
      if (ready) return ready;
      await new Promise(resolve => {
        finishPoll = resolve;
        pollTimer = setTimeout(() => { finishPoll = undefined; resolve(); }, 100);
      });
    }
  };
  try {
    return await Promise.race([poll(), deadline]);
  } finally {
    stopped = true;
    clearTimeout(deadlineTimer);
    clearTimeout(pollTimer);
    finishPoll?.();
  }
}
const api = async (page, method, route, body) => {
  const response = await invoke(page, "core_request", { request: { method, path: route, ...(body ? { body: JSON.stringify(body) } : {}) } });
  assert.equal(response.status, 200, response.body);
  return JSON.parse(response.body);
};
async function waitForNativeTaskForm(page, kind) {
  try {
    await waitForNativeCondition(page, () => typeof nativeTaskFormReady !== "undefined" && nativeTaskFormReady);
  } catch (error) {
    let timer;
    try {
      const diagnostic = error.evaluationPending ? { unavailable: "evaluation-pending" } : await Promise.race([
        page.evaluate(() => {
          const state = typeof nativeTaskPreferences === "undefined" ? null : nativeTaskPreferences;
          const message = document.getElementById("modal-msg");
          const text = message?.textContent || "";
          // Classify the status locally; never return error text, drafts or credentials.
          const modalStatus = !message ? "missing" : !text ? "empty"
            : text.startsWith("正在读取下载默认值") ? "loading"
            : text.startsWith("读取默认值失败") ? "initial-read-failed"
            : text.startsWith("读取当前下载选项失败") ? "refresh-failed" : "other";
          return {
            documentState: document.readyState, hidden: document.hidden,
            ready: typeof nativeTaskFormReady === "undefined" ? null : nativeTaskFormReady,
            initializationPending: typeof nativeTaskFormLoad === "undefined" ? null : Boolean(nativeTaskFormLoad),
            disposed: state?.disposed ?? null, requested: state?.requested ?? null,
            pending: state ? Boolean(state.pending) : null,
            formInert: document.getElementById("download-form")?.inert ?? null, modalStatus,
          };
        }).catch(() => ({ unavailable: page.isClosed() ? "page-closed" : "evaluation-failed" })),
        new Promise(resolve => { timer = setTimeout(() => resolve({ unavailable: "diagnostic-timeout" }), 2000); }),
      ]);
      throw new Error(`Native task form ${kind} readiness failed: ${JSON.stringify(diagnostic)}`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }
}
const errors = [];
function childrenOf(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' | Select-Object ProcessId,Name | ConvertTo-Json -Compress`], { windowsHide: true, encoding: "utf8" });
  return output.trim() ? [JSON.parse(output)].flat() : [];
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function nativeWindows() {
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(desktop, "tests/windows-native-state.ps1"), "-ProcessId", String(child.pid)], {
    windowsHide: true, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024,
  });
  return JSON.parse(output);
}
async function appearance(page, kind) {
  return page.evaluate(kind => {
    const color = selector => {
      const value = getComputedStyle(document.querySelector(selector)).backgroundColor;
      const channels = value.match(/[\d.]+/g).map(Number);
      return { value, alpha: channels[3] ?? 1, brightness: channels.slice(0, 3).reduce((sum, value) => sum + value, 0) / 3 };
    };
    const working = { main: "#tasks-page", settings: "#settings-form", logs: "#logs-page", about: "body > main", "new-task": "#overlay > .modal", "task-details": ".task-detail-page" }[kind];
    const chrome = { main: [".sidebar", ".app-shell", ".dashboard"], settings: [".settings-page", ".settings-nav", ".app-shell", ".dashboard"], logs: [".app-shell", ".dashboard"], about: [], "new-task": ["#overlay"], "task-details": [".app-shell", ".dashboard"] }[kind];
    const outer = getComputedStyle(document.querySelector(kind === "about" ? working : kind === "new-task" ? "#overlay" : ".dashboard"));
    return {
      scheme: getComputedStyle(document.documentElement).colorScheme,
      material: document.documentElement.dataset.material,
      reducedTransparency: matchMedia("(prefers-reduced-transparency: reduce)").matches,
      root: color("html"), body: color("body"), working: color(working),
      shadow: getComputedStyle(document.querySelector(working)).boxShadow,
      chrome: [".native-titlebar", ...chrome].map(selector => ({
        selector, ...color(selector), image: getComputedStyle(document.querySelector(selector)).backgroundImage,
      })),
      inset: parseFloat(kind === "about" ? outer.marginInlineStart : outer.paddingInlineStart),
      mainInsets: kind === "main" ? {
        top: parseFloat(outer.paddingBlockStart), right: parseFloat(outer.paddingInlineEnd),
        bottom: parseFloat(outer.paddingBlockEnd), left: parseFloat(outer.paddingInlineStart),
      } : undefined,
    };
  }, kind);
}
async function verifyAppearance(pages, scheme, forcedColors = "none", reducedTransparency = false) {
  const mediaSessions = [];
  for (const page of Object.values(pages)) {
    await page.emulateMedia({ colorScheme: scheme, forcedColors, reducedMotion: "reduce" });
    if (reducedTransparency) {
      const media = await page.context().newCDPSession(page);
      mediaSessions.push(media);
      await media.send("Emulation.setEmulatedMedia", { features: [
        { name: "prefers-color-scheme", value: scheme },
        { name: "forced-colors", value: forcedColors },
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-reduced-transparency", value: "reduce" },
      ] });
    }
  }
  const titles = await main.evaluate(async () => Promise.all((await window.__TAURI__.window.getAllWindows()).map(async window => ({ label: window.label, title: await window.title() }))));
  let states;
  await waitUntil(async () => {
    states = nativeWindows();
    for (const { label, title } of titles) {
      const state = states.find(state => state.title === title);
      if (!state || state.darkResult !== 0 || Boolean(state.dark) !== (scheme === "dark")) return false;
      const material = await pages[label].evaluate(() => document.documentElement.dataset.material);
      if (!material || ((forcedColors === "active" || reducedTransparency) && material !== "solid")) return false;
      const native = state.backdropResult === 0 && state.backdrop === 2;
      if ((material === "native") !== native) return false;
    }
    return true;
  }).catch(error => { throw new Error(`${error.message}: ${scheme}/${forcedColors}/reduce=${reducedTransparency} native states ${JSON.stringify(states)}`); });
  const suffix = forcedColors === "active" ? `${scheme}-forced-colors` : reducedTransparency ? `${scheme}-reduced-transparency` : scheme;
  const evidence = { scheme, forcedColors, reducedTransparency, windows: states, pages: {} };
  for (const [kind, page] of Object.entries(pages)) {
    const state = states.find(state => state.title === titles.find(window => window.label === kind).title);
    assert.equal(state.clientTopInset, 0, `${kind} must extend the entire top edge for DWM caption painting`);
    assert.deepEqual(state.captionHits, [8, 9, 20], `${kind} must expose genuine minimize, maximize and close hit targets`);
    assert.equal(state.captionExcludedFromWebView, true, `${kind} WebView must not obscure native caption controls`);
    assert.equal(state.webViewCoversContent, true, `${kind} WebView clip must reach both lower corners after resizing`);
    assert.equal(state.captionDragHit, 2, `${kind} title strip must expose HTCAPTION`);
    assert.equal(state.captionDragExcludedFromWebView, true, `${kind} WebView must leave native caption input open`);
    assert.equal(state.topResizeHit, 12, `${kind} must keep the top native resize edge`);
    assert.equal(state.resizable, true, `${kind} keeps native sizing`);
    assert.equal(state.maximizable, true, `${kind} keeps native maximize`);
    assert.equal(state.minimizable, true, `${kind} keeps native minimize`);
    assert.equal(state.iconWidth, 256, `${kind} must supply a full-resolution native icon`);
    assert.equal(state.iconHeight, 256);
    assert.equal(state.taskbarIconMatchesWindow, true, `${kind} must expose its own icon to the taskbar`);
    assert.ok(state.iconPixels, `${kind} native icon pixels must be readable`);
    if (kind !== "main") {
      const main = states.find(value => value.title === titles.find(window => window.label === "main").title);
      assert.notEqual(state.iconPixels, main.iconPixels, `${kind} must not inherit the TrueDown taskbar icon`);
    }
    assert.equal((await invoke(page, "frame_state")).decorated, true);
    assert.equal(await page.locator(".native-titlebar").count(), 1);
    assert.equal(await page.locator("[data-window-action]").count(), 0);
    assert.equal(state.visible, false, `${kind} must remain hidden during appearance acceptance`);
    const view = await appearance(page, kind);
    evidence.pages[kind] = view;
    if (reducedTransparency) assert.equal(view.reducedTransparency, true);
    if (forcedColors !== "active") {
      assert.equal(view.scheme, scheme);
      assert.equal(view.shadow, "none", `${kind} permanent content must not cast a floating shadow`);
      assert.ok(view.working.alpha === 1 || (view.material === "solid" && view.body.alpha === 1), `${kind} working surface must be opaque`);
      const working = view.working.alpha === 1 ? view.working : view.body;
      assert.equal(working.brightness > 128, scheme === "light", `${kind} working surface must match the native frame theme`);
      if (kind === "main") {
        assert.deepEqual(view.mainInsets, { top: 8, right: 8, bottom: 8, left: 0 },
          "main must retain its outer material insets and share the sidebar's inner edge");
      } else {
        assert.equal(view.inset, kind === "settings" ? 0 : 8, `${kind} must retain its outer material inset`);
      }
    }
    if (view.material === "native") {
      assert.equal(view.root.alpha, 0);
      assert.equal(view.body.alpha, 0);
      for (const chrome of view.chrome) {
        assert.equal(chrome.alpha, 0, `${kind} ${chrome.selector} must expose native material`);
        assert.equal(chrome.image, "none", `${kind} ${chrome.selector} must not tint the backdrop`);
      }
    } else {
      assert.equal(view.body.alpha, 1, `${kind} fallback must cover the native backdrop`);
    }
    // CDP captures WebView pixels; native geometry is checked separately above.
    // Rust tests inspect caption backing pixels. Hidden captures cannot prove
    // visible glyphs in DWM's final composition.
    await page.screenshot({ path: path.join(fixture, `${kind}-${suffix}.png`), omitBackground: true });
  }
  await fs.writeFile(path.join(fixture, `appearance-${suffix}.json`), JSON.stringify(evidence, null, 2) + "\n");
  for (const media of mediaSessions) await media.detach();
}
try {
  await waitUntil(async () => {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Desktop exited before WebView readiness (code=${child.exitCode}, signal=${child.signalCode})`);
    return fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(2500) }).then(response => response.ok, () => false);
  // The core handshake itself allows 60 seconds. Cold CI WebView2 initialization
  // starts only after it completes, so readiness must cover both phases.
  }, 90000).catch(async error => {
    const coreReady = await fetch(`http://127.0.0.1:${port}/system/info`, { signal: AbortSignal.timeout(2500) }).then(response => response.ok, () => false);
    for (const log of [path.join(profile, "logs", "truedown.log"), path.join(profile, "truedown.log")]) {
      startupDiagnostics += await fs.readFile(log, "utf8").then(text => `\nCore log: ${text.slice(-12000)}`, () => "");
    }
    throw new Error(`Native startup failed: ${error.message}; coreHTTPReady=${coreReady}; fixture=${fixture}; output=${startupDiagnostics}`, { cause: error });
  });
  // Playwright's default focus emulation overrides the real WebView visibility.
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 15000, noDefaults: true });
  const context = browser.contexts()[0];
  main = await waitUntil(() => context.pages()[0]);
  await waitForNativeCondition(main, () => Boolean(window.TrueDownI18n));
  // A tray-only launch must idle its document. Explicit Open reuses that
  // document before exposing the native surface (suppressed in this fixture).
  const originalDocument = await main.evaluate(() => performance.timeOrigin);
  await waitUntil(() => main.evaluate(() => document.hidden), 30000);
  assert.equal((await api(main, "GET", "/system/info")).product, "TrueDown");
  const foregroundOpen = launchDesktop(false);
  await waitUntil(() => foregroundOpen.exitCode === 0, 15000);
  await waitForNativeCondition(main, () => !document.hidden);
  assert.equal(await main.evaluate(() => performance.timeOrigin), originalDocument);
  await main.evaluate(() => TrueDownI18n.setLanguage("zh-CN"));
  const observe = page => {
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.message));
  };
  context.pages().forEach(observe); context.on("page", observe);
  try {
    await waitForNativeCondition(main, () => Boolean(window.__TAURI__ && document.querySelector("#task-count")));
  } catch (error) {
    let timer;
    try {
      const diagnostic = error.evaluationPending ? { unavailable: "evaluation-pending" } : await Promise.race([
        main.evaluate(() => ({
          documentState: document.readyState,
          tauriAvailable: Boolean(window.__TAURI__),
          taskCountPresent: Boolean(document.querySelector("#task-count")),
        })).catch(() => ({ unavailable: main.isClosed() ? "page-closed" : "evaluation-failed" })),
        new Promise(resolve => { timer = setTimeout(() => resolve({ unavailable: "diagnostic-timeout" }), 2000); }),
      ]);
      const current = new URL(main.url() || "about:blank");
      const conditionFailure = error.conditionFailure === "deadline" ? "deadline"
        : main.isClosed() ? "page-closed"
          : isNavigationContextError(error) ? "context-destroyed" : "evaluation-failed";
      const errorName = ["Error", "TimeoutError", "TargetClosedError", "ProtocolError", "TypeError", "ReferenceError", "SyntaxError"].includes(error.name)
        ? error.name : "OtherError";
      // Only fixed categories leave the driver; errors may contain task data.
      const pageErrorCategories = [...new Set(errors.map(message =>
        /not allowed by ACL|Permissions associated with this command/.test(message) ? "acl-denied"
          : /content security policy/i.test(message) ? "content-security-policy"
          : /ReferenceError|is not defined/.test(message) ? "reference-error"
          : /SyntaxError|Unexpected token|Invalid or unexpected token/.test(message) ? "syntax-error"
          : /TypeError|is not a function/.test(message) ? "type-error" : "other"))];
      throw new Error(`Native main window readiness failed: ${JSON.stringify({
        ...diagnostic, conditionFailure, errorName, origin: current.origin, path: current.pathname,
        pageCount: context.pages().length, pageErrorCount: errors.length, pageErrorCategories,
      })}`);
    } finally {
      clearTimeout(timer);
    }
  }
  // Require the native ACL rejection; reaching a missing-file error is a failure.
  await assert.rejects(invoke(main, "plugin:image|from_path", { path: path.join(profile, "__acl_image_must_not_exist__.png") }),
    /image\.from_path not allowed\. Permissions associated with this command: [^\r\n]*core:image:allow-from-path|Command plugin:image\|from_path not allowed by ACL/);
  await api(main, "GET", "/system/info");
  for (const request of [
    { method: "GET", path: "/tasks?search=\u0000" },
    { method: "POST", path: "/settings/startup", body: '{"enabled":true}' },
    { method: "POST", path: "/auth/settings", body: '{"enabled":true}' },
    { method: "GET", path: "/tasks", headers: { "Content-Type": "application/json", "content-type": "text/plain" } },
  ]) await assert.rejects(invoke(main, "core_request", { request }));
  assert.equal((await api(main, "GET", "/system/info")).product, "TrueDown", "Rejected requests must not disconnect the private pipe");
  assert.equal(await main.evaluate(() => window.__TRUEDOWN_PLATFORM__), "windows");
  await assert.rejects(invoke(main, "edit_action", { action: "paste" }), /suppressed during hidden acceptance/);
  await assert.rejects(invoke(main, "edit_action", { action: "read-clipboard" }), /unknown variant/);
  const originalGroups = await api(main, "GET", "/settings/file-groups");
  const reversedIDs = originalGroups.groups.map(group => group.id).reverse();
  const reorderedGroups = await api(main, "POST", "/settings/file-groups/order", { revision: originalGroups.revision, ids: reversedIDs });
  assert.deepEqual(reorderedGroups.groups, [...originalGroups.groups].reverse());
  await api(main, "POST", "/settings/file-groups/order", { revision: reorderedGroups.revision, ids: originalGroups.groups.map(group => group.id) });
  await assert.rejects(invoke(main, "core_request", { request: { method: "POST", path: "/settings/file-groups", body: JSON.stringify(originalGroups) } }));
  await invoke(main, "open_group_settings", { groupId: "project", add: false });
  const settings = await waitUntil(() => context.pages().find(page => page.url().includes("window=settings")));
  await waitForNativeCondition(settings, () => typeof currentSettingsPage !== "undefined" && currentSettingsPage === "files" && document.activeElement?.closest("[data-group-id]")?.dataset.groupId === "project");
  // Exercise the real WebView -> window permission -> bridge -> core chain.
  await assert.rejects(api(main, "POST", "/system/logs", { enabled: true }), /unavailable in this window/);
  assert.equal((await api(settings, "POST", "/system/logs", { enabled: true })).enabled, true);
  assert.equal((await api(settings, "GET", "/system/logs")).enabled, true);
  assert.equal((await api(settings, "POST", "/system/logs", { clear: true })).enabled, true);
  assert.equal((await api(settings, "POST", "/system/logs", { enabled: false })).enabled, false);
  assert.equal((await api(settings, "GET", "/system/logs")).enabled, false);
  await assert.rejects(invoke(settings, "open_group_settings", { groupId: "image", add: false }), /main window/);
  await assert.rejects(invoke(main, "open_group_settings", { groupId: "../image", add: false }), /Invalid file group ID/);
  await invoke(main, "open_group_settings", { groupId: null, add: true });
  await waitForNativeCondition(settings, () => document.activeElement?.closest('[data-group-id^="group-"]'));
  assert.equal(await settings.locator('[data-group-id^="group-"]').count(), 1);
  await invoke(main, "open_group_settings", { groupId: "image", add: false });
  await waitForNativeCondition(settings, () => document.activeElement?.closest("[data-group-id]")?.dataset.groupId === "image");
  assert.equal(await settings.locator('[data-group-id^="group-"]').count(), 1, "group navigation preserves unsaved drafts");
  await settings.locator('[data-group-id^="group-"] [data-remove-group]').click();
  await waitForNativeCondition(settings, () => fileGroupsDraft.length === 8 && !fileGroupsSaving && !fileGroupsSaveQueued);
  await main.locator('[data-route="settings"]').click();
  await assert.rejects(invoke(main, "tray_settings", { preferences: null }), /only in settings/);
  assert.deepEqual(await invoke(settings, "tray_settings", { preferences: null }), { singleSupported: true, doubleSupported: true, singleClick: "main", doubleClick: "newTask" });
  await invoke(settings, "tray_settings", { preferences: { singleClick: "settings", doubleClick: "none" } });
  await assert.rejects(invoke(settings, "tray_settings", { preferences: { singleClick: "menu", doubleClick: "none" } }), /Unsupported tray action/);
  assert.equal((await invoke(settings, "tray_settings", { preferences: null })).singleClick, "settings");
  const trayFile = path.join(profile, "config", "truedown.tray.json");
  assert.equal(JSON.parse(await fs.readFile(trayFile, "utf8")).windows.singleClick, "settings");
  await fs.rename(trayFile, `${trayFile}.fixture-backup`);
  await fs.mkdir(trayFile);
  try {
    await assert.rejects(invoke(settings, "tray_settings", { preferences: { singleClick: "none", doubleClick: "main" } }));
    assert.equal((await invoke(settings, "tray_settings", { preferences: null })).singleClick, "settings", "failed atomic persistence must retain the active action");
  } finally {
    await fs.rmdir(trayFile);
    await fs.rename(`${trayFile}.fixture-backup`, trayFile);
  }
  await assert.rejects(invoke(settings, "edit_action", { action: "paste" }), /suppressed during hidden acceptance/);
  await waitUntil(() => context.pages().length === 2);
  const storage = await api(main, "GET", "/system/storage");
  assert.equal(storage.layoutVersion, 1);
  await fs.appendFile(path.join(storage.paths.logs, "truedown.log"), "native acceptance log fixture\n");
  assert.equal(storage.paths.cache.toLowerCase(), path.join(profile, "cache").toLowerCase());
  await fs.access(path.join(storage.paths.cache, "webview", "EBWebView"));
  assert.equal((await fs.readdir(installation)).some(name => name.includes("WebView")), false);
  await waitForNativeCondition(settings, () => currentSettingsPage === "general");
  await fs.appendFile(path.join(storage.paths.logs, "truedown.log"), "native acceptance log fixture\n");
  for (const kind of ["logs", "about"]) {
    await invoke(main, "open_auxiliary", { kind });
    await waitForNativeCondition(settings, kind => currentSettingsPage === kind, kind);
    if (kind === "logs") {
      await settings.evaluate(() => loadApplicationLog());
      await waitForNativeCondition(settings, () => document.querySelector("#application-log-output"));
    } else await waitForNativeCondition(settings, () => document.querySelector("#about-version").textContent !== "正在读取…");
    assert.equal(context.pages().length, 2);
  }
  await invoke(main, "open_auxiliary", { kind: "settings" });
  await waitForNativeCondition(settings, () => currentSettingsPage === "general");
  assert.equal(new URL(main.url()).hash, "");
  await settings.locator('[data-settings-link="general"]').click();
  await waitForNativeCondition(settings, () => !document.querySelector('[data-settings-page="general"]').inert);
  const lan = await api(settings, "GET", "/settings/lan-transfer");
  assert.equal(lan.mode, "local");
  assert.match(lan.deviceId, /^[a-f0-9]{64}$/);
  assert.equal((await api(settings, "POST", "/settings/lan-transfer", { mode: "local" })).deviceId, lan.deviceId);
  await assert.rejects(api(main, "GET", "/settings/lan-transfer"), /unavailable in this window/);
  await settings.locator("#cfg-conns").fill("8");
  // Hidden WebView2 does not always commit a text edit on blur.
  await settings.locator("#cfg-conns").dispatchEvent("change");
  await waitForNativeCondition(settings, () => !document.querySelector("#settings-form").inert && downloadSettings.connections === 8);
  assert.equal((await api(main, "GET", "/settings/task-defaults")).values.connections, 8);
  // Create an input-only draft. Moving native focus may commit a real focused edit on blur.
  await settings.locator("#cfg-conns").evaluate(input => {
    input.blur();
    input.value = "7";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await invoke(settings, "close_auxiliary");
  await invoke(main, "open_auxiliary", { kind: "settings" });
  assert.equal(await settings.locator("#cfg-conns").inputValue(), "7");
  assert.equal(context.pages().length, 2);
  const previousCore = childrenOf(child.pid).find(process => process.Name === "truedown-core.exe");
  assert.ok(previousCore, "Native package must own one core");
  const previousEngine = childrenOf(previousCore.ProcessId).find(process => process.Name === "aria2c.exe");
  assert.ok(previousEngine, "Core must own its engine");
  process.kill(previousCore.ProcessId);
  await waitUntil(() => !alive(previousEngine.ProcessId), 5000);
  await waitUntil(async () => {
    try { return (await api(main, "GET", "/settings/task-defaults")).values.connections === 8; }
    catch { return false; }
  });
  const recoveredCores = childrenOf(child.pid).filter(process => process.Name === "truedown-core.exe");
  assert.equal(recoveredCores.length, 1);
  assert.notEqual(recoveredCores[0].ProcessId, previousCore.ProcessId);
  assert.equal(await settings.locator("#cfg-conns").inputValue(), "7");
  // Long forms are singleton windows with independent drafts and read-only
  // preference access. Their shared app script must never poll task pages.
  const taskForms = {};
  for (const [kind, button] of [["new-task", "#new-task-btn"]]) {
    await main.locator(button).click();
    const form = await waitUntil(() => context.pages().find(page => page.url().includes(`window=${kind}`)));
    taskForms[kind] = form;
    await waitForNativeTaskForm(form, kind);
    assert.equal(await form.locator('#overlay [role="dialog"]').count(), 0);
    assert.equal(await form.locator('#overlay [role="main"]').isVisible(), true);
    await form.locator("#m-link").fill(`http://127.0.0.1/draft-${kind}`);
    await form.locator("#overlay .advanced-options summary").click();
    await form.locator("#m-headers").fill('{"X-Draft":"retained"}');
    await form.keyboard.press("Escape");
    await invoke(main, "open_auxiliary", { kind });
    assert.equal(await form.locator("#m-link").inputValue(), `http://127.0.0.1/draft-${kind}`);
    assert.equal(await form.locator("#m-headers").inputValue(), '{"X-Draft":"retained"}');
    assert.equal(context.pages().filter(page => page.url().includes(`window=${kind}`)).length, 1);
    const state = await form.evaluate(async () => {
      let reads = 0;
      const original = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (...args) => { if (args[0] === "core_request") reads++; return original(...args); };
      try { await refreshAndSchedule(true); return { reads, timer: pollTimer, page: currentPage }; }
      finally { window.__TAURI__.core.invoke = original; }
    });
    assert.deepEqual(state, { reads: 0, timer: 0, page: kind });
    await assert.rejects(invoke(form, "core_request", { request: { method: "GET", path: "/tasks?limit=1" } }));
    await assert.rejects(invoke(form, "core_request", { request: { method: "POST", path: "/settings/task-defaults", body: "{}" } }));
  }
  assert.equal(context.pages().length, 3);
  for (const page of [main, settings, ...Object.values(taskForms)]) {
    assert.equal(await page.evaluate(() =>
      confirmAction({ title: "Confirm", message: "Remove this fixture?", danger: true })
    ), false);
    assert.match(await page.locator("#toast").textContent(), /suppressed during hidden acceptance/);
    assert.equal(await page.locator("#dialog-overlay").getAttribute("aria-hidden"), "true");
    await assert.rejects(invoke(page, "plugin:dialog|message", { message: "Bypass" }), /not allowed|denied|forbidden/i);
  }
  for (const page of [main, settings]) {
    await assert.rejects(invoke(page, "take_dropped_torrent"), /only in the new download form/);
  }
  assert.equal(await invoke(taskForms["new-task"], "take_dropped_torrent"), null);
  await assert.rejects(invoke(main, "finish_task_window"));
  for (const page of [main]) {
    await assert.rejects(invoke(page, "choose_download_directory"), /only from settings or a task form/);
  }
  for (const page of [settings, ...Object.values(taskForms)]) {
    // Exercise the actual role boundary without showing an OS dialog during
    // hidden acceptance. Cancellation and path bounds have native unit tests.
    await assert.rejects(invoke(page, "choose_download_directory"), /suppressed during hidden acceptance/);
    await assert.rejects(invoke(page, "plugin:dialog|open", { options: { directory: true } }), /not allowed|denied|forbidden/i);
  }
  downloadFixture = http.createServer((_request, response) => response.end("TrueDown native task-form acceptance\n"));
  await new Promise(resolve => downloadFixture.listen(0, "127.0.0.1", resolve));
  const downloadOrigin = `http://127.0.0.1:${downloadFixture.address().port}`;
  const downloadDirectory = path.join(fixture, "download payloads");
  await fs.mkdir(downloadDirectory);
  const savedDefaults = await api(settings, "GET", "/settings/task-defaults");
  await api(settings, "POST", "/settings/task-defaults", { revision: savedDefaults.revision, values: { ...savedDefaults.values, connections: 9, folder: downloadDirectory } });
  for (const [kind, links, total] of [["new-task", ["single.txt"], 1], ["new-task", ["batch-a.txt", "batch-b.txt"], 3]]) {
    const form = taskForms[kind];
    await form.locator("#m-folder").fill(downloadDirectory);
    await form.locator("#m-link").fill(links.map(name => `${downloadOrigin}/${name}`).join("\n"));
    await form.locator("#submit-task-btn").click();
    await waitForNativeCondition(form, () => !document.querySelector("#download-form").inert && document.querySelector("#m-link").value === "");
    await waitForNativeCondition(main, total => Number(document.querySelector("#task-count").textContent) === total, total);
    assert.equal(await form.evaluate(() => downloadSettings.connections), 9);
    assert.equal(await main.locator("#toast").textContent(), "下载任务已添加");
    // Hidden WebView2 can suspend the animation clock. Settle existing
    // transitions before checking the toast's final geometry.
    await main.locator("#toast").evaluate(toast => {
      toast.getBoundingClientRect();
      for (const transition of toast.getAnimations()) transition.finish();
    });
    assertToastBounds(await waitForNativeCondition(main, readToastPlacement));
    assert.equal((await api(main, "GET", "/tasks?limit=100")).total, total);
  }
  await settings.locator('[data-settings-link="files"]').click();
  await waitForNativeCondition(settings, () => document.querySelectorAll("[data-group-id]").length === 8 && !document.querySelector('[data-settings-page="files"]').inert);
  // CDP fill can acknowledge without inserting text into an inactive WebView2.
  // This hidden fixture checks persistence; windows-editing covers OS editing.
  await settings.evaluate(() => {
    const input = document.querySelector('[data-group-id="document"] .group-name-field input');
    input.value = "Documents review";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const readGroupRenameState = () => ({
    value: document.querySelector('[data-group-id="document"] .group-name-field input').value,
    draft: fileGroupsDraft.find(group => group.id === "document")?.name,
    saved: fileGroupsState.groups.find(group => group.id === "document")?.name,
    status: document.querySelector("#file-groups-status").textContent,
    revision: fileGroupsEditorRevision, savedRevision: fileGroupsState.revision,
    saving: fileGroupsSaving, queued: fileGroupsSaveQueued,
    invalid: [...document.querySelector("#file-groups-editor").querySelectorAll("input")].filter(input => !input.validity.valid).map(input => input.id),
  });
  const renameInput = await settings.evaluate(readGroupRenameState);
  console.log("group_rename_input=" + JSON.stringify(renameInput));
  assert.equal(renameInput.value, "Documents review", "hidden WebView must receive the complete edit");
  assert.equal(renameInput.draft, "Documents review", "input event must update the group draft");
  try {
    await waitForNativeCondition(settings, () => !fileGroupsSaving && !fileGroupsSaveQueued
      && fileGroupsState.groups.find(group => group.id === "document")?.name === "Documents review"
      && fileGroupsDraft.find(group => group.id === "document")?.name === "Documents review");
  } catch (error) {
    console.error("group_rename_failure=" + JSON.stringify(await settings.evaluate(readGroupRenameState)));
    throw error;
  }
  assert.equal((await api(settings, "GET", "/settings/file-groups")).groups.find(group => group.id === "document").name, "Documents review");
  await main.evaluate(() => refreshAndSchedule(true));
  await waitForNativeCondition(main, () => document.querySelector('[data-task-category="document"]')?.textContent.includes("Documents review"));
  const completed = await waitUntil(async () => {
    const page = await api(main, "GET", "/tasks?limit=100");
    return page.tasks.find(task => task.status === "done");
  });
  const detailAction = main.locator(`[data-action="details"][data-id="${completed.id}"]`);
  // The small-work-area fixture can initially put Details in the native overflow menu.
  const mainMetrics = await context.newCDPSession(main);
  try {
    await mainMetrics.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
    await detailAction.click();
  } finally {
    await mainMetrics.send("Emulation.clearDeviceMetricsOverride");
    await mainMetrics.detach();
  }
  const details = await waitUntil(() => context.pages().find(page => page.url().includes("window=task-details")));
  await waitForNativeCondition(details, () => document.querySelector("#task-location-grid")?.textContent.includes("Documents review"));
  assert.equal(await main.evaluate(() => currentPage), "tasks");
  assert.equal(await main.locator("#batch-task-btn").count(), 0);
  await details.locator("#task-settings-tab").click();
  await waitForNativeCondition(details, () => document.querySelector("#task-setting-connections").value === "9");
  assert.equal(await details.locator("#task-settings-save").isDisabled(), true);
  await assert.rejects(api(details, "GET", "/tasks?limit=1"));
  await assert.rejects(api(details, "POST", "/settings/task-defaults", {}));
  await invoke(details, "close_auxiliary");
  await waitForNativeCondition(details, () => !nativeDetailOpen);
  await invoke(main, "open_task_details", { id: completed.id });
  await waitForNativeCondition(details, () => nativeDetailOpen && taskDetailTab === "settings");
  assert.equal(context.pages().filter(page => page.url().includes("window=task-details")).length, 1);
  await settings.locator('[data-settings-link="general"]').click();
  const auth = await api(settings, "POST", "/auth/settings", { enabled: true });
  assert.equal(auth.enabled, true);
  assert.equal(Object.hasOwn(auth, "token"), false);
  assert.equal((await fetch(`http://127.0.0.1:${port}/tasks?limit=1`)).status, 401);
  assert.equal((await api(main, "GET", "/system/info")).product, "TrueDown");
  const session = await context.newCDPSession(settings);
  for (const [width, height, deviceScaleFactor] of [[640, 480, 1.25], [1020, 760, 2], [1280, 900, 3]]) {
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
    // WebView2 can acknowledge the override before it updates the layout viewport.
    let layout;
    await waitUntil(async () => {
      layout = await settings.evaluate(() => ({
        width: innerWidth, height: innerHeight, scale: devicePixelRatio,
        overflow: document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight,
        footer: document.querySelector(".settings-content").getBoundingClientRect().bottom,
      }));
      return layout.width === width && layout.height === height && layout.scale === deviceScaleFactor
        // The DOM rect is fractional, while innerHeight is rounded to CSS pixels.
        && !layout.overflow && (layout.footer - layout.height) * layout.scale < 1;
    }, 10000).catch(error => {
      throw new Error(`Settings layout at ${width}x${height} @${deviceScaleFactor}: ${JSON.stringify(layout)}`, { cause: error });
    });
  }
  await session.send("Emulation.clearDeviceMetricsOverride");
  // Submitting the task hid its controller. Reopen it for the rendering checks.
  await invoke(main, "open_auxiliary", { kind: "new-task" });
  const pages = { main, settings, ...taskForms, "task-details": details };
  for (const page of Object.values(pages)) {
    for (const action of ["copy", "paste", "cut", "undo", "redo", "select-all"]) {
      await assert.rejects(invoke(page, "edit_action", { action }), /suppressed during hidden acceptance/);
    }
    await assert.rejects(invoke(page, "plugin:clipboard-manager|read_text"), /not allowed|not permitted/i);
  }
  for (const scheme of ["light", "dark"]) await verifyAppearance(pages, scheme);
  await verifyAppearance(pages, "light", "active");
  for (const scheme of ["light", "dark"]) await verifyAppearance(pages, scheme, "none", true);
  const windows = await main.evaluate(async () => Promise.all((await window.__TAURI__.window.getAllWindows()).map(async window => ({ label: window.label, visible: await window.isVisible() }))));
  assert.equal(windows.length, 4);
  assert.ok(windows.every(window => !window.visible), "Acceptance tests must never show native windows");
  const geometry = await main.evaluate(async () => {
    const monitors = await window.__TAURI__.window.availableMonitors();
    const windows = await Promise.all((await window.__TAURI__.window.getAllWindows()).map(async entry => ({ label: entry.label, position: await entry.outerPosition(), size: await entry.outerSize() })));
    return { monitors, windows };
  });
  for (const entry of geometry.windows) {
    const viewport = await pages[entry.label].evaluate(() => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio }));
    assert.ok(geometry.monitors.some(({ workArea: area }) => entry.position.x >= area.position.x - 1 && entry.position.y >= area.position.y - 1 && entry.position.x + entry.size.width <= area.position.x + Math.min(area.size.width, 1024) + 1 && entry.position.y + entry.size.height <= area.position.y + Math.min(area.size.height, 720) + 1), `Window escaped its 1024x720 acceptance work area: ${JSON.stringify({ window: entry, viewport, monitors: geometry.monitors })}`);
  }
  assert.deepEqual(errors, []);
  await assert.rejects(invoke(main, "take_task_clipboard"), /new download form/);
  assert.equal(await invoke(main, "task_clipboard_hint"), null, "hidden windows cannot inspect clipboard contents");
  await assert.rejects(invoke(taskForms["new-task"], "task_clipboard_hint"), /main window/);
  assert.deepEqual(await invoke(taskForms["new-task"], "take_task_clipboard"), [], "hidden tests never read the real clipboard");
  await invoke(main, "open_task_preview", { id: completed.id });
  const preview = await waitUntil(() => context.pages().find(page => page.url().includes("window=task-preview")));
  await waitForNativeCondition(preview, () => document.querySelector("#preview-stage pre")?.textContent.includes("TrueDown native task-form acceptance"));
  await assert.rejects(api(preview, "GET", "/tasks?limit=1"));
  await assert.rejects(api(preview, "GET", `/tasks/preview?id=${completed.id + 1000}`));
  await assert.rejects(invoke(settings, "open_task_preview", { id: completed.id }));
  await assert.rejects(invoke(preview, "open_auxiliary", { kind: "settings" }), /Unavailable in preview windows/);
  await assert.rejects(invoke(preview, "take_task_clipboard"), /Unavailable in preview windows/);
  await assert.rejects(invoke(preview, "plugin:clipboard-manager|read_text"), /not allowed|not permitted/i);
  await assert.rejects(preview.evaluate(() => window.__TAURI__.window.getAllWindows()), /not allowed|not permitted/i);
  const previewPages = context.pages().length;
  await preview.evaluate(() => { window.open("https://example.invalid/blocked-preview-window"); location.href = "data:text/html,blocked"; });
  await waitForNativeCondition(preview, () => location.pathname === "/task-preview.html");
  assert.equal(context.pages().length, previewPages, "preview cannot create a new WebView");
  assert.equal(await preview.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await invoke(preview, "close_auxiliary");
  await waitForNativeCondition(preview, () => document.querySelector("#preview-stage").children.length === 0);
  await assert.rejects(api(preview, "GET", `/tasks/preview?id=${completed.id}`));
  await invoke(details, "open_task_preview", { id: completed.id });
  await waitForNativeCondition(preview, () => document.querySelector("#preview-stage pre")?.textContent.includes("TrueDown native task-form acceptance"));
  assert.equal(context.pages().filter(page => page.url().includes("window=task-preview")).length, 1);
  assert.equal(await main.evaluate(async () => (await window.__TAURI__.window.getAllWindows()).find(entry => entry.label === "task-preview").isVisible()), false);
  console.log("native_preview=ok preview_permissions=ok preview_reopen=ok clipboard_scope=ok");
  // An authenticated external client exit must stop the desktop, not trigger
  // crash recovery. Read this isolated fixture's key only in the test driver.
  const token = (await fs.readFile(path.join(storage.paths.config, "truedown.token"), "utf8")).trim();
  const exitStarted = performance.now();
  assert.equal((await fetch(`http://127.0.0.1:${port}/system/exit`, { method: "POST", headers: { "X-Api-Key": token } })).status, 202);
  await waitUntil(() => child.exitCode !== null, 20000);
  console.log(`native_external_exit_ms=${Math.round(performance.now() - exitStarted)}`);
  console.log("native_windows=ok native_task_forms=ok task_form_drafts=ok task_form_permissions=ok task_creation_refresh=ok shared_cache=ok shared_settings=ok retained_drafts=ok private_auth=ok scale_layout=ok native_theme=ok material_surfaces=ok forced_colors=ok reduced_transparency=ok core_recovery=ok orphan_cleanup=ok external_exit=ok all_windows_hidden=ok");
} finally {
  if (main && child.exitCode === null) await invoke(main, "core_request", { request: { method: "POST", path: "/system/exit" } }).catch(() => {});
  await waitUntil(() => child.exitCode !== null || child.signalCode !== null, 20000).catch(() => child.kill());
  await browser?.close().catch(() => {});
  if (downloadFixture) await new Promise(resolve => downloadFixture.close(resolve));
  console.log(`fixture=${fixture}`);
}
assert.equal(child.exitCode, 0);

const shellCrash = launchDesktop();
shellCrash.stdout.resume(); shellCrash.stderr.resume();
let crashCore, crashEngine;
try {
  crashCore = await waitUntil(() => childrenOf(shellCrash.pid).find(process => process.Name === "truedown-core.exe"));
  crashEngine = await waitUntil(() => childrenOf(crashCore.ProcessId).find(process => process.Name === "aria2c.exe"));
  shellCrash.kill();
  await waitUntil(() => !alive(crashCore.ProcessId) && !alive(crashEngine.ProcessId), 20000);
  console.log("shell_crash_cleanup=ok");
} finally {
  if (shellCrash.exitCode === null && shellCrash.signalCode === null) shellCrash.kill();
  if (crashCore && alive(crashCore.ProcessId)) process.kill(crashCore.ProcessId);
}
