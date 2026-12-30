import assert from "node:assert/strict";
import http from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { readUIFixtureAsset } from "./ui-fixture-assets.mjs";

const assets = new URL("../../web/", import.meta.url);
const screenshots = process.argv[2] || await fs.mkdtemp(path.join(os.tmpdir(), "truedown-notice-"));
await fs.mkdir(screenshots, { recursive: true });
const idle = { trueDown: { supported: true, autoUpdate: true, restartNeedsConfirmation: false }, engine: {} };
let state = idle, fail = false, reads = 0, restarts = 0;
let limit = 0, runtimeFail = false;
let moduleState = { running: false, version: "0.2.0" };
let nextResult = null;
const transferActions = [];
const retries = { truedown: 0, "next-engine": 0, mediafire: 0, mega: 0, dropbox: 0, "google-drive": 0 };
let summary = {};
const server = http.createServer(async (request, response) => {
  const name = new URL(request.url, "http://localhost").pathname;
  if (["/system/update/check", "/system/engine/next", "/modules/update"].includes(name) && request.method === "POST") {
    const moduleUpdate = name === "/modules/update";
    let kind = name === "/system/engine/next" ? "next-engine" : "truedown";
    if (moduleUpdate) {
      let body = "";
      for await (const chunk of request) body += chunk;
      kind = JSON.parse(body).id;
      assert.ok(["mega", "dropbox", "google-drive", "mediafire"].includes(kind));
      moduleState = { id: kind, running: true, phase: "installing", version: "" };
    } else {
      state = kind === "next-engine" && nextResult ? nextResult : { ...idle, busy: kind };
    }
    retries[kind]++;
    await new Promise(resolve => setTimeout(resolve, 250));
    response.writeHead(202).end(JSON.stringify(moduleUpdate ? moduleState : state)); return;
  }
  if (name === "/modules/update") { response.end(JSON.stringify(moduleState)); return; }
  if (name === "/system/update") {
    reads++;
    if (fail) { response.writeHead(503).end("offline"); return; }
    response.end(JSON.stringify(state)); return;
  }
  if (name === "/system/update/restart") { restarts++; response.end("{}"); return; }
  if (name === "/tasks/batch") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const action = JSON.parse(body);
    transferActions.push(action);
    const transfer = state.busy ? state.download : moduleState.download;
    transfer.status = action.action === "pause" ? "paused" : "downloading";
    response.end(JSON.stringify({ succeeded: action.ids })); return;
  }
  if (name === "/tasks") { response.end(JSON.stringify({ tasks: [], total: 0, summary })); return; }
  if (name === "/queue/resume") { response.end('{"succeeded":[1,2,3,4]}'); return; }
  if (name === "/settings/runtime") {
    if (runtimeFail) { response.writeHead(503).end("offline"); return; }
    response.end(JSON.stringify({ globalDownloadLimitBps: limit, concurrentDownloads: 3 })); return;
  }
  if (name.startsWith("/settings/")) { response.end("{}"); return; }
  const file = name.slice(1) || "index.html";
  if (!/^[a-z0-9-]+\.(html|js|css|svg|png)$/.test(file)) { response.writeHead(404).end(); return; }
  try {
    response.setHeader("Content-Type", { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml", png: "image/png" }[file.split(".").at(-1)]);
    response.end(await readUIFixtureAsset(file, assets));
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
try {
  for (const colorScheme of ["light", "dark"]) {
    state = idle;
    summary = { done: 8, total: 8 };
    const context = await browser.newContext({ viewport: { width: 1080, height: 760 }, colorScheme, reducedMotion: "reduce" });
    await context.addInitScript(() => {
      window.__TRUEDOWN_PLATFORM__ = "windows";
      window.calls = [];
      window.confirmUpdate = false;
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        calls.push({ command, args });
        if (command === "frame_state") return { maximized: false };
        if (command === "confirm_action") return confirmUpdate;
        if (command === "task_clipboard_hint") return window.clipboardHint || null;
        if (command !== "core_request") return false;
        const response = await fetch(args.request.path, { method: args.request.method, body: args.request.body || undefined });
        return { status: response.status, owned: true, body: await response.text(), headers: {} };
      } } };
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    await page.waitForFunction(() => systemUpdateState !== null && currentSummary.done === 8);
    assert.equal(await page.locator("#workspace-notice").isVisible(), false);
    assert.equal(await page.locator("#workspace-traffic").isVisible(), false);
    const item = key => page.locator(`[data-suggestion="${key}"]`);
    const shown = () => page.locator("[data-suggestion]:visible").evaluateAll(nodes => nodes.map(node => node.dataset.suggestion));
    assert.deepEqual(await shown(), [], "old completed tasks are not a new event");
    assert.equal(await page.locator("#workspace-speed").textContent(), "0 B/s");
    assert.equal(await page.locator("#exit-truedown-btn").count(), 0);
    await page.locator(".empty-illustration").waitFor();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      const sidebar = document.getElementById("workspace-sidebar");
      window.emptyResizeChecks = 0;
      sidebar.getAnimations = function (...args) {
        emptyResizeChecks++;
        return Element.prototype.getAnimations.apply(this, args);
      };
    });
    for (const width of [1000, 940, 1080]) {
      await page.setViewportSize({ width, height: 760 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    assert.equal(await page.evaluate(() => {
      delete document.getElementById("workspace-sidebar").getAnimations;
      return emptyResizeChecks;
    }), 0, "an empty viewport skips the table animation check on resize");
    summary = { downloading: 2, downloadSpeed: 1048576, error: 0 };
    limit = 2 * 1048576;
    await page.evaluate(() => { refreshAndSchedule(true); scheduleSystemUpdateRefresh(true); });
    await page.waitForFunction(() => !document.getElementById("workspace-limit-action").hidden);
    assert.equal(await page.locator("#workspace-speed").textContent(), "1.0 MiB/s");
    assert.equal(await page.locator("#workspace-chart").isVisible(), true);
    assert.equal(await page.locator("#workspace-chart .speed-threshold").getAttribute("d"), "M6 7.00H294");
    assert.match(await page.locator("#workspace-chart .speed-tip").getAttribute("d"), /294,38.00/);
    const trafficAction = page.locator("#workspace-traffic-action");
    assert.deepEqual(await shown(), ["traffic"]);
    const tooltip = "下载速度 1.0 MiB/s · 2 个任务正在下载 · 0 个任务出错 · 查看全部任务";
    assert.equal(await trafficAction.getAttribute("data-tooltip"), tooltip);
    assert.equal(await trafficAction.getAttribute("aria-label"), tooltip);
    await page.evaluate(() => TrueDownI18n.setLanguage("en"));
    const englishTooltip = "Download speed 1.0 MiB/s · 2 downloading · 0 errors · View all tasks";
    assert.equal(await trafficAction.getAttribute("data-tooltip"), englishTooltip);
    assert.equal(await trafficAction.getAttribute("aria-label"), englishTooltip);
    assert.equal(await item("traffic").locator(".suggestion-dismiss").getAttribute("aria-label"), "Dismiss for now");
    const writes = await page.evaluate(() => {
      const observer = new MutationObserver(() => {});
      for (const id of ["workspace-suggestions", "workspace-notice-announcement"]) {
        observer.observe(document.getElementById(id), { subtree: true, attributes: true, childList: true, characterData: true });
      }
      for (let index = 0; index < 25; index++) renderWorkspaceNotice();
      const count = observer.takeRecords().length;
      observer.disconnect();
      return count;
    });
    assert.equal(writes, 0, "unchanged polls must preserve the localized status surface");
    assert.equal(await page.evaluate(() => {
      const live = document.getElementById("workspace-notice-announcement");
      const observer = new MutationObserver(() => {});
      observer.observe(live, { subtree: true, childList: true, characterData: true });
      const previous = currentSummary;
      currentSummary = { ...previous, downloadSpeed: previous.downloadSpeed * 2 };
      renderWorkspaceNotice();
      currentSummary = previous;
      renderWorkspaceNotice();
      const count = observer.takeRecords().length;
      observer.disconnect();
      return count;
    }), 0, "speed changes do not announce the same phase again in English");
    assert.equal(await page.locator("#workspace-speed").textContent(), "1.0 MiB/s");
    await page.evaluate(() => TrueDownI18n.setLanguage("zh-CN"));
    assert.equal(await page.locator("#workspace-limit-label").textContent(), "全局限速 2.0 MiB/s");
    assert.equal(await page.locator("#workspace-traffic").isVisible(), true, "limit supplements live speed");
    assert.ok(await trafficAction.evaluate(button => {
      const content = button.querySelector("#workspace-traffic").getBoundingClientRect();
      const action = button.getBoundingClientRect();
      return content.top >= action.top + 6 && content.bottom <= action.bottom - 6;
    }), "the live chart and speed stay inside the clickable area");
    await page.locator("#workspace-limit-action").focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === "open_auxiliary").at(-1).args.kind), "settings");
    await page.evaluate(() => {
      const start = performance.now() - 90000;
      workspaceChart.clear();
      try {
        for (let second = 0; second <= 90; second++) {
          Object.defineProperty(performance, "now", { configurable: true, value: () => start + 1000 * second });
          const rate = second === 90 ? 1 : .85 + .3 * Math.sin(second / 3) + .1 * Math.cos(second * 1.6);
          workspaceChart.sample("queue", rate * 1048576, 2 * 1048576);
        }
      } finally { delete performance.now; }
    });
    assert.equal((await page.locator("#workspace-chart .speed-line").getAttribute("d")).split(" L").length, 61);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-limit.png`) });
    summary = { ...summary, queued: 12, paused: 3, error: 1, total: 18 };
    await page.evaluate(() => refreshAndSchedule(true));
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    const copy = async revision => {
      await page.evaluate(revision => {
        window.clipboardHint = { revision, count: 2 };
        window.dispatchEvent(new Event("focus"));
      }, revision);
      await item("clipboard").waitFor({ state: "visible", timeout: 4000 });
    };
    await copy(1);
    assert.deepEqual(await shown(), ["clipboard", "failed"]);
    await page.evaluate(() => TrueDownI18n.setLanguage("en"));
    assert.equal(await item("clipboard").locator(".sidebar-action").getAttribute("aria-label"), "Add copied links · 2 links detected");
    assert.equal(await item("failed").locator(".sidebar-action").getAttribute("aria-label"), "Review failures · 1 task failed");
    assert.match(await trafficAction.getAttribute("aria-label"), /1 error · View all tasks/);
    await page.evaluate(() => TrueDownI18n.setLanguage("zh-CN"));
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-suggestions.png`) });
    state = { ...idle, busy: "truedown" };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await item("update").waitFor({ state: "visible" });
    assert.deepEqual(await shown(), ["update", "clipboard"]);
    await item("clipboard").locator(".suggestion-dismiss").click();
    assert.deepEqual(await shown(), ["update", "failed"]);
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); renderWorkspaceNotice(); });
    await item("update").locator(".sidebar-action").focus();
    await page.keyboard.press("Delete");
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-suggestion]")?.dataset.suggestion), "failed");
    state = idle;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => !systemUpdateState.busy);
    await copy(2);
    await page.evaluate(() => { window.clipboardHint = { revision: 3, count: 1 }; });
    await item("clipboard").locator(".sidebar-action").click();
    const opens = () => page.evaluate(() => calls.filter(call => call.command === "open_auxiliary" && call.args.kind === "new-task").length);
    assert.equal(await opens(), 0, "recheck the clipboard before acting");
    await item("clipboard").locator(".sidebar-action").click();
    assert.equal(await opens(), 1);
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    await page.locator("#task-search").fill("pending search");
    await item("failed").locator(".sidebar-action").focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#task-filter").inputValue(), "error");
    assert.equal(await page.locator("#task-search").inputValue(), "");
    assert.equal(await page.locator("#task-search-clear").isVisible(), false);
    await trafficAction.click();
    assert.equal(await page.locator("#task-filter").inputValue(), "all");
    summary.error = 0;
    await page.evaluate(() => refreshAndSchedule(true));
    summary.error = 2;
    await page.evaluate(() => refreshAndSchedule(true));
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    // A tinted backdrop makes any extra layer below the caption visible.
    const tint = colorScheme === "dark" ? [50, 36, 32] : [236, 225, 219];
    await page.evaluate(rgb => {
      document.documentElement.dataset.material = "native";
      document.documentElement.style.backgroundColor = `rgb(${rgb.join(" ")})`;
    }, tint);
    const seam = await page.screenshot({ animations: "disabled" });
    const pixels = await page.evaluate(async data => {
      const img = new Image();
      img.src = "data:image/png;base64," + data;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const edge = document.querySelector(".native-titlebar").getBoundingClientRect().bottom;
      const sample = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
      const panel = document.querySelector("#tasks-page").getBoundingClientRect();
      return [sample(6, edge - 1), sample(6, edge), sample(6, edge + 4), sample(6, innerHeight / 2),
        sample(panel.x - 3, innerHeight / 2), sample(innerWidth - 1, edge + 1), sample(6, innerHeight - 1)];
    }, seam.toString("base64"));
    for (const pixel of pixels) assert.deepEqual(pixel, [...tint, 255], "Mica must be continuous at the caption and outer insets");
    assert.deepEqual(await page.locator("#tasks-page").evaluate(node => {
      const style = getComputedStyle(node);
      return [style.boxShadow, style.outlineStyle, style.outlineWidth];
    }), ["none", "solid", "1px"]);

    const checkContrast = async () => page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d");
      const luminance = () => {
        const channels = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3).map(v => v / 255)
          .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
        return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
      };
      return ["#settings-btn", ".nav-section-toggle", "#workspace-limit-action", ".primary-nav a[aria-current] .nav-count"].map(selector => {
        const node = document.querySelector(selector);
        const layers = [];
        for (let parent = node; parent; parent = parent.parentElement) layers.unshift(getComputedStyle(parent).backgroundColor);
        for (const color of layers) { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); }
        const bg = luminance();
        ctx.fillStyle = getComputedStyle(node).color;
        ctx.fillRect(0, 0, 1, 1);
        const text = luminance();
        return [selector, (Math.max(text, bg) + .05) / (Math.min(text, bg) + .05), bg];
      });
    });
    const nativeContrast = await checkContrast();
    assert.ok(nativeContrast.every(([, ratio]) => ratio >= 4.5), JSON.stringify(nativeContrast));
    // A failed native readback on focus must cover a mismatched backing.
    await page.evaluate(dark => {
      document.documentElement.style.backgroundColor = dark ? "white" : "black";
      window.dispatchEvent(new Event("focus"));
    }, colorScheme === "dark");
    await page.waitForFunction(() => document.documentElement.dataset.material === "solid");
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-opposite-backing.png`), animations: "disabled" });
    const fallbackContrast = await checkContrast();
    assert.ok(fallbackContrast.every(([, ratio]) => ratio >= 4.5), JSON.stringify(fallbackContrast));
    console.log(colorScheme, "rail contrast", { nativeContrast, fallbackContrast });
    await page.evaluate(() => document.documentElement.style.removeProperty("background-color"));
    await page.locator(".sidebar-toggle").click();
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    assert.equal(await page.locator("#workspace-limit-action").isVisible(), true);
    assert.match(await page.locator("#workspace-limit-action").getAttribute("aria-label"), /2.0 MiB\/s/);
    assert.equal(await page.locator("#workspace-speed").isVisible(), true);
    await page.setViewportSize({ width: 390, height: 700 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-limit-narrow.png`) });
    await copy(4);
    await item("clipboard").locator(".suggestion-dismiss").click();
    assert.deepEqual(await shown(), ["failed", "traffic"], "dismiss works on the collapsed rail");
    await page.setViewportSize({ width: 1080, height: 760 });
    await page.locator(".sidebar-toggle").click();
    await page.setViewportSize({ width: 820, height: 480 });
    summary = { ...summary, downloading: 10000, queued: 10000, paused: 10000, error: 10000 };
    await page.evaluate(() => refreshAndSchedule(true));
    assert.deepEqual(await shown(), ["failed", "traffic"]);
    assert.ok(await item("failed").evaluate(card => card.scrollWidth <= card.clientWidth && card.textContent.includes("10000")));
    assert.ok(await page.locator("#workspace-limit-label").evaluate(label => label.scrollWidth <= label.clientWidth));
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-large.png`) });
    await page.setViewportSize({ width: 1080, height: 760 });
    limit = 4 * 1048576;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => document.getElementById("workspace-limit-label").textContent.includes("4.0 MiB/s"));
    runtimeFail = true;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => document.getElementById("workspace-limit-action").hidden);
    assert.equal(await page.locator("#workspace-chart .speed-threshold").getAttribute("d"), "");
    assert.equal(await page.locator("#workspace-traffic").isVisible(), true);
    assert.equal(await page.evaluate(() => workspaceUpdateReadFailed), false, "runtime failure is independent of updater state");
    runtimeFail = false;
    limit = 0;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceLimitRead === null);
    assert.equal(await page.locator("#workspace-limit-action").isVisible(), false);
    summary = { paused: 4, total: 4 };
    await page.evaluate(() => refreshAndSchedule(true));
    assert.deepEqual(await shown(), ["paused"]);
    await item("paused").locator(".sidebar-action").click();
    assert.equal(await page.evaluate(() => calls.filter(c => c.args?.request?.path === "/queue/resume").length), 1);
    summary = { done: 4, total: 4 };
    await page.evaluate(() => refreshAndSchedule(true));
    assert.deepEqual(await shown(), ["completed"]);
    await item("completed").locator(".sidebar-action").click();
    assert.equal(await page.locator("#task-filter").inputValue(), "done");
    assert.deepEqual(await shown(), []);
    summary = { done: 5, total: 7 };
    await page.evaluate(() => refreshAndSchedule(true));
    assert.equal(await page.locator("#completed-count").innerText(), "刚完成 1 项");
    summary.done = 7;
    await page.evaluate(() => refreshAndSchedule(true));
    assert.equal(await page.locator("#completed-count").innerText(), "刚完成 3 项");
    await copy(5);
    assert.deepEqual(await shown(), ["clipboard", "completed"]);
    await page.evaluate(() => {
      clipboardExpiry = workspaceCompletion.expires = Date.now() - 1;
      window.dispatchEvent(new Event("focus"));
    });
    assert.deepEqual(await shown(), [], "expired cards stay hidden on refocus with an unchanged clipboard");
    await page.evaluate(() => showWorkspaceTasks("all"));
    limit = 2 * 1048576;
    summary = {};
    await page.evaluate(() => { refreshAndSchedule(true); scheduleSystemUpdateRefresh(true); });
    await page.waitForFunction(() => currentSummary.downloading === 0 && workspaceDownloadLimitBps > 0);
    assert.equal(await page.locator("#workspace-limit-action").isVisible(), false, "idle configured limits stay hidden");
    assert.deepEqual(await shown(), []);
    limit = 0;
    // The real polling path must see progress even with an empty, filtered list.
    await page.locator("#task-search").fill("unrelated file");
    state = { ...idle, busy: "truedown", download: { taskId: 91, status: "downloading", totalLength: 10485760, completedLength: 4194304, downloadSpeed: 1048576 } };
    await page.waitForFunction(() => document.getElementById("workspace-notice-progress").getAttribute("aria-valuenow") === "40", null, { timeout: 10000 });
    assert.equal(await page.locator("#workspace-notice-detail").textContent(), "40%");
    assert.match(await page.locator("#workspace-notice-action").getAttribute("data-tooltip"), /40%.*4.0 MiB.*10.0 MiB.*1.0 MiB\/s/);
    assert.equal(await page.locator(".notice-progress-value").getAttribute("stroke-dasharray"), "40 100");
    assert.equal(await page.locator("#workspace-notice-action > .icon").isVisible(), false);
    assert.ok(await page.locator(".notice-copy").evaluate(node => {
      const title = node.firstElementChild.getBoundingClientRect(), detail = node.lastElementChild.getBoundingClientRect();
      return Math.abs(title.y - detail.y) < 2 && node.scrollWidth <= node.clientWidth;
    }), "notice fits on one line");
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-download.png`) });
    await page.locator(".sidebar-toggle").click();
    assert.equal(await page.locator(".notice-copy").isVisible(), false);
    assert.equal(await page.locator("#workspace-notice-progress").isVisible(), true);
    assert.equal(await page.locator("#workspace-notice-action > .icon").isVisible(), false);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-download-collapsed.png`) });
    await page.locator(".sidebar-toggle").click();
    await page.locator("#workspace-notice-action").click();
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === "open_auxiliary").at(-1).args.kind), "about");
    const transferControl = page.locator("#workspace-notice-command");
    const actionsBefore = transferActions.length;
    await transferControl.click();
    await page.waitForFunction(() => !activeTaskActions.size);
    assert.equal(transferActions.length, actionsBefore, "canceling the pause leaves the filtered task alone");
    await page.evaluate(() => { confirmUpdate = true; });
    state.download.taskId = 92;
    await page.evaluate(() => changeUpdateTransfer({ owner: "truedown", taskId: 91, kind: "pause" }));
    assert.equal(transferActions.length, actionsBefore, "a stale confirmation cannot pause the replacement task");
    await page.waitForFunction(() => workspaceNoticeCommand?.taskId === 92);
    await transferControl.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => workspaceNoticeCommand?.kind === "resume");
    assert.deepEqual(transferActions.at(-1), { action: "pause", ids: [92] });
    await page.evaluate(() => Promise.all([changeUpdateTransfer(workspaceNoticeCommand), changeUpdateTransfer(workspaceNoticeCommand)]));
    await page.waitForFunction(() => workspaceNoticeCommand?.kind === "pause");
    assert.equal(transferActions.length, actionsBefore + 2, "duplicate resumes coalesce");
    assert.deepEqual(transferActions.at(-1), { action: "resume", ids: [92] });
    assert.equal(await page.locator("#task-search").inputValue(), "unrelated file");
    await page.evaluate(() => { confirmUpdate = false; });
    for (const status of ["paused", "queued", "done"]) {
      state = { ...state, download: { ...state.download, status } };
      await page.evaluate(() => scheduleSystemUpdateRefresh(true));
      await page.waitForFunction(expected => systemUpdateState.download.status === expected, status);
      assert.equal(await page.locator("#workspace-notice-progress").isVisible(), status !== "done");
      await page.screenshot({ path: path.join(screenshots, `${colorScheme}-${status}.png`) });
    }
    state = { ...idle, busy: "next-engine", download: { status: "queued", totalLength: 0 } };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceNoticeTarget === "engine");
    assert.equal(await page.locator("#workspace-notice-progress").getAttribute("aria-valuenow"), null, "unknown totals use indeterminate progress");
    state = { ...idle, trueDown: { ...idle.trueDown, restartRequired: true, restartNeedsConfirmation: true, pendingVersion: "1.2.3",
      autoUpdate: true, restartRetryAt: new Date(Date.now() + 60000).toISOString(), error: "update file in use" } };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => document.getElementById("workspace-notice-title").textContent === "重启失败");
    assert.equal(await page.locator("#workspace-notice-command").getAttribute("aria-label"), "立即重启");
    assert.match(await page.locator("#workspace-notice-action").getAttribute("data-tooltip"), /队列空闲时会重试/);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-restart-retry.png`) });
    state = { ...idle, trueDown: { ...idle.trueDown, restartRequired: true, restartNeedsConfirmation: true, pendingVersion: "1.2.3" } };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceNoticeTarget === "restart" && !systemUpdateState.trueDown.restartRetryAt);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-restart.png`) });
    const beforeRestart = restarts;
    await page.evaluate(() => { systemUpdateState.trueDown.restartNeedsConfirmation = false; });
    await page.locator("#workspace-notice-action").click();
    await page.waitForFunction(() => !restartConfirmationPending && !restartingForUpdate);
    assert.equal(restarts, beforeRestart, "cancellation cannot restart");
    await page.evaluate(() => { confirmUpdate = true; });
    await page.locator("#workspace-notice-action").click();
    await page.waitForFunction(() => !restartConfirmationPending && !restartingForUpdate);
    assert.equal(restarts, beforeRestart + 1, "confirmed restart uses the existing endpoint");
    state = { ...state, trueDown: { ...state.trueDown, restartNeedsConfirmation: false } };
    const confirmations = await page.evaluate(() => calls.filter(call => call.command === "confirm_action").length);
    await page.evaluate(() => { confirmUpdate = false; systemUpdateState.trueDown.restartNeedsConfirmation = true; });
    await page.evaluate(() => Promise.all([restartForTrueDownUpdate(), restartForTrueDownUpdate()]));
    assert.equal(restarts, beforeRestart + 2, "fresh idle state restarts directly and coalesces clicks");
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === "confirm_action").length), confirmations, "idle restart has no confirmation");
    await page.evaluate(() => { settingsDirtyControls.set("engine", new Set([document.getElementById("auto-update-next")])); });
    await page.evaluate(() => restartForTrueDownUpdate());
    assert.equal(restarts, beforeRestart + 2, "unsaved settings remain cancellable even with an idle queue");
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === "confirm_action").length), confirmations + 1);
    await page.evaluate(() => { settingsDirtyControls.clear(); });
    fail = true;
    await page.evaluate(() => restartForTrueDownUpdate());
    assert.equal(restarts, beforeRestart + 2, "failed preflight never guesses idle");
    fail = false;
    state = { ...state, trueDown: { ...state.trueDown, restartRequired: false } };
    await page.evaluate(() => restartForTrueDownUpdate());
    assert.equal(restarts, beforeRestart + 2, "stale pending restart cannot be submitted");
    state = { ...state, trueDown: { ...state.trueDown, restartRequired: true } };
    state = { ...state, error: "NEXT update failed" };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => systemUpdateState.error !== "");
    assert.equal(await page.evaluate(() => workspaceNoticeTarget), "restart", "a separate update failure cannot hide a verified restart");
    for (const kind of ["truedown", "next-engine", "mega", "google-drive", "dropbox", "mediafire"]) {
      state = { ...idle, trueDown: { ...idle.trueDown, error: kind === "truedown" ? "Program install failed" : "" }, engine: { error: kind === "next-engine" ? "Engine verification failed" : "" } };
      moduleState = { id: ["mega", "google-drive", "dropbox", "mediafire"].includes(kind) ? kind : "mega", running: false, error: ["mega", "google-drive", "dropbox", "mediafire"].includes(kind) ? "Module installation failed" : "" };
      await page.evaluate(() => scheduleSystemUpdateRefresh(true));
      await page.waitForFunction(expected => workspaceNoticeCommand?.kind === expected, kind);
      const command = page.locator("#workspace-notice-command");
      assert.equal(await command.isVisible(), true);
      const row = await page.locator("#workspace-notice-action").boundingBox();
      const action = await command.boundingBox();
      assert.ok(action.x >= row.x + row.width && Math.abs(action.y + action.height / 2 - row.y - row.height / 2) < 2, "retry stays on the same row");
      await page.screenshot({ path: path.join(screenshots, `${colorScheme}-${kind}-retry.png`) });
      const before = retries[kind];
      const opened = await page.evaluate(() => calls.filter(call => call.command === "open_auxiliary").length);
      await command.focus();
      await page.keyboard.press("Enter");
      await page.evaluate(kind => Promise.all([requestUpdateOperation(kind), requestUpdateOperation(kind)]), kind);
      assert.equal(retries[kind], before + 1, "duplicate clicks reuse the full update operation");
      assert.equal(await page.evaluate(() => calls.filter(call => call.command === "open_auxiliary").length), opened, "retry executes without opening settings");
      if (kind === "mega") {
        await page.waitForFunction(() => document.getElementById("workspace-notice-title").textContent === "安装 MEGA 模块");
        moduleState = { id: "mega", running: true, phase: "downloading", download: { taskId: 42, status: "downloading", completedLength: 1024, totalLength: 4096, downloadSpeed: 1024 } };
        await page.evaluate(() => scheduleSystemUpdateRefresh(true));
        await page.waitForFunction(() => document.getElementById("workspace-notice-progress").getAttribute("aria-valuenow") === "25");
        assert.equal(await page.evaluate(() => workspaceNoticeCommand.taskId), 42);
        await page.screenshot({ path: path.join(screenshots, `${colorScheme}-mega-progress.png`) });
      }
    }
    moduleState = { running: false };
    state = { ...idle, error: "Program install failed", trueDown: { ...idle.trueDown, error: "Program install failed" },
      engine: { preference: "next", active: "next", activeVersion: "3.0.2", nextInstalled: true, nextInstalledVersion: "3.0.2", nextRecommendedVersion: "3.0.2", autoUpdateSupported: true } };
    nextResult = state;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => systemUpdateState.trueDown.error === "Program install failed" && !moduleUpdateState.running);
    await page.evaluate(() => { confirmUpdate = true; });
    await page.evaluate(() => installNextEngine());
    await page.waitForFunction(() => document.body.textContent.includes("当前已使用 Aria2 Next v3.0.2。"));
    assert.equal(await page.evaluate(() => systemUpdateState.trueDown.error), "Program install failed", "NEXT success preserves an independent program failure");
    assert.doesNotMatch(await page.locator("#engine-update-status").textContent(), /Program install failed/);
    nextResult = null;
    state = { ...idle, trueDown: { ...idle.trueDown, restartRequired: true, pendingVersion: "1.2.3" } };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceNoticeTarget === "restart");
    await page.locator(".sidebar-toggle").click();
    assert.equal(await page.locator("#workspace-notice-command").isVisible(), true);
    assert.match(await page.locator("#workspace-notice-command").getAttribute("aria-label"), /重启/);
    await page.screenshot({ path: path.join(screenshots, `${colorScheme}-collapsed.png`) });
    await page.setViewportSize({ width: 390, height: 700 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    fail = true;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceUpdateReadFailed);
    assert.notEqual(await page.evaluate(() => workspaceNoticeTarget), "restart", "stale restart action is suppressed after failed reads");
    fail = false;
    state = { ...idle, busy: "program-update" };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => systemUpdateState.busy === "program-update");
    assert.equal(await page.evaluate(() => workspaceNoticeTarget), "about");
    state = { ...idle, busy: "engine-recovery" };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => !workspaceUpdateReadFailed && workspaceNoticeTarget === "engine");
    await page.locator("#workspace-notice-action").click();
    assert.equal(await page.evaluate(() => calls.filter(call => call.command === "open_auxiliary").at(-1).args.kind), "engine");
    state = { ...idle, error: "Checksum mismatch" };
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => document.getElementById("workspace-notice-action").dataset.tooltip === "请重新下载更新包。");
    assert.equal(await page.evaluate(() => systemUpdateState.trueDown.error), "Checksum mismatch", "literal diagnostics remain available in Settings");
    state = idle;
    await page.evaluate(() => scheduleSystemUpdateRefresh(true));
    await page.waitForFunction(() => workspaceNoticeTarget === "tasks" && document.getElementById("workspace-notice").hidden);
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide")));
    const stopped = reads;
    await page.waitForTimeout(1700);
    assert.equal(reads, stopped, "teardown stops update polling");
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(`Update notice acceptance passed. Screenshots: ${screenshots}`);
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
