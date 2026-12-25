// Layout and keyboard acceptance against real Chromium. The native bridge is
// stubbed so this check never starts an engine or writes a user's profile.
import assert from "node:assert/strict";
import { readUIFixtureAsset } from "./ui-fixture-assets.mjs";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";
import { assertToastPlacement } from "./toast-layout.mjs";

const assets = new URL("../../web/", import.meta.url);
const server = http.createServer(async (request, response) => {
  const name = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
  if (!/^[a-z0-9-]+\.(html|js|css|svg)$/.test(name)) { response.writeHead(404).end(); return; }
  try {
    const types = { html: "text/html", js: "text/javascript", css: "text/css", svg: "image/svg+xml" };
    response.setHeader("Content-Type", `${types[name.split(".").at(-1)]}; charset=utf-8`);
    response.end(await readUIFixtureAsset(name, assets));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const screenshots = process.argv[2];
let browser;
try {
  browser = await chromium.launch({ headless: true });
  if (screenshots) await fs.mkdir(screenshots, { recursive: true });
  for (const role of ["new-task"]) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await browser.newContext({ viewport: { width: 640, height: 500 }, deviceScaleFactor: 2, colorScheme });
      await context.addInitScript(() => {
        window.__TRUEDOWN_PLATFORM__ = "windows";
        window.nativeCalls = [];
        window.preferencesOffline = true;
        window.nativeTestPreferences = {
          rules: { enabled: false, dropboxMode: "direct", excludedExtensions: [] },
          modules: { modules: [] },
        };
        window.__TAURI__ = {
          event: { listen: async (name, callback) => {
            const listener = event => callback({ payload: event.detail });
            window.addEventListener(name, listener);
            return () => window.removeEventListener(name, listener);
          } },
          core: { invoke: async (command, args) => {
            window.nativeCalls.push({ command, args });
            if (command === "apply_material") return true;
            if (command === "frame_state") return { maximized: false };
            if (command === "confirm_action") return new Promise(resolve => { window.answerConfirmation = resolve; });
            if (command === "confirmation_init") throw Error("Fixture confirmation unavailable");
            if (command === "choose_download_directory") return window.directoryChoice ?? null;
            if (command === "take_dropped_torrent") {
              const value = window.pendingDroppedTorrent;
              window.pendingDroppedTorrent = null;
              return value;
            }
            if (command === "take_task_clipboard") {
              const links = window.pendingClipboard || [];
              window.pendingClipboard = [];
              return links;
            }
            if (command !== "core_request") return;
            const { path, method } = args.request;
            if (method === "GET" && window.preferencesOffline) throw Error("Fixture disconnected");
            let body;
            if (path === "/settings/task-defaults" && method === "GET") body = { revision: 1, values: {} };
            else if (path === "/settings/download-rules" && method === "GET") body = window.nativeTestPreferences.rules;
            else if (path === "/modules" && method === "GET") body = window.nativeTestPreferences.modules;
            else if (path === "/engine/capabilities" && method === "GET") body = { media: true, probe: true };
            else if (path === "/tasks/probe" && method === "POST") {
              if (window.holdProbe) await new Promise(resolve => { window.releaseProbe = resolve; });
              body = { status: 206, filename: "<video>下载.zip", contentType: "application/zip", totalLength: 1024, resumable: true };
            }
            else if (path === "/start-headless-download" && method === "POST") body = "OK 1";
            else throw Error(`Unexpected native form request: ${method} ${path}`);
            return { status: 200, owned: true, body: typeof body === "string" ? body : JSON.stringify(body), headers: {} };
          } },
        };
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${origin}/index.html?window=${role}`);
      await page.waitForFunction(() => document.querySelector("#modal-msg").textContent.includes("自动重试"));
      assert.equal(await page.locator("#submit-task-btn").isDisabled(), true);
      await page.locator("#m-link").fill("https://example.test/offline-draft.zip");
      await page.evaluate(() => { window.preferencesOffline = false; });
      await page.waitForFunction(() => nativeTaskFormReady);
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/offline-draft.zip");
      assert.equal(await page.evaluate(() => nativeCalls.filter(call => call.args?.request?.method === "POST").length), 0);
      await page.locator("#m-link").fill("");
      await page.evaluate(async () => {
        pendingClipboard = ['https://example.test/first']; await fillTaskClipboard();
        pendingClipboard = ['https://example.test/second']; await fillTaskClipboard();
      });
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/second");
      await page.locator("#m-link").fill("https://example.test/edited");
      await page.evaluate(async () => {
        pendingClipboard = ['https://example.test/third']; await fillTaskClipboard();
      });
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/edited");
      await page.evaluate(() => {
        els.mLink.dispatchEvent(new Event('paste', { bubbles: true }));
        els.mLink.value = 'Download: https://mega.nz/file/id%23key https://mega.nz/file/id#key';
        els.mLink.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.waitForFunction(() => els.mLink.value === 'https://mega.nz/file/id#key');
      assert.equal(await page.evaluate(() => nativeCalls.filter(call => call.args?.request?.method === "POST").length), 0);
      assert.equal(await page.title(), "新建下载");
      assert.equal(await page.locator("#modal-cancel-btn").isVisible(), false, "Native forms use the caption close button and retain keyboard dismissal");
      assert.ok((await page.locator("#download-form .modal-header").boundingBox()).height <= 1, "Native forms retain their accessible heading without a second title row");
      assert.equal(await page.locator('#overlay [role="dialog"]').count(), 0);
      assert.equal(await page.locator("#overlay [role=main]").isVisible(), true);
      const layout = await page.evaluate(() => {
        const bounds = (selector) => {
          const element = document.querySelector(selector);
          if (!element && selector !== ".native-titlebar") throw new Error(`Missing layout element: ${selector}`);
          const { x, y, width, height, bottom } = element?.getBoundingClientRect() || { x: 0, y: 0, width: 0, height: 0, bottom: 0 };
          return { x, y, width, height, bottom };
        };
        return { header: bounds(".native-titlebar"), form: bounds("#overlay"), footer: bounds("#overlay .modal-footer"), body: bounds("#overlay .modal-body"), height: innerHeight };
      });
      assert.ok(layout.form.y >= layout.header.bottom, JSON.stringify(layout));
      assert.ok(layout.footer.bottom <= layout.height, JSON.stringify(layout));
      assert.ok(layout.body.height > 80, JSON.stringify(layout));
      if (screenshots) await page.screenshot({ path: path.join(screenshots, `${role}-${colorScheme}.png`) });
      await assertToastPlacement(page);
      const preferencesReads = () => page.evaluate(() => nativeCalls.filter(({ command, args }) => command === "core_request" && args.request.method === "GET").length);
      const beforeInputFocus = await preferencesReads();
      await page.locator("#m-link").fill("https://example.test/draft.zip");
      assert.equal(await preferencesReads(), beforeInputFocus, "input focus never starts native activation reads");
      await page.evaluate(() => {
        nativeTestPreferences.rules = { enabled: true, dropboxMode: "expand", excludedExtensions: [] };
        nativeTestPreferences.modules = { modules: [{ id: "dropbox", name: "Dropbox", installed: true }] };
        window.dispatchEvent(new Event("focus"));
      });
      await page.waitForFunction(() => !nativeTaskPreferences.pending && isModuleInstalled("dropbox"));
      assert.equal(await page.evaluate(() => buildModuleOptions().dropbox.mode), "expand");
      assert.equal(await page.evaluate(() => buildModuleOptions().dropbox.applyFilter), true);
      assert.equal(await page.locator("#m-resolver-options").count(), 0);
      await page.evaluate(() => {
        nativeTestPreferences.modules.modules[0].installed = false;
        window.dispatchEvent(new Event("focus"));
      });
      await page.waitForFunction(() => !nativeTaskPreferences.pending && !isModuleInstalled("dropbox"));
      await page.evaluate(() => {
        nativeTestPreferences.modules.modules[0].installed = true;
        window.dispatchEvent(new Event("focus"));
      });
      await page.waitForFunction(() => !nativeTaskPreferences.pending && isModuleInstalled("dropbox"));
      assert.equal(await page.evaluate(() => buildModuleOptions().dropbox.mode), "expand");
      assert.equal(await page.evaluate(() => buildModuleOptions().dropbox.applyFilter), true);
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/draft.zip");
      await page.evaluate(() => { preferencesOffline = true; window.dispatchEvent(new Event("focus")); });
      await page.waitForFunction(() => document.querySelector("#modal-msg").textContent.includes("自动重试"));
      await page.evaluate(() => { preferencesOffline = false; window.dispatchEvent(new Event("focus")); });
      await page.waitForFunction(() => document.querySelector("#modal-msg").textContent.includes("连接已恢复"));
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/draft.zip");
      if (role === "new-task") {
        const hint = page.locator("#download-drop-hint");
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("truedown:drop-hover", {detail: true})));
        assert.equal(await hint.innerText(), "松开以导入 .torrent 文件");
        if (screenshots) await page.screenshot({path: path.join(screenshots, `torrent-hover-${colorScheme}.png`)});
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("truedown:drop-hover", {detail: false})));
        assert.equal(await hint.innerText(), "一次只能导入一个 .torrent 文件");
        await page.evaluate(() => window.dispatchEvent(new CustomEvent("truedown:drop-hover")));
        assert.equal(await hint.isVisible(), false);
        await page.evaluate(() => {
          const dataTransfer = new DataTransfer();
          dataTransfer.setData("text/uri-list", "https://example.test/drop.zip");
          document.dispatchEvent(new DragEvent("dragenter", {dataTransfer, cancelable: true}));
        });
        assert.equal(await hint.innerText(), "松开以填入下载链接");
        await page.evaluate(() => document.dispatchEvent(new DragEvent("dragleave")));
        assert.equal(await hint.isVisible(), false);
        const chooser = page.waitForEvent("filechooser");
        await page.locator("#choose-torrent-btn").click();
        await (await chooser).setFiles({ name: "native-review.torrent", mimeType: "application/x-bittorrent", buffer: Buffer.from("fixture") });
        assert.equal(await page.locator("#torrent-file-name").textContent(), "native-review.torrent");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.waitForFunction(() => !nativeTaskPreferences.pending);
        assert.equal(await page.locator("#m-torrent-file").evaluate((input) => input.files[0]?.name), "native-review.torrent");
        await page.locator("#clear-torrent-btn").click();
        assert.equal(await page.locator("#m-torrent-file").evaluate((input) => input.files.length), 0);
        assert.equal(await page.locator("#torrent-file-name").textContent(), "未选择文件");
      } else {
        assert.equal(await page.locator("#choose-torrent-btn").isVisible(), false);
      }
      const directoryButton = page.locator('[data-directory-input="m-folder"]');
      await page.locator("#m-folder").fill("C:\\Draft");
      await directoryButton.click();
      assert.equal(await page.locator("#m-folder").inputValue(), "C:\\Draft");
      await page.evaluate(() => { window.directoryChoice = "C:\\Selected"; });
      await directoryButton.click();
      assert.equal(await page.locator("#m-folder").inputValue(), "C:\\Selected");
      await page.evaluate(() => { window.directoryChoice = new Promise((resolve) => { window.resolveDirectory = resolve; }); });
      await directoryButton.click();
      await page.locator("#m-folder").fill("C:\\Newer draft");
      await page.evaluate(() => window.resolveDirectory("C:\\Late choice"));
      await page.waitForFunction(() => document.querySelector('[data-directory-input="m-folder"]').getAttribute("aria-busy") !== "true");
      assert.equal(await page.locator("#m-folder").inputValue(), "C:\\Newer draft");
      assert.equal(await page.locator("#m-folder").evaluate((input) => input === document.activeElement), true);
      await page.locator("#m-name").fill("My name.zip");
      await page.locator("#probe-link-btn").click();
      await page.waitForFunction(() => !document.getElementById("probe-link-result").hidden);
      assert.match(await page.locator("#probe-link-result").textContent(), /<video>下载\.zip.*支持续传/);
      assert.equal(await page.locator("#probe-link-result video").count(), 0, "metadata stays literal");
      await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", {
        key: "truedown-language-v1", newValue: "en",
      })));
      await page.waitForFunction(() => document.querySelector(".native-window-title").textContent === "New download");
      assert.match(await page.locator("#m-link").getAttribute("placeholder"), /Paste text with multiple links/);
      assert.equal(await page.locator("#m-extra").getAttribute("placeholder"), "Leave blank to use the value from the default options panel");
      assert.match(await page.locator("#probe-link-result").textContent(), /Suggested file name: <video>下载\.zip.*supports resuming/);
      await page.evaluate(() => window.TrueDownI18n.setLanguage("zh-CN"));
      assert.match(await page.locator("#m-link").getAttribute("placeholder"), /可粘贴/);
      assert.match(await page.locator("#probe-link-result").textContent(), /支持续传/);
      assert.equal(await page.locator("#m-name").inputValue(), "My name.zip");
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/draft.zip");
      assert.equal(await page.evaluate(() => nativeCalls.some(call => call.args?.request?.path === "/start-headless-download")), false);
      await page.evaluate(() => { window.holdProbe = true; });
      await page.locator("#probe-link-btn").click();
      await page.waitForFunction(() => typeof releaseProbe === "function");
      await page.locator("#m-link").fill("https://example.test/newer.zip");
      await page.evaluate(() => { releaseProbe(); window.holdProbe = false; });
      await page.waitForFunction(() => !linkProbeController);
      assert.equal(await page.locator("#probe-link-result").isVisible(), false, "late probe cannot replace newer draft state");
      await page.locator("#m-link").fill("https://example.test/draft.zip");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => nativeCalls.filter(({ command }) => command === "close_auxiliary").length), 1);
      assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/draft.zip");
      await page.mouse.move(layout.body.x + 100, layout.body.y + 50);
      await page.mouse.wheel(0, 3000);
      await page.waitForFunction(() => {
        const body = document.querySelector("#overlay .modal-body");
        return body.scrollHeight - body.clientHeight - body.scrollTop < 2;
      });
      const advanced = await page.locator("#overlay .advanced-options summary").boundingBox();
      assert.ok(advanced.y >= layout.body.y && advanced.y + advanced.height <= layout.body.y + layout.body.height);
      await page.locator("#overlay .advanced-options summary").click();
      await page.locator(".advanced-options").evaluate(async node => {
        node.getBoundingClientRect();
        await Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished));
      });
      await page.mouse.wheel(0, 3000);
      await page.waitForFunction(() => {
        const body = document.querySelector("#overlay .modal-body");
        return body.scrollHeight - body.clientHeight - body.scrollTop < 2;
      });
      await page.locator("#overlay .advanced-options summary").focus();
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.matches('input, textarea, select, button[role="combobox"]') && Boolean(document.activeElement.closest(".advanced-body"))), true);
      await page.waitForFunction(() => mediaCapabilities.media);
      await page.waitForFunction(() => !document.querySelector('#m-media option[value="hls"]').disabled);
      const media = page.locator("#m-media");
      // Opening during real focus-driven anchor movement correctly dismisses a picker.
      await media.scrollIntoViewIfNeeded();
      await media.focus();
      await media.press("Home");
      await page.locator(".kd-select-list").waitFor({ state: "visible" });
      await media.press("ArrowDown");
      await page.waitForFunction(() => {
        const select = document.getElementById("m-media");
        const active = document.getElementById(select.getAttribute("aria-activedescendant"));
        return active && select.options[Number(active.dataset.index)]?.value === "hls";
      }, null, { timeout: 5000 });
      await media.press("Enter");
      assert.equal(await media.inputValue(), "hls");
      assert.equal(await page.locator("#media-options").isVisible(), true);
      await page.locator("#m-media-time").fill("30");
      await page.locator("#submit-task-btn").click();
      await page.waitForFunction(() => nativeCalls.some(({ command }) => command === "finish_task_window"));
      const mediaRequest = await page.evaluate(() => JSON.parse(nativeCalls.find(call => call.args?.request?.path === "/start-headless-download").args.request.body).opts.media);
      assert.deepEqual(mediaRequest, { protocol: "hls", format: "mp4", recordTime: 30 });
      await page.locator("#m-media").focus(); await page.keyboard.press("Home"); await page.keyboard.press("Enter");
      assert.equal(await page.locator("#m-link").inputValue(), "");
      assert.equal(await page.evaluate(() => nativeCalls.some(({ command, args }) => command === "core_request" && args.request.path.startsWith("/tasks") && args.request.path !== "/tasks/probe")), false);
      if (role === "new-task") {
        const dropTorrent = () => page.evaluate(() => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File(["de"], "dropped.torrent", { type: "application/x-bittorrent" }));
          document.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
        });
        await page.locator("#m-link").fill("https://example.test/retained.zip");
        await dropTorrent();
          await page.waitForFunction(() => typeof window.answerConfirmation === "function");
          assert.equal(await page.locator("#dialog-overlay").getAttribute("aria-hidden"), "true");
        const closesBeforeCancel = await page.evaluate(() => nativeCalls.filter(call => call.command === "close_auxiliary").length);
          await page.evaluate(() => { window.answerConfirmation(false); window.answerConfirmation = null; });
        await page.waitForFunction(() => !applyingDrop);
        assert.equal(await page.locator("#overlay").evaluate(element => element.inert), false);
        assert.equal(await page.evaluate(() => nativeCalls.filter(call => call.command === "close_auxiliary").length), closesBeforeCancel);
        assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/retained.zip");
        await dropTorrent();
          await page.waitForFunction(() => typeof window.answerConfirmation === "function");
          await page.evaluate(() => { window.answerConfirmation(true); window.answerConfirmation = null; });
        await page.waitForFunction(() => !applyingDrop);
        assert.equal(await page.locator("#torrent-file-name").textContent(), "dropped.torrent");
        assert.equal(await page.locator("#m-link").inputValue(), "");
        assert.equal(await page.locator("#m-folder").inputValue(), "C:\\Newer draft");
        await page.locator("#clear-torrent-btn").click();
        await page.evaluate(() => {
          window.pendingDroppedTorrent = { name: "native-drop.TORRENT", base64: "ZGU=", links: "" };
          drainNativeDrop();
        });
        await page.waitForFunction(() => document.getElementById("m-torrent-file").files[0]?.name === "native-drop.TORRENT");
        assert.equal(await page.locator("#m-torrent-file").evaluate(async (input) => input.files[0].text()), "de");
        await page.evaluate(() => {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File(["not a torrent"], "invalid.txt"));
          document.dispatchEvent(new DragEvent("drop", { dataTransfer, cancelable: true }));
        });
        assert.equal(await page.locator("#torrent-file-name").textContent(), "native-drop.TORRENT");
        await page.locator("#clear-torrent-btn").click();
        await page.evaluate(() => {
          const dataTransfer = new DataTransfer();
          dataTransfer.setData("text/uri-list", "# a link\nhttps://example.test/drop.zip\nhttps://example.test/drop.zip");
          document.dispatchEvent(new DragEvent("drop", { dataTransfer, cancelable: true }));
        });
        await page.waitForFunction(() => !applyingDrop);
        assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/drop.zip");
        assert.equal(await page.evaluate(() => {
          const input = document.getElementById("m-link"), dataTransfer = new DataTransfer();
          dataTransfer.setData("text/plain", "https://example.test/internal.zip");
          const allowed = input.dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true, cancelable: true }));
          document.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
          input.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
          return allowed;
        }), true, "input text dragging keeps native editing behavior");
        assert.equal(await page.locator("#m-link").inputValue(), "https://example.test/drop.zip", "internal text drags cannot replace the download draft");
        const resumed = await page.evaluate(() => {
          const transfer = new DataTransfer();
          transfer.setData("text/uri-list", "https://example.test/new.zip");
          const hover = () => document.dispatchEvent(new DragEvent("dragover", { dataTransfer: transfer, cancelable: true }));
          hover();
          const hint = document.getElementById("download-drop-hint");
          const before = hint.dataset.dropKind;
          window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
          const cleared = hint.hidden;
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
          hover();
          const after = hint.dataset.dropKind;
          document.dispatchEvent(new DragEvent("dragend"));
          return [before, cleared, after, dropDisposed];
        });
        assert.deepEqual(resumed, ["link", true, "link", false], "external drop feedback resumes with a cached document");
      }
      if (colorScheme === "light") {
        const confirmation = await context.newPage();
        await confirmation.addInitScript(() => localStorage.setItem("truedown-language-v1", "en"));
        await confirmation.route("**/i18n.js", async route => route.fulfill({
          contentType: "text/javascript",
          body: await fs.readFile(new URL("i18n.js", assets)),
        }));
        await confirmation.goto(`${origin}/confirmation.html`);
        await confirmation.getByRole("alert").filter({ hasText: "Unable to open the confirmation window" }).waitFor();
        await confirmation.close();
      }
      assert.deepEqual(errors, []);
      console.log(`${role} ${colorScheme}: DPI=200% frame/form boundaries, wheel, keyboard, file/directory selection, live defaults/modules, draft hide, submission OK`);
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
