import assert from "node:assert/strict";
import { dashboardSource } from "./helpers/truedownSource.mjs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const read = async (relativePath) => (
  await readFile(new URL(`../${relativePath}`, import.meta.url), "utf8")
).replace(/\r\n?/g, "\n");

const trueDownBaseline = await read("truedown/web/ui-baseline.css");

const [
  popupHtml,
  popupSource,
  settingsHtml,
  popupCss,
  settingsCss,
  sharedCss,
  sharedComponentsSource,
  sharedUiSource,
  settingsSource,
  englishMessagesSource,
  chineseMessagesSource,
  contentCss,
  contentUiSource,
  helpersSource,
  manifestSource,
  actionsSource,
  pawActionsSource,
  coomerFansActionsSource,
  cumstActionsSource,
  contentDownloadSource,
  flagSource,
  trueDownHtml,
  trueDownCss,
  trueDownComponentsSource,
  trueDownApp,
  kdownloaderLogo,
  trueDownLogo,
] = await Promise.all([
  read("popup/popup.html"),
  read("popup/popup.js"),
  read("settings.html"),
  read("popup/popup.css"),
  read("settings.css"),
  read("shared/ui.css"),
  read("shared/components.js"),
  read("shared/ui.js"),
  read("settings.js"),
  read("_locales/en/messages.json"),
  read("_locales/zh_CN/messages.json"),
  read("content.css"),
  read("content/ui.js"),
  read("content/helpers.js"),
  read("manifest.json"),
  read("content/actions.js"),
  read("content/paw_actions.js"),
  read("content/coomerfans_actions.js"),
  read("content/cumst_actions.js"),
  read("content/download.js"),
  read("content/flag/index.js"),
  read("truedown/web/index.html"),
  read("truedown/web/styles.css"),
  read("truedown/web/components.js"),
  Promise.resolve(dashboardSource),
  read("icons/kdownloader-logo.svg"),
  read("truedown/web/truedown-logo.svg"),
]);

