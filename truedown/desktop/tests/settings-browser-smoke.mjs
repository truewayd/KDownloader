// Real layout, wheel, keyboard and settings interactions with an isolated API fixture.
import assert from "node:assert/strict";
import { readUIFixtureAsset } from "./ui-fixture-assets.mjs";
import { readRendererHeap } from "./workspace-memory.mjs";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

const assets = process.env.TRUEDOWN_TEST_WEB_ROOT
  ? pathToFileURL(path.resolve(process.env.TRUEDOWN_TEST_WEB_ROOT) + path.sep)
  : new URL("../../web/", import.meta.url);
const expectedProjects = JSON.parse(await fs.readFile(new URL("../../licenses/projects.json", import.meta.url), "utf8"))
  .map(({ name, url, license, usage }) => ({ name, url, license, usage }));
const screenshots = process.argv[2] || await fs.mkdtemp(path.join(os.tmpdir(), "truedown-settings-"));
await fs.mkdir(screenshots, { recursive: true });
const server = http.createServer(async (request, response) => {
  const name = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
  if (!/^[a-z0-9-]+\.(html|js|css|svg)$/.test(name)) { response.writeHead(404).end(); return; }
  try {
    response.setHeader("Content-Type", `${{ html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml" }[name.split(".").at(-1)]}; charset=utf-8`);
    response.end(await readUIFixtureAsset(name, assets));
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.TRUEDOWN_TEST_CHROMIUM });
  for (const width of [1040, 820, 390]) for (const colorScheme of ["light", "dark"]) {
    const native = width === 1040;
    const name = `${native ? "native" : "browser"}-${width}-${colorScheme}`;
    const context = await browser.newContext({ viewport: { width, height: 760 }, colorScheme, reducedMotion: colorScheme === "light" ? "reduce" : "no-preference" });
    const fixture = {
      "/settings/task-defaults": { revision: 1, values: {} },
      "/settings/runtime": { concurrentDownloads: 3, globalDownloadLimitBps: 0 },
      "/settings/lan-transfer": { mode: "local", deviceId: "a".repeat(64), peerId: "", address: "", pending: 0, jobs: [] },
      "/settings/lan-transfer/discover": [{ id: "b".repeat(64), name: "Fixture receiver", address: "192.168.1.40", port: 18152 }],
      "/settings/download-rules": { enabled: true, filterMode: "project", dropboxMode: "direct", megaMode: "archive", excludedExtensions: null },
      "/settings/collection-layout": { layout: "module" },
      "/settings/file-groups": { revision: 1, groups: [
        { id: "image", name: "图片", icon: "image", extensions: [".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif", ".heic", ".heif", ".bmp", ".tif", ".tiff", ".svg", ".ico"], directory: "Pictures" },
        { id: "archive", name: "压缩包", icon: "archive", extensions: [".zip", ".7z", ".rar", ".tar.gz"], directory: "Archives" },
        { id: "project", name: "工程", icon: "settings", extensions: [".psd", ".clip", ".work.project"], directory: "Projects" },
        { id: "other", name: "其他", icon: "file", extensions: [], directory: "Other" },
      ] },
      "/settings/startup": { supported: true, enabled: false },
      "/settings/tracker-research": { enabled: false, engine: "stable" },
      "/auth/settings": { enabled: false, managed: false },
      "/system/storage": { dataDirectory: `C:\\Users\\${"LongProfileName".repeat(8)}\\AppData\\Local\\TrueDown`, paths: Object.fromEntries(["config", "data", "state", "logs", "cache"].map(role => [role, `C:\\Users\\Example\\AppData\\Local\\TrueDown\\${role}`])) },
      "/system/info": { product: "TrueDown", productVersion: "1.5.0", version: "truedown-build-42", buildNumber: "42", commit: "a".repeat(40) },
      "/system/logs": { enabled: true, content: "entry\n".repeat(300), updatedAt: "2026-09-08T05:35:34Z" },
      "/system/update": { trueDown: { version: "truedown-build-42", build: 42, supported: true, autoUpdate: true, lastCheckedAt: "2026-09-08T05:35:34Z" }, engine: { preference: "next", active: "next", activeVersion: "3.0.2", stableVersion: "1.37.0", nextInstalled: true, nextInstalledVersion: "3.0.2", nextRecommendedVersion: "3.0.2", nextRollbackVersion: "3.0.0", autoUpdateSupported: true, autoUpdate: true } },
      "/system/engine/select": {},
      "/modules": { modules: ["google-drive", "dropbox", "mega", "mediafire"].map(id => ({ id, capabilities: ["mega", "mediafire"].includes(id) ? ["executable"] : [], name: id === "mediafire" ? "MediaFire" : id === "dropbox" ? "Dropbox" : id === "mega" ? "MEGA" : "Google Drive", version: "1.0.0", installed: true, source: "baseline" })) },
      "/modules/update": { running: false, version: "1.0.1" },
    };
    let failSave = false, logReads = 0, engineSelections = 0;
    let offline = native && colorScheme === "light";
    let finishRuntimeRead;
    const runtimeReadGate = offline ? null : new Promise(resolve => { finishRuntimeRead = resolve; });
    let finishAboutRead;
    const aboutReadGate = new Promise(resolve => { finishAboutRead = resolve; });
    await context.route(/\/(settings\/|system\/|auth\/|modules)/, async route => {
      const endpoint = new URL(route.request().url()).pathname;
      if (!(endpoint in fixture)) throw new Error(`Unexpected settings API: ${endpoint}`);
      if (offline && route.request().method() === "GET") { await route.fulfill({ status: 503, body: "Fixture disconnected" }); return; }
      if (endpoint === "/settings/runtime" && route.request().method() === "GET") await runtimeReadGate;
      if (endpoint === "/system/info") await aboutReadGate;
      if (endpoint === "/system/logs") { logReads++; fixture[endpoint].content += `fresh ${logReads}\\n`; }
      if (endpoint === "/settings/lan-transfer/discover") {
        await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture[endpoint]) });
        return;
      }
      if (route.request().method() === "POST") {
        if (failSave) { await route.fulfill({ status: 500, body: "Fixture persistence failure" }); return; }
        const value = route.request().postDataJSON();
        if (endpoint === "/system/engine/select") {
          assert.equal(value.engine, "previous-next");
          engineSelections++;
          Object.assign(fixture["/system/update"].engine, { activeVersion: "3.0.0", nextInstalledVersion: "3.0.0", nextRollbackVersion: "", nextBlockedVersion: "3.0.2", restartRequired: false });
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture["/system/update"]) }); return;
        }
        if (endpoint === "/modules") {
          const saved = fixture[endpoint].modules.find(module => module.id === value.id);
          Object.assign(saved, value);
          await route.fulfill({ contentType: "application/json", body: JSON.stringify(saved) }); return;
        }
        if (endpoint === "/modules/update") {
          assert.ok(["mega", "dropbox", "google-drive", "mediafire"].includes(value.id));
          Object.assign(fixture["/modules"].modules.find(module => module.id === value.id), { version: "1.0.1", source: "updated" });
          fixture[endpoint].id = value.id;
          await route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify(fixture[endpoint]) }); return;
        }
        fixture[endpoint] = endpoint === "/settings/lan-transfer" ? { ...fixture[endpoint], ...value }
          : endpoint === "/settings/task-defaults" ? { revision: fixture[endpoint].revision + 1, values: value.values }
          : endpoint === "/settings/startup" ? { ...fixture[endpoint], ...value } : value;
      }
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture[endpoint]) });
    });
    await context.addInitScript(platform => {
      window.__TRUEDOWN_PLATFORM__ = platform;
      window.trayFixture = { singleSupported: platform !== "linux", doubleSupported: platform === "windows", singleClick: platform === "windows" ? "main" : "menu", doubleClick: platform === "windows" ? "newTask" : "none" };
      window.__TAURI__ = { core: { invoke: async (command, args) => {
        if (command === "tray_settings") {
          if (args.preferences) {
            if (window.failTraySave) throw new Error("Fixture tray persistence failure");
            Object.assign(window.trayFixture, args.preferences);
          }
          return structuredClone(window.trayFixture);
        }
        if (command === "confirm_action") return window.confirmResult !== false;
        if (command === "apply_material") return true;
        if (command === "frame_state") return { maximized: false };
        if (command !== "core_request") return;
        const response = await fetch(args.request.path, { method: args.request.method, body: args.request.body || undefined });
        return { status: response.status, owned: true, headers: {}, body: await response.text() };
      } } };
    }, width === 1040 ? "windows" : width === 820 ? "macos" : "linux");
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    // Keep the browser route when the fixture supplies a native IPC transport.
    await page.goto(`${origin}/?window=${native ? "settings" : "browser"}#settings/general`);
    if (runtimeReadGate) {
      await page.waitForFunction(() => document.querySelector(".settings-content").dataset.loading === "true");
      assert.equal(await page.locator('[data-settings-page="general"]').first().evaluate(node => getComputedStyle(node).opacity), "0", "partially loaded controls stay concealed");
      assert.equal(await page.locator('[data-settings-page="general"]').first().evaluate(node => node.inert), true);
      assert.equal(await page.locator('[data-settings-link="files"]').isVisible(), true, "navigation remains available during reads");
      assert.equal(await page.locator(".settings-content").getAttribute("aria-busy"), "true");
      assert.equal(await page.locator(".settings-content > .kd-page-placeholder").isVisible(), true);
      await page.evaluate(() => KDComponents.setPageLoading(document.querySelector(".settings-content"), true));
      assert.equal(await page.locator(".settings-content > .kd-page-placeholder > span").count(), 4, "repeated loading keeps one placeholder structure");
      assert.equal(await page.locator(".settings-content > .kd-page-placeholder > span").first().evaluate(node => getComputedStyle(node).animationName), colorScheme === "light" ? "none" : "kd-placeholder-pulse");
      await page.screenshot({ path: path.join(screenshots, `${name}-loading.png`) });
      finishRuntimeRead();
    }
    if (offline) {
      await page.waitForFunction(() => document.querySelector("#settings-load-status").textContent.includes("自动重试"));
      offline = false;
      await page.waitForFunction(() => settingsReady.has("general"));
      assert.equal(await page.locator("#settings-load-status").textContent(), "");
      assert.equal(await page.locator("#settings-save-btn, #settings-footer, #file-groups-save, #tray-save").count(), 0);
    }
    await page.waitForFunction(() => settingsReady.has("general"));
    assert.equal(await page.locator(".settings-content").getAttribute("aria-busy"), "false");
    assert.equal(await page.locator(".settings-content > .kd-page-placeholder").isVisible(), false);
    assert.equal(await page.locator('[data-settings-page="general"]').first().isVisible(), true);
    assert.equal(await page.locator('[data-settings-page="general"]').first().evaluate(node => getComputedStyle(node).animationName), colorScheme === "light" ? "none" : "kd-settings-reveal");
    await page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.animationName === "kd-settings-reveal").map(animation => animation.finished.catch(() => {}))));
    assert.equal(await page.title(), "设置");
    assert.equal(await page.locator("#queue-capacity .capacity-track span").count(), 3);
    assert.equal(await page.locator("#capacity-share").textContent(), "不限速");
    await page.locator("#cfg-global-speed").evaluate(input => {
      input.value = "6"; input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.match(await page.locator("#capacity-share").textContent(), /2.0 MiB/);
    await page.locator("#cfg-global-speed").evaluate(input => { input.value = ""; renderQueueCapacity(); });
    if (native && colorScheme === "dark") {
      assert.equal(await page.locator("#lan-options").evaluate(node => node.open), false);
      await page.locator("#lan-options summary").press("Enter");
      await page.locator("#lan-mode").selectOption("send");
      await page.locator("#lan-peer-id").fill("b".repeat(64));
      await page.locator("#lan-discover").click();
      await page.waitForFunction(() => document.getElementById("lan-feedback").textContent.includes("192.168.1.40:18152"));
      fixture["/settings/lan-transfer"].jobs = [{
        id: "c".repeat(32), peerId: "b".repeat(64), state: "received", count: 2,
        created: "2026-12-19T12:00:00Z", updated: "2026-12-19T12:01:00Z",
      }];
      await page.locator("#lan-save").click();
      await page.waitForFunction(() => document.getElementById("lan-feedback").textContent === "局域网设置已保存。");
      assert.equal(fixture["/settings/lan-transfer"].mode, "send");
      assert.match(await page.locator("#lan-jobs").textContent(), /接收设备已入队/);
      assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight - innerHeight), 0,
        "expanding LAN controls must not extend the window scroll range");
    }
    const noticeCount = await page.locator(".kd-notice").count();
    await page.evaluate(() => KDComponents.prepareNotices());
    assert.equal(await page.locator(".kd-notice").count(), noticeCount, "notice preparation is idempotent");
    assert.equal(await page.locator("#settings-save-status").evaluate(node => node.closest(".kd-notice").checkVisibility()), false, "empty feedback leaves no notice surface");
    if (native) {
      const navigation = await page.locator('.settings-search-field').boundingBox();
      assert.equal(navigation.y, navigation.x, `${name}: settings sidebar must have equal top and left spacing`);
      assert.equal(await page.locator(".native-window-title, .native-window-icon").count(), 0);
      assert.equal(await page.evaluate(() => {
        const link = document.querySelector('[data-settings-link="general"]');
        const bounds = link.getBoundingClientRect();
        return link.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
      }), true, `${name}: native title drag area must not cover navigation`);
    }
    assert.equal(await page.locator("[data-settings-link]").count(), 7);
    assert.equal(await page.locator('[data-settings-link="general"] span').textContent(), "下载与网络");
    const search = page.getByRole("searchbox", { name: "搜索设置" });
    if (native && colorScheme === "light" && process.argv.includes("--memory")) {
      const cdp = await context.newCDPSession(page);
      const samples = [];
      try {
        await cdp.send("HeapProfiler.enable");
        for (let round = 0; round < 4; round++) {
          await page.evaluate(() => { window.settingsProbes = []; });
          for (let i = 0; i < 8; i++) {
            await search.fill(i % 2 ? "自动更新" : "保存位置");
            await page.locator(".settings-search-result").first().waitFor();
            await page.evaluate(() => {
              for (const node of document.querySelectorAll(".settings-search-result")) settingsProbes.push(new WeakRef(node));
            });
            await search.press("Escape");
          }
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await cdp.send("HeapProfiler.collectGarbage");
          const probes = await page.evaluate(() => ({ tracked: settingsProbes.length,
            retained: settingsProbes.flatMap((ref, index) => {
              const node = ref.deref();
              return node ? [{ index, label: node.textContent, connected: node.isConnected }] : [];
            }) }));
          const sample = { round: round + 1, ...(await cdp.send("Memory.getDOMCounters")), ...probes };
          if (round === 0 || round === 3) Object.assign(sample, await readRendererHeap(cdp));
          samples.push(sample);
          assert.deepEqual(probes.retained, [], "closing settings search releases its old results and click handlers");
        }
        await fs.writeFile(path.join(screenshots, "memory.json"), JSON.stringify(samples, null, 2));
      } finally {
        await page.evaluate(() => { delete window.settingsProbes; });
        await cdp.detach();
      }
    }
    const indicator = await page.locator('[data-settings-link="general"]').evaluate(link => {
      const style = getComputedStyle(link, "::before");
      return style.display !== "none" && style.content !== "none" && parseFloat(style.width) > 0;
    });
    assert.ok(indicator, "current settings category displays an accent");
    await search.fill("保存位置");
    await page.locator(".settings-search-result").first().click();
    await page.waitForFunction(() => currentSettingsPage === "files" && settingsReady.has("files"));
    assert.equal(await page.locator("#cfg-folder").isVisible(), true);
    await search.fill("自动更新");
    assert.equal(await page.locator(".settings-navigation-links").isVisible(), false);
    assert.ok(await page.locator(".settings-search-result").count() >= 2);
    await search.press("ArrowDown");
    await page.keyboard.press("End");
    assert.equal(await page.locator(".settings-search-result").last().evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowUp");
    assert.equal(await search.evaluate(field => field === document.activeElement), true);
    await page.screenshot({ path: path.join(screenshots, `${name}-search.png`) });
    await page.locator(".settings-search-result").filter({ hasText: "关于" }).first().click();
    await page.waitForFunction(() => currentSettingsPage === "about" && document.querySelector(".settings-content").dataset.loading === "true");
    assert.equal(await page.locator(".settings-content > .kd-page-placeholder").isVisible(), true, "About waits for system information, not only update information");
    assert.equal(await page.locator("#about-version").isVisible(), false);
    finishAboutRead();
    await page.waitForFunction(() => currentSettingsPage === "about" && document.querySelector(".settings-search-highlight"));
    assert.equal(await page.locator("#auto-update-truedown").isVisible(), true);
    assert.equal(await page.locator(".settings-navigation-links").isVisible(), true);
    await search.fill("跟随最新日志");
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(await search.inputValue(), "跟随最新日志", "confirming IME composition keeps the search open");
    await search.press("Enter");
    await page.waitForFunction(() => document.activeElement.id === "application-log-follow");
    for (const [query, title] of [["falloc", "文件预分配"], [".tar.gz", "文件分组"], ["工程分组", "文件过滤"], ["RPC", "额外 aria2 参数"], ["中间人解密", "Tracker 流量研究"], ["真实下载倍率区间", "真实下载倍率区间"]]) {
      await search.fill(query);
      await page.locator(".settings-search-result").filter({ hasText: title }).first().click();
      await page.waitForFunction(() => document.querySelector(".settings-search-highlight"));
      assert.equal(await page.locator(".settings-search-highlight").isVisible(), true, `${name}: authored help ${query} navigates to visible settings`);
    }
    await search.fill("Pictures");
    assert.equal(await page.locator("#settings-search-results").textContent(), "没有匹配的设置", "profile values must stay out of search");
    await search.press("Escape");
    assert.equal(await page.locator('.settings-section details:not(:has(> summary .disclosure-chevron))').count(), 0);
    assert.equal(await page.locator('.settings-section :is(.field, .hint) details').count(), 0, "field help stays inline");
    assert.equal(await page.locator("#engine-options").evaluate(group => group.open), true, "search reveals advanced settings");
    assert.deepEqual(await page.locator('[data-settings-page="general"] legend').allTextContents(),
      ["当前下载队列", "新任务默认值", "代理连接", "失败重试", "请求信息", "局域网任务分配"]);
    await search.fill("代理地址");
    await page.locator(".settings-search-result").first().click();
    await page.waitForFunction(() => currentSettingsPage === "general" && document.querySelector(".settings-search-highlight"));
    assert.equal(await page.locator("#cfg-proxy-mode").inputValue(), "system", "search must not enable a conditional setting");
    assert.equal(await page.locator(".settings-search-highlight").evaluate(node => node.contains(document.querySelector("#cfg-proxy-mode"))), true, "hidden controls highlight their visible configuration group");
    await search.fill("不存在的选项");
    assert.equal(await page.locator("#settings-search-results").textContent(), "没有匹配的设置");
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.equal(await page.locator(".settings-navigation-links").isVisible(), true);
    for (const category of ["general", "files", "application", "engine", "experimental", "logs", "about"]) {
      await page.locator(`[data-settings-link="${category}"]`).click();
      await page.waitForFunction(category => currentSettingsPage === category &&
        (settingsReady.has(category) || document.querySelector("#settings-load-status").textContent.includes("失败")), category);
      assert.equal(await page.evaluate(category => settingsReady.has(category), category), true, `${name}/${category}: ${await page.locator("#settings-load-status").textContent()}`);
      const geometry = await page.evaluate(() => {
        const content = document.querySelector(".settings-content");
        const bounds = content.getBoundingClientRect();
        const panel = document.querySelector(".settings-page"), form = document.querySelector("#settings-form");
        return { outerBorder: getComputedStyle(panel).borderTopWidth, radius: parseFloat(getComputedStyle(form).borderTopLeftRadius), rightInset: innerWidth - form.getBoundingClientRect().right, root: document.documentElement.scrollWidth, width: innerWidth, content: content.scrollWidth, client: content.clientWidth, bottom: bounds.bottom, footerTop: innerHeight, footerBottom: 0, height: innerHeight };
      });
      if (native) { assert.equal(geometry.outerBorder, "0px"); assert.equal(geometry.radius, 16); assert.equal(geometry.rightInset, 8); }
      assert.ok(geometry.root <= width && geometry.content <= geometry.client + 1, `${name}/${category}: horizontal overflow ${JSON.stringify(geometry)}`);
      assert.ok(geometry.bottom <= geometry.footerTop + 1 && geometry.footerBottom <= geometry.height, `${name}/${category}: footer overlap`);
      const notices = await page.locator(".kd-notice:visible").evaluateAll(nodes => nodes.map(node => {
        const bounds = node.getBoundingClientRect(), icon = node.querySelector(".kd-notice-icon");
        return { width: bounds.width, scroll: node.scrollWidth, client: node.clientWidth, decorative: icon.getAttribute("aria-hidden"), radius: getComputedStyle(node).borderRadius };
      }));
      for (const notice of notices) {
        assert.ok(notice.scroll <= notice.client + 1, `${name}/${category}: notice content wraps`);
        assert.equal(notice.decorative, "true");
        assert.equal(notice.radius, "16px");
      }
      if (category === "files") {
        await page.locator("#cfg-folder").fill("D:\\Downloads");
        await page.locator("#cfg-folder").press("Tab");
        await page.waitForFunction(() => downloadSettings.folder === "D:\\Downloads" && !document.querySelector("#settings-form").inert);
        assert.equal(fixture["/settings/task-defaults"].values.folder, "D:\\Downloads", "file management owns directory autosave");
        assert.equal(await page.locator("#dropbox-settings").isVisible(), false);
        assert.equal(await page.locator("#cfg-allocation").evaluate(element => element.closest("fieldset").querySelector("legend").textContent), "文件写入与校验");
        const layout = await page.evaluate(() => {
          const rect = node => node.getBoundingClientRect();
          const fields = [...document.querySelectorAll(".file-group-editor-row .field")].map(field => {
            const label = rect(field.querySelector("label, .field-label")), control = rect(field.querySelector(".group-suffixes, input")), bounds = rect(field);
            return { label: { x: label.x, right: label.right, bottom: label.bottom, height: label.height }, control: { x: control.x, right: control.right, top: control.top }, right: bounds.right };
          });
          const toggles = [...document.querySelectorAll('[data-settings-page="files"] .kd-switch')].map(node => rect(node).right);
          return { fields, toggles };
        });
        for (const field of layout.fields) {
          assert.ok(field.label.height <= 22, `${name}: group labels stay on one line`);
          assert.ok(field.control.top >= field.label.bottom + 4, `${name}: group controls sit below labels`);
          assert.ok(field.control.x >= field.label.x - 1 && field.control.right <= field.right + 1, `${name}: group fields stay within their columns`);
        }
        assert.ok(Math.max(...layout.toggles) - Math.min(...layout.toggles) < 2, `${name}: file switches share one aligned column`);
        await page.locator("#file-groups-title").evaluate(element => element.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: path.join(screenshots, `${name}-file-groups.png`) });
      }
      if (category === "engine") {
        assert.equal(await page.locator("#engine-update-status").textContent(), "正在使用 TrueDown 推荐的 NEXT 版本。");
        const rollback = page.getByRole("button", { name: "回退到 v3.0.0" });
        assert.equal(await rollback.isVisible(), true);
        await rollback.evaluate(node => node.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: path.join(screenshots, `${name}-next-rollback.png`) });
        await page.evaluate(() => { window.confirmResult = false; });
        await rollback.click();
        assert.equal(engineSelections, 0, "cancelling rollback cannot change the engine");
        await page.evaluate(() => { window.confirmResult = true; });
        await rollback.click();
        await page.waitForFunction(() => systemUpdateState.engine.activeVersion === "3.0.0");
        assert.equal(engineSelections, 1);
        assert.equal(await page.locator("#rollback-next-engine-btn").isVisible(), false);
        assert.match(await page.locator("#engine-update-status").textContent(), /已暂停自动安装 v3\.0\.2/);
        assert.match(await page.locator('[data-module-id="mega"] .module-card-icon use').getAttribute("href"), /#icon-mega$/);
        await page.locator('[data-module-id="mega"]').evaluate(node => node.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: path.join(screenshots, `${name}-mega.png`) });
        assert.equal(await page.locator('#dropbox-settings').evaluate(node => node.closest('[data-module-id]')?.dataset.moduleId), "dropbox");
        assert.equal(await page.locator('#mega-settings').evaluate(node => node.closest('[data-module-id]')?.dataset.moduleId), "mega");
        assert.equal(await page.locator('#cfg-filter-mode').isDisabled(), false, "shared filter remains editable for Drive and future expansions");
        assert.equal(await page.locator("#cfg-collection-layout").inputValue(), "module");
        await page.locator("#cfg-collection-layout").selectOption("category");
        await page.waitForFunction(() => collectionLayout === "category" && !document.querySelector("#settings-form").inert);
        assert.equal(fixture["/settings/collection-layout"].layout, "category");
        await page.locator('#cfg-mega-mode').selectOption("expand");
        await page.waitForFunction(() => downloadRules.megaMode === "expand" && !document.querySelector("#settings-form").inert);
        assert.equal(fixture["/settings/download-rules"].megaMode, "expand");
        await page.locator('#cfg-dropbox-mode').selectOption("expand");
        await page.waitForFunction(() => downloadRules.dropboxMode === "expand" && !document.querySelector("#settings-form").inert);
        assert.equal(await page.locator('#cfg-filter-mode').inputValue(), "project");
        assert.equal(await page.locator('#dropbox-filter-extensions').isVisible(), false);
        assert.equal(await page.locator('#dropbox-suffix-editor input').count(), 0, "project suffixes are shown only in their group");
        await page.locator('#dropbox-project-link').evaluate(node => node.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: path.join(screenshots, `${name}-dropbox-project.png`) });
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.locator('#dropbox-project-link a').click();
        await page.waitForFunction(() => document.activeElement.closest('[data-group-id="project"]'));
        await page.waitForFunction(() => {
          const row = document.querySelector('[data-group-id="project"]').getBoundingClientRect();
          return row.top >= 0 && row.top < innerHeight - 40;
        });
        await page.emulateMedia({ reducedMotion: "reduce" });
        assert.equal(await page.evaluate(() => location.hash), "#settings/files", "group intent is consumed");
        await page.locator('[data-settings-link="engine"]').click();
        assert.equal(await page.locator("#cfg-dropbox-mode").evaluate(element => element.closest("fieldset").querySelector("legend").textContent), "Dropbox 下载选项");
        const ruleSaved = mode => page.waitForFunction(mode => downloadRules.filterMode === mode && !document.querySelector("#settings-form").inert, mode);
        await page.locator("#cfg-filter-mode").selectOption("off");
        await ruleSaved("off");
        await page.evaluate(() => { dropboxCustomSuffixes = null; renderDropboxFilter(normalizeServerDownloadRules(downloadRules)); });
        await page.locator("#cfg-filter-mode").selectOption("custom");
        await ruleSaved("custom");
        assert.deepEqual(fixture["/settings/download-rules"].excludedExtensions, [".psd", ".clip", ".work.project"], "custom starts from the current project suffixes");
        await page.locator("#dropbox-suffix-add").click();
        const lastSuffix = page.locator("#dropbox-suffix-editor input").last();
        await lastSuffix.fill(".TAR.GZ .blend");
        await lastSuffix.press("Tab");
        await page.waitForFunction(() => downloadRules.excludedExtensions.includes(".blend") && !document.querySelector("#settings-form").inert);
        assert.deepEqual(fixture["/settings/download-rules"].excludedExtensions, [".psd", ".clip", ".work.project", ".tar.gz", ".blend"]);
        await page.locator("#dropbox-suffix-editor .group-suffix-chip button").first().click();
        await page.waitForFunction(() => !downloadRules.excludedExtensions.includes(".psd") && !document.querySelector("#settings-form").inert);
        await page.locator("#dropbox-suffix-editor input").first().fill(".draft");
        await page.evaluate(() => {
          const state = structuredClone(fileGroupsState);
          state.revision++;
          state.groups.find(group => group.id === "project").extensions = [".kra"];
          applyFileGroups(state);
        });
        assert.deepEqual(await page.locator("#dropbox-suffix-editor input").evaluateAll(nodes => nodes.map(node => node.value)), [".draft", ".work.project", ".tar.gz", ".blend"], "project updates preserve unsaved custom suffix drafts");
        await page.locator("#dropbox-suffix-editor input").first().fill(".clip");
        await page.locator("#cfg-filter-mode").selectOption("off");
        await ruleSaved("off");
        assert.equal(fixture["/settings/download-rules"].enabled, false);
        assert.equal(await page.locator("#dropbox-filter-extensions").isVisible(), false);
        await page.locator("#cfg-filter-mode").selectOption("custom");
        await ruleSaved("custom");
        assert.equal(await page.locator("#dropbox-suffix-editor input").count(), 4, "off retains custom suffixes");
        failSave = true;
        const editedSuffix = page.locator("#dropbox-suffix-editor input").first();
        await editedSuffix.fill(".custom");
        await editedSuffix.press("Tab");
        await page.waitForFunction(() => document.querySelector("#settings-save-status").textContent.includes("未保存") && !document.querySelector("#settings-form").inert);
        assert.equal(await editedSuffix.inputValue(), ".custom", "failed saves retain the suffix draft");
        assert.equal(fixture["/settings/download-rules"].excludedExtensions[0], ".clip", "failed saves do not replace persisted rules");
        failSave = false;
        await editedSuffix.fill(".clip");
        await editedSuffix.press("Tab");
        await page.waitForFunction(() => !document.querySelector("#settings-save-status").textContent && !document.querySelector("#settings-form").inert);
        await page.locator("#cfg-filter-mode").evaluate(element => element.scrollIntoView({ block: "center" }));
        await page.screenshot({ path: path.join(screenshots, `${name}-dropbox-custom.png`) });
        await page.locator("#cfg-filter-mode").selectOption("project");
        await ruleSaved("project");
        assert.equal(await page.locator("#dropbox-suffix-editor input").count(), 0, "project mode hides duplicate suffixes");
        assert.equal(await page.locator("#dropbox-project-link").isVisible(), true);
        await page.evaluate(() => { dropboxCustomSuffixes = null; renderDropboxFilter(normalizeServerDownloadRules(downloadRules)); });
        await page.locator("#cfg-filter-mode").selectOption("custom");
        await ruleSaved("custom");
        assert.deepEqual(fixture["/settings/download-rules"].excludedExtensions, [".clip", ".work.project", ".tar.gz", ".blend"], "saved custom rules survive returning to project mode and reinitialization");
        await page.locator("#cfg-filter-mode").selectOption("project");
        await ruleSaved("project");
        await page.evaluate(() => {
          const state = structuredClone(fileGroupsState);
          state.revision++;
          state.groups = state.groups.filter(group => group.id !== "project");
          applyFileGroups(state);
        });
        assert.equal(await page.locator("#cfg-filter-mode").inputValue(), "off");
        assert.equal(await page.locator('#cfg-filter-mode option[value="project"]').isDisabled(), true);
        assert.equal(await page.locator("#dropbox-project-link").isVisible(), false);
        assert.equal(await page.locator("#dropbox-filter-extensions").isVisible(), false);
        await page.locator("#cfg-filter-mode").selectOption("custom");
        await ruleSaved("custom");
        assert.equal(await page.locator("#dropbox-suffix-editor input").count(), 4, "automatic fallback preserves custom suffixes");
      }
      if (category === "application") {
        const startup = page.getByRole("switch", { name: /开机启动/ });
        await startup.focus();
        await page.keyboard.press("Space");
        await page.waitForFunction(() => document.querySelector("#startup-enabled").checked && !document.querySelector("#startup-enabled").disabled);
        assert.equal(await page.locator("#startup-status").isVisible(), false, "normal startup state needs no duplicate explanation");
        assert.equal(await page.locator("#startup-status").evaluate(node => node.closest(".kd-notice").checkVisibility()), false);
        assert.equal(await startup.isChecked(), true);
        assert.equal(fixture["/settings/startup"].enabled, true);
        failSave = true;
        await startup.focus();
        await page.keyboard.press("Space");
        await page.waitForFunction(() => document.querySelector("#startup-status").textContent.includes("失败"));
        assert.equal(await page.locator("#startup-status").isVisible(), true, "startup save failures stay visible");
        assert.equal(await startup.isChecked(), true, "failed switch save restores persisted state");
        failSave = false;
        assert.equal(await page.locator("#tray-single").isVisible(), width !== 390);
        assert.equal(await page.locator("#tray-double").isVisible(), width === 1040);
        if (width !== 390) {
          await page.locator("#tray-single").selectOption("settings");
          await page.locator('[data-settings-link="files"]').click();
          await page.locator('[data-settings-link="application"]').click();
          assert.equal(await page.locator("#tray-single").inputValue(), "settings", "tray draft survives category changes");

          await page.waitForFunction(() => document.querySelector("#tray-status").textContent.includes("已保存"));
          assert.equal(await page.evaluate(() => trayFixture.singleClick), "settings");
          await page.evaluate(() => { window.failTraySave = true; });
          await page.locator("#tray-single").selectOption("none");

          await page.waitForFunction(() => document.querySelector("#tray-status").textContent.includes("失败"));
          assert.equal(await page.locator("#tray-single").inputValue(), "settings", "failed save restores persisted behavior");
          assert.equal(await page.locator("#tray-single").isEnabled(), true);
          await page.evaluate(() => { window.failTraySave = false; });
        }
      }
      if (category === "logs") {
        await page.waitForFunction(() => Boolean(applicationLogContent));
        const copyStates = await page.evaluate(async () => {
          const originalClipboard = writeClipboard, originalRequest = requestJSON;
          const states = [];
          stopApplicationLog();
          try {
            for (const content of ["new fixture log", ""]) {
              let finish;
              requestJSON = async () => ({ enabled: true, content: "original fixture log", updatedAt: "" });
              await loadApplicationLog();
              writeClipboard = () => new Promise(resolve => { finish = resolve; });
              const copying = copyApplicationLog();
              requestJSON = async () => ({ enabled: true, content, updatedAt: "" });
              await loadApplicationLog();
              const during = { disabled: els.copyApplicationLogBtn.disabled, aria: els.copyApplicationLogBtn.getAttribute("aria-disabled"), busy: els.copyApplicationLogBtn.getAttribute("aria-busy") };
              finish();
              await copying;
              states.push({ during, after: els.copyApplicationLogBtn.disabled, busyAfter: els.copyApplicationLogBtn.hasAttribute("aria-busy") });
            }
          } finally {
            stopApplicationLog();
            writeClipboard = originalClipboard;
            requestJSON = originalRequest;
            await loadApplicationLog();
          }
          return states;
        });
        assert.deepEqual(copyStates, [false, true].map(after => ({ during: { disabled: true, aria: "true", busy: "true" }, after, busyAfter: false })));
        const followBox = await page.locator("#application-log-follow").boundingBox();
        assert.equal(followBox.width, 34, `${name}: log-follow switch keeps its track width`);
        assert.equal(followBox.height, 20, `${name}: log-follow switch keeps its track height`);
        await page.waitForFunction(() => document.querySelector("#application-log-output").textContent.includes("fresh"));
        assert.equal(await page.locator("#application-log-output").evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight < 2), true);
        if (native && colorScheme === "dark") { await page.waitForTimeout(3300); assert.ok(logReads >= 2); }
        if (native && colorScheme === "light") {
          const previous = await page.locator("#application-log-output").textContent();
          offline = true;
          await page.waitForFunction(() => document.querySelector("#application-log-status").textContent.includes("自动重试"));
          assert.equal(await page.locator("#application-log-output").textContent(), previous);
          offline = false;
          await page.waitForFunction(() => !document.querySelector("#application-log-status").textContent.includes("自动重试"));
        }
      }
      if (category === "engine") {
        assert.equal(await page.locator("#cfg-extra").isVisible(), true);
        await page.locator("#cfg-extra").fill("--min-split-size=2M");
        await page.locator("#cfg-extra").press("Tab");
        await page.waitForFunction(() => downloadSettings.extra === "--min-split-size=2M" && !document.querySelector("#settings-form").inert);
        assert.equal(fixture["/settings/task-defaults"].values.extra, "--min-split-size=2M");
        assert.equal(await page.locator("#check-truedown-update-btn").isVisible(), false);
        assert.equal(await page.locator(".module-card-icon use").count(), 4);
        for (const id of ["mega", "google-drive", "dropbox", "mediafire"]) {
          assert.equal(await page.locator(`[data-module-update="${id}"]`).textContent(), "检查更新");
          const moduleUpdate = page.waitForResponse(response => new URL(response.url()).pathname === "/modules/update" && response.request().method() === "POST");
          await page.locator(`[data-module-update="${id}"]`).click();
          const response = await moduleUpdate;
          assert.equal(response.status(), 202);
          assert.deepEqual(response.request().postDataJSON(), { id });
          await page.waitForFunction(id => !pendingResolverModuleActions.has(id) && moduleUpdateState?.id === id, id);
          assert.match(await page.locator(`[data-module-update-status="${id}"]`).textContent(), /1\.0\.1/);
        }
        assert.equal(await page.locator('[data-module-import="google-drive"]').textContent(), "导入更新");
        assert.equal(await page.locator('[data-module-import="mediafire"]').count(), 0);
        await page.locator('[data-module-id="google-drive"]').scrollIntoViewIfNeeded();
        const googleCard = await page.locator('[data-module-id="google-drive"]').boundingBox();
        for (const selector of ['[data-module-update="google-drive"]', '[data-module-import="google-drive"]', '[data-module-reset="google-drive"]']) {
          const bounds = await page.locator(selector).boundingBox();
          assert.ok(bounds.x >= googleCard.x && bounds.x + bounds.width <= googleCard.x + googleCard.width, "module controls stay inside their card");
        }
        await page.screenshot({ path: path.join(screenshots, `${name}-google-drive-updated.png`) });
        await page.locator('[data-module-toggle="dropbox"]').click();
        await page.waitForFunction(() => document.querySelector('[data-module-toggle="dropbox"]').getAttribute("aria-checked") === "false");
        assert.equal(await page.locator('[data-module-toggle="dropbox"]').getAttribute("aria-checked"), "false");
        assert.equal(await page.locator("#cfg-dropbox-mode").isDisabled(), true);
        assert.equal(await page.locator("#dropbox-suffix-editor input").first().isEnabled(), true, "Dropbox disable does not disable the shared filter");
        await page.locator('[data-module-toggle="dropbox"]').click();
        await page.waitForFunction(() => document.querySelector('[data-module-toggle="dropbox"]').getAttribute("aria-checked") === "true");
        assert.equal(await page.locator("#cfg-dropbox-mode").isEnabled(), true);
        assert.equal(await page.locator("#dropbox-suffix-editor input").count(), 4, "module toggles preserve custom rules");
      }
      if (category === "about") {
        assert.equal(await page.locator("#check-truedown-update-btn").isVisible(), true);
        assert.equal(await page.locator("#auto-update-truedown").getAttribute("role"), "switch");
        assert.equal(await page.locator("#auto-update-truedown").isChecked(), true);
        await page.evaluate(() => {
          stopSystemUpdateRefresh();
          systemUpdateState.busy = "truedown";
          systemUpdateState.download = { status: "downloading", taskId: 52, completedLength: 4194304, totalLength: 10485760, downloadSpeed: 1048576 };
          renderSystemUpdateState();
        });
        const meter = page.locator("#truedown-update-card .update-transfer");
        assert.equal(await meter.locator("progress").getAttribute("value"), "40");
        assert.match(await meter.textContent(), /40%.*4\.0\u00a0MiB.*10\.0\u00a0MiB.*1\.0\u00a0MiB\/s/);
        assert.equal(await meter.evaluate(el => el.scrollWidth <= el.clientWidth), true);
        await page.screenshot({ path: path.join(screenshots, `${name}-update-active.png`), animations: "disabled" });
        await page.evaluate(() => {
          systemUpdateState.download.status = "paused";
          systemUpdateState.download.totalLength = 0;
          renderSystemUpdateState();
        });
        assert.equal(await meter.locator("progress").getAttribute("value"), null);
        assert.doesNotMatch(await meter.textContent(), /%|\/s/);
        assert.equal(await page.locator("#truedown-update-status").textContent(), "更新已暂停");
        await page.evaluate(() => { systemUpdateState.download.status = "done"; renderSystemUpdateState(); });
        assert.equal(await meter.isVisible(), false);
        await page.evaluate(async () => { await loadSystemUpdateState(); scheduleSystemUpdateRefresh(); });
        const renderedProjects = await page.locator("#open-source-projects > li").evaluateAll(entries => entries.map(entry => ({
          name: entry.querySelector("a").textContent.trim(),
          url: entry.querySelector("a").getAttribute("href"),
          license: entry.querySelector(".open-source-project-license").textContent,
          usage: entry.querySelector("p").textContent,
        })));
        assert.deepEqual(renderedProjects, expectedProjects, "every reference retains its source, license and role");
        assert.equal(await page.evaluate(() => window.TrueDownNativeLicenseNotices), undefined, "collapsed licenses do not load the native inventory");
        if (native && colorScheme === "light") {
          await page.route("**/native-license-notices.js", route => route.fulfill({ status: 503 }), { times: 1 });
          await page.locator("#open-source-licenses summary").click();
          await page.waitForFunction(() => document.getElementById("license-notices").textContent.includes("读取许可证失败"));
          await page.locator("#open-source-licenses summary").click();
        }
        await page.locator("#open-source-licenses summary").click();
        await page.waitForFunction(() => document.querySelector("#license-notices").textContent.includes("interactive MEGAcmdShell"));
        assert.ok((await page.locator("#license-notices").textContent()).includes("Copyright (c) 2023 Gustavo Rodrigues"));
		assert.equal(await page.locator("#license-notices").evaluate(element => element.textContent === window.TrueDownOpenSource.notices + "\n\n" + window.TrueDownNativeLicenseNotices), true, "the complete packaged license inventory is readable");
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "full licenses do not overflow the viewport");
        await page.locator("#open-source-licenses summary").click();
      }
      await page.locator(".settings-content").evaluate(element => { element.scrollTop = 0; });
      // Capture final contrast instead of a partial first-read fade.
      await page.screenshot({ path: path.join(screenshots, `${name}-${category}.png`), animations: "disabled" });
    }
    await page.locator('[data-settings-link="experimental"]').click();
    // Wheel-scroll the content without a bottom action bar covering the fields.
    const contentBox = await page.locator(".settings-content").boundingBox();
    await page.mouse.move(contentBox.x + contentBox.width / 2, contentBox.y + contentBox.height / 2);
    await page.mouse.wheel(0, 2000);
    await page.waitForFunction(() => { const e = document.querySelector(".settings-content"); return e.scrollTop > 0 || e.scrollHeight <= e.clientHeight; });
    assert.equal(await page.locator("#settings-reset-btn").getAttribute("aria-label"), "恢复当前分类默认设置");
    assert.equal(await page.locator(".settings-category-header").evaluate(element => element.parentElement.classList.contains("settings-content")), true, "category heading scrolls with settings");
    await page.locator("#settings-reset-btn").focus();
    assert.equal(await page.evaluate(() => document.activeElement.id), "settings-reset-btn");
    await page.locator('[data-settings-link="files"]').click();
    await page.locator('[data-group-id="other"] .group-name-field input').fill("");
    await page.locator("#cfg-allocation").selectOption("trunc");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => !document.querySelector("#settings-form").inert && downloadSettings.allocation === "trunc");
    assert.equal(fixture["/settings/task-defaults"].values.allocation, "trunc", "an incomplete group draft must not block file-option saves");
    assert.equal(fixture["/settings/file-groups"].groups.find(group => group.id === "other").name, "其他", "file-option saves must not write group drafts");
    await page.evaluate(() => { window.confirmResult = false; });
    await page.locator("#settings-reset-btn").click();
    assert.equal(await page.locator("#dialog-overlay").getAttribute("aria-hidden"), "true");
    assert.equal(fixture["/settings/task-defaults"].values.allocation, "trunc", "cancelled reset must not write");
    assert.equal(fixture["/settings/task-defaults"].values.folder, "D:\\Downloads");
    await page.evaluate(() => { window.confirmResult = true; });
    await page.locator("#settings-reset-btn").click();
    await page.waitForFunction(() => !document.querySelector("#settings-form").inert && downloadSettings.allocation === DEFAULT_DOWNLOAD_SETTINGS.allocation);
    assert.equal(fixture["/settings/task-defaults"].values.folder, "", "file reset clears the default directory");
    assert.equal(fixture["/settings/task-defaults"].values.extra, "--min-split-size=2M", "file reset preserves engine defaults");
    assert.equal(fixture["/settings/download-rules"].filterMode, "custom", "file reset preserves module preferences");
    assert.equal(await page.locator('[data-group-id="other"] .group-name-field input').inputValue(), "", "file-option reset preserves group drafts");
    for (const [oldPage, newPage] of Object.entries({ network: "general", groups: "files", security: "application", modules: "engine", advanced: "engine" })) {
      await page.evaluate(oldPage => { location.hash = `settings/${oldPage}`; }, oldPage);
      await page.waitForFunction(newPage => currentSettingsPage === newPage && settingsReady.has(newPage), newPage);
      assert.equal(await page.locator(`[data-settings-link="${newPage}"]`).getAttribute("aria-current"), "page");
    }
    await page.locator('[data-settings-link="general"]').click();
    assert.equal(await page.locator("#cfg-proxy-mode").inputValue(), "system");
    await page.locator("#cfg-proxy-mode").selectOption("custom");
    await page.locator("#cfg-proxy").fill("http://127.0.0.1:7890");
    await page.locator('[data-settings-link="files"]').click();
    await page.locator('[data-settings-link="general"]').click();
    assert.equal(await page.locator("#cfg-proxy").inputValue(), "http://127.0.0.1:7890");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => !document.querySelector("#settings-form").inert && downloadSettings.proxy === "http://127.0.0.1:7890");
    assert.equal(fixture["/settings/task-defaults"].values.proxy, "http://127.0.0.1:7890", "merged download page saves network defaults");
    assert.equal(fixture["/settings/task-defaults"].values.connections, 16, "merged download page saves transfer defaults together");
    await page.locator("#request-options").evaluate(node => { node.open = true; });
    assert.equal(await page.locator("#cfg-use-head").isChecked(), false);
    await page.locator("#cfg-use-head").check();
    await page.waitForFunction(() => downloadSettings.useHead === true && !document.querySelector("#settings-form").inert);
    assert.equal(fixture["/settings/task-defaults"].values.useHead, true);
    await page.locator("#cfg-use-head").uncheck();
    await page.waitForFunction(() => downloadSettings.useHead === false && !document.querySelector("#settings-form").inert);
    assert.equal(fixture["/settings/task-defaults"].values.useHead, false);
    failSave = true;
    await page.locator("#cfg-proxy").fill("http://127.0.0.1:7891");
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForFunction(() => document.querySelector("#settings-save-status").textContent.includes("未保存"));
    assert.equal(await page.locator("#cfg-proxy").inputValue(), "http://127.0.0.1:7891");
    const openSettingsCategory = async category => {
      await page.locator(`[data-settings-link="${category}"]`).click();
      await page.locator(`.settings-content[data-category="${category}"][aria-busy="false"] [data-settings-page="${category}"]`).first().waitFor({ state: "visible" });
      await page.waitForFunction(() => !document.querySelector("#settings-form").inert);
    };
    await page.evaluate(() => window.TrueDownI18n.setLanguage('en'));
    await page.locator("#settings-search").fill("automatic updates");
    await page.locator(".settings-search-result").filter({ hasText: "About" }).first().click();
    await page.waitForFunction(() => currentSettingsPage === "about" && document.querySelector(".settings-search-highlight"));
    await page.evaluate(() => {
      stopSystemUpdateRefresh();
      systemUpdateState.trueDown.error = "Fixture check failed <b>下载中</b>";
      renderSystemUpdateState();
    });
    const engineStatus = page.locator("#engine-update-status");
    await page.evaluate(() => {
      Object.assign(systemUpdateState.engine, { active: "stable", preference: "stable", activeVersion: "1.37.0",
        nextInstalled: true, nextInstalledVersion: "3.1.1", nextRecommendedVersion: "3.1.1", nextBlockedVersion: "" });
      renderSystemUpdateState();
    });
    assert.equal(await engineStatus.textContent(), "The recommended version of NEXT (v3.1.1) is installed.");
    await page.evaluate(() => TrueDownI18n.setLanguage("zh-CN"));
    assert.equal(await engineStatus.textContent(), "已安装 TrueDown 推荐的 NEXT v3.1.1。");
    await page.evaluate(() => {
      systemUpdateState.engine.nextInstalledVersion = "3.0.2";
      renderSystemUpdateState();
    });
    assert.equal(await engineStatus.textContent(), "已安装 NEXT v3.0.2。TrueDown 推荐使用 NEXT v3.1.1。");
    await page.evaluate(() => TrueDownI18n.setLanguage("en"));
    assert.equal(await engineStatus.textContent(), "NEXT v3.0.2 installed. TrueDown recommends NEXT v3.1.1.");
    const updateDetails = page.locator("#truedown-update-card .update-diagnostics");
    assert.equal(await page.locator("#truedown-update-status").textContent(), "Update failed. Try again.");
    assert.equal(await page.locator("#check-truedown-update-btn").textContent(), "Retry update");
    assert.equal(await updateDetails.locator("pre").isVisible(), false);
    await updateDetails.locator("summary").click();
    assert.equal(await updateDetails.locator("pre").textContent(), "Fixture check failed <b>下载中</b>");
    assert.equal(await updateDetails.locator("b").count(), 0);
    for (const [reason, expected] of [
      ["updated TrueDown could not start", "The new version failed to start."],
      ["updated TrueDown exited before becoming healthy", "The new version exited during startup."],
      ["updated TrueDown timed out during startup", "Startup timed out."],
      ["native update could not prepare the replacement files", "Update preparation failed."],
      ["native update could not replace the installed files", "File replacement failed."],
      ["native update was interrupted", "Update interrupted."],
    ]) {
      await page.evaluate(reason => {
        systemUpdateState.trueDown.error = reason + "; restored the complete previous version; retry this build manually from Settings";
        renderSystemUpdateState();
      }, reason);
      assert.equal(await page.locator("#truedown-update-status").textContent(), expected + " Previous version restored.");
      assert.equal(await page.locator("#check-truedown-update-btn").textContent(), "Retry update");
      assert.equal(await updateDetails.locator("pre").isVisible(), false, "a new error starts collapsed");
    }
    await updateDetails.locator("summary").click();
    await page.evaluate(() => {
      systemUpdateState.busy = "next-engine";
      systemUpdateState.download = { status: "downloading", taskId: 52, completedLength: 512, totalLength: 1024, downloadSpeed: 0 };
      renderSystemUpdateState();
    });
    assert.equal(await page.locator("#engine-update-card progress").getAttribute("value"), "50");
    assert.equal(await updateDetails.locator("pre").isVisible(), true, "other progress preserves expanded error details");
    await page.evaluate(() => {
      systemUpdateState.busy = "";
      systemUpdateState.download = null;
      Object.assign(systemUpdateState.trueDown, { error: "update file in use", autoUpdate: true, restartRequired: true, pendingBuild: 43,
        restartRetryAt: new Date(Date.now() + 60000).toISOString() });
      renderSystemUpdateState();
    });
    assert.match(await page.locator("#truedown-update-status").textContent(), /^Automatic restart failed\. TrueDown will retry when idle after /);
    assert.equal(await page.locator("#check-truedown-update-btn").textContent(), "Check again");
    assert.equal(await page.locator("#restart-truedown-update-btn").textContent(), "Restart now");
    for (const action of ["check", "restart"]) {
      const button = page.locator(`#${action}-truedown-update-btn`);
      assert.equal(await button.isVisible(), true);
      assert.equal(await button.isEnabled(), true);
    }
    assert.equal(await page.locator("#truedown-update-card").evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.screenshot({ path: path.join(screenshots, `${name}-update-retry-en.png`), animations: "disabled" });
    await page.evaluate(() => {
      systemUpdateState = normalizeSystemUpdateState({ ...systemUpdateState, trueDown: {
        ...systemUpdateState.trueDown, error: "", restartRetryAt: "", manualRestartOnly: true,
      } });
      renderSystemUpdateState();
    });
    assert.match(await page.locator("#truedown-update-status").textContent(), /rolled back this build.*Restart manually/);
    assert.equal(await page.locator("#restart-truedown-update-btn").isEnabled(), true);
    await page.evaluate(async () => { await loadSystemUpdateState(); scheduleSystemUpdateRefresh(); });
    for (const category of ['general', 'files', 'application', 'engine', 'experimental']) {
      await openSettingsCategory(category);
      const clipped = await page.locator('.settings-content .kd-button, .settings-content .field > label, .settings-nav-link span').evaluateAll(nodes => nodes.filter(node => {
        if (!node.checkVisibility() || getComputedStyle(node).position === 'absolute') return false;
        return node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1;
      }).map(node => node.textContent.trim()));
      assert.deepEqual(clipped, [], `${name}: clipped English labels in ${category}`);
      if (category === 'engine' || category === 'application') {
        await page.screenshot({ path: path.join(screenshots, `${name}-${category}-en.png`) });
      }
    }
    await openSettingsCategory("application");
    const density = page.getByLabel("Layout density");
    assert.equal(await density.inputValue(), "comfortable");
    const comfortableHeight = (await density.boundingBox()).height;
    const navWidth = (await page.locator(".settings-nav").boundingBox()).width;
    await density.click();
    await page.getByRole("listbox").getByRole("option", { name: "Compact", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-layout-density"), "compact");
    await page.waitForFunction(previous =>
      document.querySelector("#layout-density").getBoundingClientRect().height < previous, comfortableHeight);
    assert.ok((await page.locator(".settings-nav").boundingBox()).width >= navWidth,
      `${name}: Compact preserves navigation space for English labels`);
    failSave = false;
    await page.reload();
    assert.equal(await page.locator("html").getAttribute("data-layout-density"), "compact");
    await page.evaluate(() => window.TrueDownI18n.setLanguage("en"));
    if (width > 720) {
      const wrapped = await page.locator(".settings-nav-link span").evaluateAll(labels =>
        labels.filter(label => {
          const range = document.createRange();
          range.selectNodeContents(label);
          return range.getClientRects().length > 1;
        }).map(label => label.textContent));
      assert.deepEqual(wrapped, [], `${name}: compact English settings labels fit on one line`);
    }
    for (const category of ["general", "files", "application", "engine", "experimental", "logs", "about"]) {
      await openSettingsCategory(category);
      await page.locator(".settings-content").evaluate(node => { node.scrollTop = 0; });
      assert.equal(await page.locator(".settings-content").evaluate(node => node.scrollWidth > node.clientWidth + 1), false,
        `${name}: compact ${category} fits the available width`);
      await page.screenshot({ path: path.join(screenshots, `${name}-${category}-compact.png`), animations: "disabled" });
    }
    await openSettingsCategory("application");
    assert.equal(await page.locator("#layout-density").inputValue(), "compact");
    await page.locator("#layout-density").click();
    await page.getByRole("listbox").getByRole("option", { name: "Comfortable", exact: true }).click();
    await page.waitForFunction(previous => document.documentElement.dataset.layoutDensity === "comfortable"
      && document.querySelector("#layout-density").getBoundingClientRect().height === previous,
    comfortableHeight);
    assert.deepEqual(errors, [], `${name}: JavaScript errors`);
    console.log(`${name}: all categories, alignment, overflow, wheel, keyboard, drafts and save feedback OK`);
    await context.close();
  }
  console.log(`Screenshots: ${screenshots}`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