test("extension pages use one component and icon layer", () => {
  assert.match(popupHtml, /\.\.\/shared\/ui\.css/);
  assert.match(popupHtml, /<script src="bootstrap\.js"><\/script>/);
  assert.match(popupSource, /import "\.\.\/shared\/components\.js";\s*import "\.\.\/shared\/ui\.js";/);
  assert.match(settingsHtml, /shared\/ui\.css/);
  assert.match(settingsHtml, /shared\/components\.js/);
  assert.match(settingsHtml, /shared\/ui\.js/);
  assert.doesNotMatch(popupHtml, /<symbol\b/);
  assert.doesNotMatch(settingsHtml, /<symbol\b/);

  for (const html of [popupHtml, settingsHtml]) {
    assert.match(html, /class="kd-panel/);
    assert.match(html, /class="kd-button/);
    assert.match(html, /shared\/icons\.svg#icon-/);
  }
  for (const pageCss of [popupCss, settingsCss]) {
    assert.doesNotMatch(pageCss, /:root\s*\{/);
    assert.doesNotMatch(pageCss, /@keyframes\b/);
  }
  assert.match(sharedCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(settingsHtml, /class="settings-logo" src="icons\/kdownloader-logo\.svg"/);
  assert.match(kdownloaderLogo, /viewBox="0 0 1024 1024"/);
  assert.match(kdownloaderLogo, /<linearGradient\b/);
  assert.doesNotMatch(kdownloaderLogo, /<image\b/);
});

test("TrueDown branding stays standalone and uses the production SVG mark", () => {
  assert.match(trueDownHtml, /rel="icon" href="\/truedown-logo\.svg"/);
  assert.match(trueDownHtml, /class="brand-mark"[\s\S]*src="\/truedown-logo\.svg"/);
  assert.match(trueDownLogo, /viewBox="0 0 1024 1024"/);
  assert.match(trueDownLogo, /<linearGradient\b/);
  assert.doesNotMatch(trueDownLogo, /<image\b/);

  for (const source of [trueDownHtml, trueDownCss, trueDownApp]) {
    assert.doesNotMatch(source, /KDownloader/i);
  }
});

test("injected UI is scoped and site scripts reuse shared renderers", () => {
  assert.match(contentCss, /Host-page layout only/);
  assert.match(contentCss, /kd-ui-action/);
  assert.doesNotMatch(contentCss, /background:|border:|color:/);
  assert.match(sharedComponentsSource, /attachShadow\(\{ mode: "open", delegatesFocus: true \}\)/);
  assert.match(sharedComponentsSource, /adoptedStyleSheets/);
  assert.match(sharedComponentsSource, /kd-ui-action/);
  assert.match(sharedComponentsSource, /kd-ui-links-dialog/);
  assert.match(sharedComponentsSource, /function createActionElement\(ownerDocument = document\)/);
  assert.match(sharedComponentsSource, /function ensureActionElement\(element\)/);
  assert.match(sharedComponentsSource, /function initializeManualActionElement\(element\)/);
  assert.match(sharedComponentsSource, /function createLinksDialogElement\(ownerDocument = document\)/);
  assert.match(sharedComponentsSource, /function ensureLinksDialogElement\(element\)/);
  assert.match(sharedComponentsSource, /function initializeLinksDialogElement\(element\)/);
  assert.match(
    sharedComponentsSource,
    /element\.shadowRoot\?\.querySelector\("button"\)\s*\|\| initializeManualActionElement\(element\)/
  );
  assert.doesNotMatch(sharedComponentsSource, /failed to initialize/);
  assert.match(sharedComponentsSource, /style\[data-kd-action-fallback\]/);
  assert.match(
    sharedComponentsSource,
    /background:\s*var\(--kd-content-surface\);\s*background:\s*color-mix\(/
  );
  assert.match(sharedComponentsSource, /@media \(prefers-reduced-motion: reduce\)/);
  assert.doesNotMatch(contentCss, /@keyframes\s+(?:spin|fadeIn)\b/);
  assert.doesNotMatch(contentCss, /transition:\s*all\b/);
  assert.match(
    contentCss,
    /kd-ui-action\[variant="creator"\][\s\S]*?position:\s*absolute\s*!important;[\s\S]*?right:\s*8px\s*!important;[\s\S]*?bottom:\s*8px\s*!important;[\s\S]*?pointer-events:\s*auto\s*!important;[\s\S]*?cursor:\s*pointer\s*!important;/
  );
  assert.match(contentCss, /\.kd-overlay-container\s*\{[^}]*isolation:\s*isolate\s*!important;/s);
  assert.match(
    contentCss,
    /kd-ui-action\s*\{[^}]*pointer-events:\s*auto\s*!important;[^}]*cursor:\s*pointer\s*!important;/s
  );
  assert.match(sharedComponentsSource, /const expectedCursor = status === "SCANNING"/);
  const progressHostRule = contentCss.match(/[^{}]+\{[^{}]*cursor:\s*progress\s*!important;[^{}]*\}/)?.[0];
  assert.ok(progressHostRule);
  for (const state of ['data-status="SCANNING"', 'data-status="SENDING"', 'aria-busy="true"']) {
    assert.ok(progressHostRule.includes(`kd-ui-action[${state}][disabled]`));
  }
  assert.ok(contentCss.indexOf(progressHostRule) > contentCss.indexOf('kd-ui-action[variant="flag"][disabled]'));
  assert.match(contentUiSource, /KDComponents\.createLinksDialogElement\(\)/);
  assert.match(contentUiSource, /if \(!dialog\.isConnected\) \{\s*dialog\.close\(\);\s*finish\(\);/);
  assert.doesNotMatch(contentUiSource, /document\.createElement\(KDComponents\.LINKS_DIALOG_TAG\)/);
  assert.match(contentUiSource, /getComputedStyle\(element\)\.position/);
  assert.match(contentUiSource, /function releasePositionContext\(element\)/);
  assert.match(contentUiSource, /function removeKdElements\(selector\)/);
  assert.match(
    contentUiSource,
    /function ensureCreatorDownloadButton\([\s\S]{0,320}ensurePositionContext\(container\);[\s\S]{0,160}container\.appendChild\(button\)/
  );
  assert.match(contentUiSource, /if \(options\.decorateContainer\)[^\n]+\n\s*if \(isActiveDownloadButton\(button\)\) continue;/);
  assert.match(helpersSource, /btn\.remove\(\);\s*if \(typeof releasePositionContext/);
  assert.doesNotMatch(contentUiSource, /document\.createElement\(KD_ACTION_TAG\)/);
  assert.match(flagSource, /KDComponents\.createActionElement\(\)/);

  const siteSources = [actionsSource, pawActionsSource, coomerFansActionsSource, cumstActionsSource];
  assert.match(contentDownloadSource, /function bindVisiblePageFetch\([^]*?ensurePageFetchButton\(actions\)/);
  for (const source of siteSources) {
    assert.match(source, /renderPostDownloadButton/);
    assert.match(source, /renderCreatorDownloadButtons/);
    if (source === cumstActionsSource || source === coomerFansActionsSource) {
      assert.match(source, /bindVisiblePageFetch\(/);
    } else {
      assert.match(source, /ensurePageFetchButton\(/);
    }
    assert.match(source, /removeKdElements/);
    assert.doesNotMatch(source, /_button_[a-f0-9]+/i);
    assert.doesNotMatch(source, /\.style\.(?:margin|padding|position|transform)/);
  }
  assert.doesNotMatch(flagSource, /\.style\.|cssText/);
});

test("settings segmented controls can shrink without horizontal overflow", () => {
  assert.match(sharedCss, /\.kd-segmented\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
  assert.match(sharedCss, /\.kd-segment\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(settingsCss, /\.settings-grid\s*\{[^}]*min-width:\s*0;/s);
  assert.match(settingsCss, /\.kd-panel\s*\{[^}]*min-width:\s*0;/s);
});

test("favorites injection preserves shared script order and styles", () => {
  const manifest = JSON.parse(manifestSource);
  const entry = manifest.content_scripts.find((item) =>
    item.matches.some((pattern) => pattern.includes("favorites/artists"))
  );
  assert.deepEqual(entry.js, [
    "content/helpers.js",
    "shared/i18n.js",
    "shared/components.js",
    "content/ui.js",
    "content/router.js",
    "content/flag/index.js",
  ]);
  assert.deepEqual(entry.css, ["content.css"]);
});

test("shared busy state restores the prior button state", async () => {
  const runtime = {
    lastError: null,
    sendMessage(message, callback) {
      callback({ success: true, echo: message.action });
    },
  };
  const context = vm.createContext({
    chrome: { runtime },
    clearTimeout,
    console,
    document: {},
    requestAnimationFrame: (callback) => callback(),
    setTimeout,
  });
  vm.runInContext(sharedComponentsSource, context);
  vm.runInContext(sharedUiSource, context);

  const response = await context.KDUI.sendMessage({ action: "ping" }, 50, { retries: 0 });
  assert.equal(response.echo, "ping");

  const attributes = new Map();
  const button = {
    disabled: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    setAttribute: (name, value) => attributes.set(name, value),
  };
  await context.KDUI.withBusyButton(button, async () => {
    assert.equal(button.disabled, true);
    assert.equal(attributes.get("aria-busy"), "true");
  });
  assert.equal(button.disabled, false);
  assert.equal(attributes.has("aria-busy"), false);
});

test("Watch exports use a bounded compact format that the importer can accept", () => {
  assert.match(settingsSource, /const MAX_WATCH_STORAGE_BYTES = 4 \* 1024 \* 1024/);
  assert.match(
    settingsSource,
    /const MAX_WATCH_IMPORT_FILE_BYTES = MAX_WATCH_STORAGE_BYTES \+ 1024/
  );
  const exportFunction = settingsSource.match(
    /async function exportWatchList\(\) \{[\s\S]*?\n\}/
  )?.[0];
  const importFunction = settingsSource.match(
    /async function importWatchList\(file\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(exportFunction);
  assert.ok(importFunction);
  assert.match(exportFunction, /new Blob\(\[JSON\.stringify\(data\)\]/);
  assert.doesNotMatch(exportFunction, /JSON\.stringify\(data, null, 2\)/);
  assert.match(exportFunction, /blob\.size > MAX_WATCH_IMPORT_FILE_BYTES/);
  assert.match(importFunction, /file\.size > MAX_WATCH_IMPORT_FILE_BYTES/);
});

test("site actions keep a single decorative vector when their labels and states change", () => {
  const doc = {
    createElementNS(_, name) { return this.createElement(name); },
    createElement(name) {
      return {
        name, ownerDocument: this, children: [], attrs: {},
        setAttribute(key, value) { this.attrs[key] = value; },
        appendChild(el) { this.children.push(el); },
        append(...nodes) { this.children.push(...nodes); },
        attachShadow() { return doc.createElement("shadow"); },
      };
    },
  };
  const source = sharedComponentsSource.match(/function attachActionContent\(control\) \{[\s\S]*?\n  \}/)[0];
  const attach = vm.runInNewContext(`(${source})`);
  const control = doc.createElement("button");
  const label = attach(control);
  label.textContent = "Download";
  label.textContent = "1/2";
  const [icon, text] = control.children;
  assert.equal(text, label);
  assert.equal(icon.name, "svg");
  assert.equal(icon.attrs["aria-hidden"], "true");
  assert.equal(icon.attrs.focusable, "false");
  assert.equal(icon.children.length, 1);
  assert.equal(icon.children[0].name, "path");
  for (const status of ["PARTIAL", "SUCCESS", "ERROR"]) {
    assert.ok(sharedComponentsSource.includes(`:host([data-status="${status}"]) path { d: path(`));
  }
  assert.match(sharedComponentsSource, /\[data-flag="true"\]\) \.action-icon \{[^}]*fill: currentColor/);
  assert.doesNotMatch(contentUiSource, /status\.icon/);
});

test("sync progress uses committed Relay counts, unknown pull totals and Gist steps", () => {
  const context = vm.createContext({
    document: {}, KDI18n: { get: (key, args = []) => [key, ...args].join(" ") },
  });
  vm.runInContext(sharedComponentsSource, context);
  vm.runInContext(sharedUiSource, context);
  const track = {
    setAttribute(key, value) { this[key] = value; },
    removeAttribute(key) { delete this[key]; },
  };
  const label = {}, fill = { style: {} };
  const root = {
    classList: { add() {}, remove() {} },
    setAttribute(key, value) { this[key] = value; },
    querySelector: selector => ({
      ".kd-progress-track": track, ".kd-progress-fill": fill, "[role=status]": label,
    })[selector],
  };
  const render = context.KDUI.createSyncProgress(root);
  render({ enabled: true, sent: 256, received: 4, remaining: 254, pending: 2 });
  assert.equal(fill.style.width, "50%");
  assert.equal(track["aria-valuenow"], "50");
  assert.equal(label.textContent, "syncSending 256 512 4");
  render({ enabled: true, seeded: true, more: true, received: 10 });
  assert.equal(track["aria-valuenow"], undefined);
  assert.equal(label.textContent, "syncPulling 10");
  render({ enabled: true, error: "auth", more: true });
  assert.equal(root["aria-hidden"], "true");
  render({ enabled: true, error: "network", running: true, pending: 1 });
  assert.equal(root["aria-hidden"], "false");
  assert.equal(label.textContent, "syncSending 0 1 0");
  render({ gistStage: "upload" });
  assert.equal(root["aria-hidden"], "false");
  assert.match(label.textContent, /2\/3.*syncUpload/);
  render({ enabled: false });
  assert.equal(root["aria-hidden"], "true");
});

test("shared busy state remains active until overlapping tasks both settle", async () => {
  const context = vm.createContext({
    chrome: { runtime: { lastError: null, sendMessage() {} } },
    clearTimeout,
    console,
    document: {},
    requestAnimationFrame: (callback) => callback(),
    setTimeout,
  });
  vm.runInContext(sharedComponentsSource, context);
  vm.runInContext(sharedUiSource, context);

  const attributes = new Map();
  const button = {
    disabled: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    setAttribute: (name, value) => attributes.set(name, value),
  };
  let resolveFirst;
  let resolveSecond;
  const first = context.KDUI.withBusyButton(button, () => new Promise((resolve) => { resolveFirst = resolve; }));
  const second = context.KDUI.withBusyButton(button, () => new Promise((resolve) => { resolveSecond = resolve; }));

  resolveFirst();
  await first;
  assert.equal(button.disabled, true);
  assert.equal(attributes.get("aria-busy"), "true");

  resolveSecond();
  await second;
  assert.equal(button.disabled, false);
  assert.equal(attributes.has("aria-busy"), false);
});

test("busy controls preserve accessible names and report the actual disabled state", async () => {
  const context = vm.createContext({ document: {} });
  vm.runInContext(sharedComponentsSource, context);
  const attributes = new Map([["aria-label", "Refresh"], ["aria-disabled", "false"]]);
  const button = {
    disabled: false,
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    setAttribute: (name, value) => attributes.set(name, value),
  };
  await context.KDComponents.withBusyButton(button, async () => {
    assert.equal(attributes.get("aria-disabled"), "true");
  });
  assert.equal(attributes.get("aria-disabled"), "false");

  context.KDComponents.setBusyState(button, true, { busyLabel: "Refreshing" });
  context.KDComponents.setBusyState(button, true, { busyLabel: "Still refreshing" });
  assert.equal(attributes.get("aria-label"), "Still refreshing");
  context.KDComponents.setBusyState(button, false, { manageDisabled: false });
  assert.equal(button.disabled, true);
  assert.equal(attributes.get("aria-disabled"), "true");
  assert.equal(attributes.get("aria-label"), "Refresh");
  context.KDComponents.setBusyState(button, false);
  assert.equal(attributes.get("aria-disabled"), "false");
});

test("native action hosts mirror busy state for host CSS while retaining the inner control state", () => {
  class NativeElement {
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
  }
  const registry = new Map();
  const context = vm.createContext({
    HTMLElement: NativeElement,
    document: {},
    customElements: { get: (name) => registry.get(name), define: (name, constructor) => registry.set(name, constructor) },
  });
  vm.runInContext(sharedComponentsSource, context);
  const action = Object.create(registry.get("kd-ui-action").prototype);
  action.attributes = new Map();
  action.control = new NativeElement();
  action.control.attributes = new Map();
  context.KDComponents.setBusyState(action, true, { manageDisabled: false });
  assert.equal(NativeElement.prototype.getAttribute.call(action, "aria-busy"), "true");
  assert.equal(action.control.getAttribute("aria-busy"), "true");
  context.KDComponents.setBusyState(action, false, { manageDisabled: false });
  assert.equal(NativeElement.prototype.getAttribute.call(action, "aria-busy"), null);
  assert.equal(action.control.getAttribute("aria-busy"), null);
});

test("confirmation dialogs cancel safely, render text, and restore the invoking control", async () => {
  let activeElement;
  const frames = [];
  class Element {
    constructor(tagName) {
      this.tagName = tagName;
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.isConnected = false;
    }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); child.isConnected = true; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    removeEventListener(name) { this.listeners.delete(name); }
    dispatch(name, event = {}) { this.listeners.get(name)?.(event); }
    getBoundingClientRect() { return { left: 20, right: 300, top: 20, bottom: 200 }; }
    focus() { activeElement = this; }
    remove() { this.isConnected = false; }
    showModal() { this.open = true; }
    getRootNode() { return ownerDocument; }
    querySelectorAll() { return this.children.flatMap(child => child.tagName === "button" ? [child] : child.querySelectorAll()); }
    get tabIndex() { return this.tagName === "button" ? 0 : -1; }
    matches() { return !!this.disabled; }
    closest() { return null; }
    getClientRects() { return [1]; }
    checkVisibility() { return true; }
    close(value) { this.returnValue = value; this.open = false; this.dispatch("close"); }
  }
  const opener = new Element("button");
  opener.isConnected = true;
  activeElement = opener;
  const body = new Element("body");
  const ownerDocument = new Element("document");
  ownerDocument.body = body;
  ownerDocument.createElement = (tag) => new Element(tag);
  Object.defineProperty(ownerDocument, "activeElement", { get: () => activeElement });
  const context = vm.createContext({
    document: ownerDocument,
    requestAnimationFrame: (callback) => frames.push(callback),
  });
  vm.runInContext(sharedComponentsSource, context);
  const show = () => context.KDComponents.confirmAction({
    title: "Delete history", message: "<script>literal text</script>",
    confirmLabel: "Delete", cancelLabel: "Cancel", danger: true,
  });
  for (const outcome of ["escape", "backdrop", "cancel", "confirm"]) {
    const result = show();
    const dialog = body.children.at(-1);
    const [heading, description, actions] = dialog.children;
    assert.equal(dialog.open, true);
    assert.equal(description.textContent, "<script>literal text</script>");
    assert.equal(dialog.attributes.get("aria-labelledby"), heading.id);
    assert.equal(activeElement, actions.children[0]);
    const tab = (shiftKey) => {
      let prevented = false;
      ownerDocument.dispatch("keydown", { key: "Tab", shiftKey, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
    };
    tab(true);
    assert.equal(activeElement, actions.children[1]);
    tab(false);
    assert.equal(activeElement, actions.children[0]);
    activeElement = body;
    tab(true);
    assert.equal(activeElement, actions.children[1]);
    activeElement = body;
    tab(false);
    assert.equal(activeElement, actions.children[0]);
    if (outcome === "escape") {
      let prevented = false;
      dialog.dispatch("cancel", { preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
    } else if (outcome === "backdrop") {
      dialog.dispatch("click", { target: dialog, clientX: 0, clientY: 0 });
    } else {
      actions.children[outcome === "confirm" ? 1 : 0].dispatch("click");
    }
    assert.equal(await result, outcome === "confirm");
    assert.equal(dialog.isConnected, false);
    assert.equal(ownerDocument.listeners.has("keydown"), false);
    frames.shift()();
    assert.equal(activeElement, opener);
  }
});

test("shared messaging never retries an ambiguous timeout", async () => {
  let sendCount = 0;
  const context = vm.createContext({
    chrome: {
      runtime: {
        lastError: null,
        sendMessage() { sendCount += 1; },
      },
    },
    clearTimeout,
    console,
    document: {},
    requestAnimationFrame: (callback) => callback(),
    setTimeout,
  });
  vm.runInContext(sharedComponentsSource, context);
  vm.runInContext(sharedUiSource, context);

  await assert.rejects(
    context.KDUI.sendMessage({ action: "mutating.action" }, 5, { retries: 3, retryDelay: 0 }),
    /timed out/i
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sendCount, 1);
});

test("settings validates backend API Keys as 32 to 256 printable ASCII characters", () => {
  const declaration = settingsSource.match(/function backendApiKeyValue\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(declaration, "backendApiKeyValue should remain a focused validator");
  const input = { value: "" };
  const context = vm.createContext({
    input,
    $: () => input,
    t: (_key, _substitutions, fallback) => fallback,
  });
  vm.runInContext(`${declaration}\nglobalThis.backendApiKeyValue = backendApiKeyValue;`, context);
  const validate = (value) => {
    input.value = value;
    return context.backendApiKeyValue();
  };

  assert.equal(validate(""), "");
  assert.equal(validate(`  ${"a".repeat(32)}  `), "a".repeat(32));
  assert.equal(validate(`${"a".repeat(16)} ${"b".repeat(15)}`), `${"a".repeat(16)} ${"b".repeat(15)}`);
  assert.equal(validate("~".repeat(256)), "~".repeat(256));
  assert.throws(() => validate("a".repeat(31)), /32 to 256 printable ASCII characters/);
  assert.throws(() => validate("a".repeat(257)), /32 to 256 printable ASCII characters/);
  assert.throws(() => validate("a".repeat(31) + "界"), /32 to 256 printable ASCII characters/);
  for (const control of ["\0", "\t", "\n", "\x1f", "\x7f"]) {
    assert.throws(
      () => validate(`${"a".repeat(16)}${control}${"b".repeat(16)}`),
      /32 to 256 printable ASCII characters/
    );
  }

  assert.match(JSON.parse(englishMessagesSource).backendApiKeyInvalid.message, /printable ASCII/);
  assert.match(JSON.parse(chineseMessagesSource).backendApiKeyInvalid.message, /可打印 ASCII/);
});

test("settings validates every token used in a Fetch header", () => {
  const declaration = settingsSource.match(/function headerSecretValue\(id\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(declaration, "headerSecretValue should remain a focused validator");
  const input = { value: "" };
  const context = vm.createContext({
    input,
    $: () => input,
    t: (_key, _substitutions, fallback) => fallback,
  });
  vm.runInContext(`${declaration}\nglobalThis.headerSecretValue = headerSecretValue;`, context);
  const validate = (value) => {
    input.value = value;
    return context.headerSecretValue("token");
  };

  assert.equal(validate(""), "");
  assert.equal(validate("  token with space  "), "token with space");
  assert.equal(validate("~".repeat(4096)).length, 4096);
  assert.throws(() => validate("~".repeat(4097)), /4096 printable ASCII/);
  assert.throws(() => validate("令牌"), /4096 printable ASCII/);
  assert.throws(() => validate("line\nbreak"), /4096 printable ASCII/);
  assert.match(JSON.parse(englishMessagesSource).headerSecretInvalid.message, /4096 printable ASCII/);
  assert.match(JSON.parse(chineseMessagesSource).headerSecretInvalid.message, /4096 个可打印 ASCII/);
});

test("extension icon-only controls expose localized accessible names", () => {
  for (const id of ["watch-check", "creators-update-coomer", "creators-update-kemono"]) {
    assert.match(
      settingsHtml,
      new RegExp(`<button[^>]+id="${id}"[^>]+aria-label="[^"]+"[^>]+data-i18n-aria-label=`)
    );
  }
  assert.match(popupHtml, /id="creator-url"[^>]+data-i18n-aria-label=/);
  assert.match(popupHtml, /id="global-progress-track"[^>]+aria-labelledby="global-progress-label"/);
});

function kdTokens(css) {
  return [...css.matchAll(/^\s*(--kd-[\w-]+):\s*([^;]+);/gm)].map((match) => [
    match[1],
    match[2].trim(),
  ]);
}

test("extension themes follow the effective TrueDown visual baseline", () => {
  const themes = (css) => {
    const [dark, light = ""] = css.split("@media (prefers-color-scheme: light)");
    const base = Object.fromEntries(kdTokens(dark));
    return [base, { ...base, ...Object.fromEntries(kdTokens(light)) }];
  };
  const extension = themes(sharedCss);
  const desktop = themes(trueDownCss);
  const baseline = themes(trueDownBaseline);
  for (let theme = 0; theme < 2; theme++) {
    const effective = { ...desktop[theme], ...baseline[theme] };
    for (const [name, value] of Object.entries(extension[theme])) {
      if (name === "--kd-font-family") continue;
      assert.equal(value, effective[name], `${theme ? "light" : "dark"} ${name}`);
    }
  }
});

test("every light-DOM design token referenced by shared controls is defined", () => {
  for (const css of [sharedCss, trueDownCss + "\n" + trueDownBaseline]) {
    const defined = new Set(kdTokens(css).map(([name]) => name));
    for (const [, name] of css.matchAll(/var\((--kd-[\w-]+)/g)) {
      assert.ok(defined.has(name), `missing token ${name}`);
    }
  }
});

test("injected status and link text remains legible in both system themes", () => {
  const luminance = (hex) => hex.replace(/^#/, "").match(/../g)
    .map((part) => parseInt(part, 16) / 255)
    .map((part) => part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (foreground, background) => {
    const first = luminance(foreground);
    const second = luminance(background);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  for (const styleName of ["CONTENT_COMPONENT_STYLES", "LINKS_DIALOG_STYLES"]) {
    const css = sharedComponentsSource.match(new RegExp(`const ${styleName} = String.raw\u0060([\\s\\S]*?)\u0060;`))[1];
    const [dark, light] = css.split("@media (prefers-color-scheme: light)");
    const extract = (source) => Object.fromEntries([...source.matchAll(/--kd-content-([\w-]+):\s*(#[\da-f]{6});/g)].map((match) => [match[1], match[2]]));
    const darkTokens = extract(dark);
    for (const tokens of [darkTokens, { ...darkTokens, ...extract(light) }]) {
      const pairs = styleName === "LINKS_DIALOG_STYLES"
        ? [["link", "surface"], ["link", "surface-raised"]]
        : [["success-text", "surface"], ["error-text", "surface"], ["warning-text", "warning"], ["warning-text", "warning-hover"], ["accent-text", "success"], ["accent-text", "success-hover"], ["accent-text", "error"], ["accent-text", "error-hover"]];
      for (const [foreground, background] of pairs) {
        assert.ok(contrast(tokens[foreground], tokens[background]) >= 4.5, `${styleName}: ${foreground} on ${background}`);
      }
    }
  }
});

test("the shared brand palette is anchored to #487A7A", () => {
  for (const css of [sharedCss, trueDownCss]) {
    assert.equal((css.match(/--kd-accent:\s*#487a7a;/gi) ?? []).length, 2);
  }
  assert.equal((sharedComponentsSource.match(/--kd-content-accent:\s*#487a7a;/gi) ?? []).length, 2);
  assert.match(kdownloaderLogo, /stop-color="#487a7a"/i);
  assert.match(trueDownLogo, /stop-color="#487a7a"/i);
});

test("TrueDown markup uses a consistent component vocabulary", () => {
  assert.match(trueDownHtml, /class="kd-panel task-panel"/);
  assert.match(trueDownHtml, /class="kd-button primary"/);
  assert.match(trueDownHtml, /class="kd-button secondary"/);
  assert.match(trueDownHtml, /class="kd-icon-button"/);
  assert.match(trueDownHtml, /class="kd-toast"/);
  assert.doesNotMatch(trueDownHtml, /class="(?:button|panel|icon-button|toast)(?:\s|\")/);
});

test("TrueDown consumes the generated canonical component runtime", () => {
  assert.equal(trueDownComponentsSource, sharedComponentsSource);
  assert.match(
    trueDownHtml,
    /<script src="\/components\.js" defer><\/script>[\s\S]*<script src="\/app\.js" defer><\/script>/
  );
  assert.match(trueDownApp, /KDComponents\.createToast/);
  assert.match(trueDownApp, /KDComponents\.prepareDecorativeIcons/);
  assert.match(trueDownApp, /KDComponents\.setBusyState/);
  assert.doesNotMatch(
    trueDownApp.replace(/^.*els\.(?:tasksContainer|downloadForm)\.(?:setAttribute|removeAttribute)\("aria-busy".*$/gm, ""),
    /(?:setAttribute|removeAttribute|toggleAttribute)\("aria-busy"/
  );
});

test("TrueDown bounds task rendering and exposes accessible batch controls", () => {
  assert.match(trueDownHtml, /id="task-filter"/);
  assert.match(trueDownHtml, /id="task-search"[^>]+type="search"/);
  assert.match(trueDownHtml, /id="batch-pause-btn"/);
  assert.match(trueDownHtml, /id="batch-resume-btn"/);
  assert.match(trueDownHtml, /id="batch-remove-btn"/);
  assert.match(trueDownHtml, /id="pause-queue-btn"/);
  assert.match(trueDownHtml, /id="resume-queue-btn"/);
  assert.match(trueDownHtml, /id="open-downloads-btn"/);
  assert.match(trueDownHtml, /id="cfg-task-concurrency"[^>]+placeholder="3"/);
  assert.match(trueDownHtml, /id="cfg-dropbox-mode"/);
  assert.doesNotMatch(trueDownHtml, /id="m-dropbox-mode"/);
  assert.doesNotMatch(trueDownHtml, /id="m-dropbox-filter"/);
	assert.match(trueDownHtml, /id="module-list"/);
	assert.doesNotMatch(trueDownHtml, /id="m-google-drive-option"/);
  assert.match(trueDownHtml, /id="auto-update-truedown"/);
  assert.match(trueDownHtml, /id="install-next-engine-btn"/);
  assert.match(trueDownHtml, /id="select-stable-engine-btn"/);
  assert.match(trueDownHtml, /id="select-next-engine-btn"/);
  assert.match(trueDownHtml, /id="application-log-output"[^>]+tabindex="0"/);
  assert.doesNotMatch(trueDownHtml, /id="exit-truedown-btn"/);
  assert.doesNotMatch(trueDownHtml, /id="exit-from-settings-btn"/);
  assert.match(trueDownApp, /truedown: "\/system\/update\/check\?background=true"/);
  assert.match(trueDownApp, /"next-engine": "\/system\/engine\/next\?background=true"/);
  assert.match(trueDownApp, /requestUpdateOperation\("truedown"\)/);
  assert.match(trueDownApp, /requestUpdateOperation\("next-engine"\)/);
  assert.match(trueDownApp, /requestJSON\("\/system\/engine\/select"/);
  assert.match(trueDownApp, /requestJSON\("\/system\/logs"/);
  assert.match(trueDownHtml, /href="\/icons\.svg#icon-/);
  assert.match(trueDownHtml, /id="token-auth-enabled"/);
  assert.match(trueDownApp, /const PAGE_SIZE = 100/);
  assert.match(trueDownApp, /class TaskPageStore/);
  assert.match(trueDownApp, /If-None-Match/);
  assert.match(trueDownApp, /this\.cache\.size > 8 \|\| size > 1_048_576/);
  assert.match(trueDownApp, /if \(!selectedTaskIDs\.has\(id\)\) \{ taskStatusByID\.delete\(id\); taskLinkByID\.delete\(id\); updateTaskIDs\.delete\(id\); \}/);
  assert.match(trueDownApp, /function renderDownloadSettings\(settings = downloadSettings, rules = downloadRules, runtime = runtimeSettings, page = ""\)/);
  assert.match(trueDownApp, /data-select-page/);
  assert.match(trueDownApp, /JSON\.stringify\(\{ action, ids: ids\.slice\(offset, offset \+ 1000\) \}\)/);
  assert.match(trueDownApp, /result\.remaining/);
  assert.doesNotMatch(trueDownApp, /sessionStorage|rememberSessionToken|fetchWithAPIToken/);
  assert.match(trueDownApp, /params\.set\("search", currentSearch\)/);
  assert.match(trueDownApp, /data-sort-field/);
  assert.match(trueDownApp, /aria-sort/);
	assert.match(trueDownApp, /requestJSON\("\/modules"/);
	assert.match(trueDownApp, /moduleOptions: sharedBody\.moduleOptions/);
  assert.match(trueDownApp, /mode: downloadRules\.dropboxMode/);
  assert.match(trueDownHtml, /id="dialog-overlay"[^>]+aria-hidden="true"[^>]+inert/);
  assert.doesNotMatch(trueDownApp, /window\.(?:alert|confirm|prompt)\s*\(/);
  assert.match(trueDownApp, /current page connection remains valid|当前页面连接保持有效/);
  assert.doesNotMatch(trueDownApp, /setInterval\(/);
  assert.doesNotMatch(trueDownApp, /credentials:\s*["']include["']/);
});
