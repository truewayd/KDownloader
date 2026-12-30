// Canonical UI component runtime shared by the extension and desktop dashboard.
(function () {
  "use strict";

  const ACTION_TAG = "kd-ui-action";
  const LINKS_DIALOG_TAG = "kd-ui-links-dialog";
  const busyButtons = new WeakMap();
  const busyControlLabels = new WeakMap();
  const componentStyleSheets = new Map();
  const manualActionControls = new WeakMap();
  const linksDialogControllers = new WeakMap();
  const tooltipControllers = new WeakMap();
  const pendingActionStyleAudits = new Map();
  let actionStyleAuditFrame = 0;
  let confirmDialogSequence = 0;
  const HTMLElementBase = globalThis.HTMLElement || class {};

  const CONTENT_COMPONENT_STYLES = String.raw`
    :host {
      --kd-content-surface: #2b2b2b;
      --kd-content-surface-raised: #353535;
      --kd-content-border: rgb(255 255 255 / 20%);
      --kd-content-text: #f5f5f5;
      --kd-content-muted: #bcbcbc;
      --kd-content-accent: #487a7a;
      --kd-content-accent-hover: #3c6868;
      --kd-content-accent-text: #ffffff;
      --kd-content-focus: #79a8a8;
      --kd-content-success: #47773e;
      --kd-content-success-hover: #3f7038;
      --kd-content-success-text: #d4ebd0;
      --kd-content-warning: #d19a5b;
      --kd-content-warning-hover: #b87c3d;
      --kd-content-warning-text: #202020;
      --kd-content-error: #ad5047;
      --kd-content-error-hover: #b65349;
      --kd-content-error-text: #f2c6c1;
      --kd-content-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      box-sizing: border-box;
      display: inline-block;
      pointer-events: auto;
      cursor: pointer;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif;
      letter-spacing: 0;
    }

    :host([hidden]) { display: none !important; }
    :host([disabled]) { cursor: not-allowed; }
    :host([aria-busy="true"]),
    :host([data-status="SCANNING"]),
    :host([data-status="SENDING"]) { cursor: progress; }

    button {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-width: 0;
      min-height: 36px;
      margin: 0;
      border: 0;
      border-radius: 12px;
      padding: 8px 12px;
      background: var(--kd-content-accent);
      color: var(--kd-content-accent-text);
      box-shadow: none;
      cursor: pointer;
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      text-align: center;
      text-decoration: none;
      white-space: nowrap;
      -webkit-user-select: none;
      user-select: none;
      appearance: none;
      transition:
        background-color 140ms cubic-bezier(.25, .8, .25, 1),
        border-color 140ms cubic-bezier(.25, .8, .25, 1),
        box-shadow 140ms cubic-bezier(.25, .8, .25, 1),
        transform 80ms cubic-bezier(.25, .8, .25, 1);
    }

    button:hover:not(:disabled) {
      background: var(--kd-content-accent-hover);
    }

    button:active:not(:disabled) { transform: translateY(1px); }

    button:focus-visible,
    a:focus-visible {
      outline: 2px solid var(--kd-content-focus);
      outline-offset: 2px;
    }

    button:disabled {
      cursor: not-allowed;
      opacity: 0.58;
      transform: none;
    }

    button[aria-busy="true"],
    :host([data-status="SCANNING"]) button,
    :host([data-status="SENDING"]) button { cursor: progress; }

    .action-icon {
      flex: 0 0 auto;
      width: 16px;
      height: 16px;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
      pointer-events: none;
    }
    .action-icon path { d: path("M12 3V15M7 10L12 15L17 10M4 15V19Q4 21 6 21H18Q20 21 20 19V15"); }
    :host([data-kd-watch]) path { d: path("M4 12H20M12 4V20"); }
    :host([data-watched="true"]) path { d: path("M4 12H20"); }
    :host([data-status="SUCCESS"]) path { d: path("M4 12L10 18L20 6"); }
    :host([data-status="PARTIAL"]) path { d: path("M12 3L22 20H2ZM12 9V13M12 16V16.1"); }
    :host([data-status="ERROR"]) path { d: path("M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM12 7V12M12 16V16.1"); }
    :host([data-status="SCANNING"]) .action-icon,
    :host([data-status="SENDING"]) .action-icon,
    :host([variant="flag"][aria-busy="true"]) .action-icon,
    button span:empty { display: none; }

    :host([variant="flag"][aria-busy="true"]) button::before,
    :host([data-status="SCANNING"]) button::before,
    :host([data-status="SENDING"]) button::before {
      content: "";
      display: block;
      width: 14px;
      height: 14px;
      flex: 0 0 auto;
      border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
      border-top-color: currentColor;
      border-radius: 50%;
      animation: kd-component-spin 1s linear infinite;
    }

    :host([data-status="SUCCESS"]) button {
      background: var(--kd-content-success);
      color: var(--kd-content-accent-text);
    }

    :host([data-status="SUCCESS"]) button:hover:not(:disabled) {
      background: var(--kd-content-success-hover);
    }

    :host([data-status="PARTIAL"]) button {
      background: var(--kd-content-warning);
      color: var(--kd-content-warning-text);
    }

    :host([data-status="PARTIAL"]) button:hover:not(:disabled) {
      background: var(--kd-content-warning-hover);
    }

    :host([data-status="ERROR"]) button {
      background: var(--kd-content-error);
      color: var(--kd-content-accent-text);
    }

    :host([data-status="ERROR"]) button:hover:not(:disabled) {
      background: var(--kd-content-error-hover);
    }

    :host(.kd-watch-button[data-watched="true"]) button {
      background: var(--kd-content-surface-raised);
      color: var(--kd-content-text);
    }

    :host([variant="creator"]),
    :host([variant="flag"]) {
      position: absolute;
      right: 8px;
      bottom: 8px;
      z-index: 20;
      display: inline-flex;
      width: 40px;
      height: 40px;
    }

    :host([variant="creator"]) button,
    :host([variant="flag"]) button {
      width: 100%;
      height: 100%;
      min-height: 0;
      border: 1px solid var(--kd-content-border);
      border-radius: 50%;
      padding: 0;
      background: var(--kd-content-surface);
      background: color-mix(in srgb, var(--kd-content-surface) 88%, transparent);
      color: var(--kd-content-text);
      box-shadow: var(--kd-content-shadow);
      font-size: 18px;
      font-weight: 600;
      -webkit-user-select: none;
      user-select: none;
      -webkit-backdrop-filter: blur(8px) saturate(135%);
      backdrop-filter: blur(8px) saturate(135%);
    }

    :host([variant="creator"]) button:hover:not(:disabled),
    :host([variant="flag"]) button:hover:not(:disabled) {
      border-color: color-mix(in srgb, var(--kd-content-accent) 62%, var(--kd-content-border));
      background: var(--kd-content-surface-raised);
    }

    :host([variant="creator"][data-status="SUCCESS"]) button {
      border-color: color-mix(in srgb, var(--kd-content-success) 72%, transparent);
      background: color-mix(in srgb, var(--kd-content-surface) 88%, transparent);
      color: var(--kd-content-success-text);
    }

    :host([variant="creator"][data-status="PARTIAL"]) button {
      border-color: color-mix(in srgb, var(--kd-content-warning) 76%, transparent);
      background: color-mix(in srgb, var(--kd-content-surface) 88%, transparent);
      color: var(--kd-content-warning);
    }

    :host([variant="creator"][data-status="ERROR"]) button {
      border-color: color-mix(in srgb, var(--kd-content-error) 72%, transparent);
      background: color-mix(in srgb, var(--kd-content-surface) 88%, transparent);
      color: var(--kd-content-error-text);
    }

    :host([variant="creator"]) .action-icon { width: 20px; height: 20px; }
    :host([variant="creator"][data-status="SUCCESS"]) button:disabled { opacity: 1; }

    :host([variant="creator"][data-status="SCANNING"]) button::before,
    :host([variant="creator"][data-status="SENDING"]) button::before {
      width: 16px;
      height: 16px;
    }

    :host([variant="flag"]) {
      width: 36px;
      height: 36px;
    }

    :host([variant="flag"]) .action-icon { width: 18px; height: 18px; }
    :host([variant="flag"]) path {
      d: path("M5 21V5Q5 3 7 3H17Q19 3 19 5V21L12 16Z");
    }

    :host([variant="flag"][data-flag="true"]) .action-icon {
      color: var(--kd-content-focus);
      fill: currentColor;
    }

    :host(.kd-coomerfans-post-button) { width: fit-content; margin-top: 8px; }

    @media (prefers-color-scheme: light) {
      :host {
        --kd-content-surface: #ffffff;
        --kd-content-surface-raised: #f5f5f5;
        --kd-content-border: rgb(0 0 0 / 20%);
        --kd-content-text: #202020;
        --kd-content-muted: #606060;
        --kd-content-accent: #487a7a;
        --kd-content-accent-hover: #3c6868;
        --kd-content-accent-text: #ffffff;
        --kd-content-focus: #487a7a;
        --kd-content-success: #4b8042;
        --kd-content-success-hover: #3f7038;
        --kd-content-success-text: #365b2f;
        --kd-content-warning: #8b5e20;
        --kd-content-warning-hover: #704714;
        --kd-content-warning-text: #ffffff;
        --kd-content-error: #b0453a;
        --kd-content-error-hover: #96372f;
        --kd-content-error-text: #8b3326;
        --kd-content-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
      }
    }

    @media (forced-colors: active) {
      button { border: 1px solid ButtonText; }
      .action-icon { forced-color-adjust: none; color: ButtonText; }
      :host([variant="flag"][data-flag="true"]) .action-icon { color: Highlight; }
    }
    @media (prefers-reduced-motion: reduce) {
      button { transition-duration: 1ms !important; }
      :host([variant="flag"][aria-busy="true"]) button::before,
      :host([data-status="SCANNING"]) button::before,
      :host([data-status="SENDING"]) button::before {
        animation-duration: 1ms !important;
        animation-iteration-count: 1 !important;
      }
    }

    @keyframes kd-component-spin { to { transform: rotate(360deg); } }
  `;

  const LINKS_DIALOG_STYLES = String.raw`
    :host {
      --kd-content-surface: #2b2b2b;
      --kd-content-surface-raised: #353535;
      --kd-content-border: rgb(255 255 255 / 9%);
      --kd-content-border-strong: rgb(255 255 255 / 20%);
      --kd-content-text: #f5f5f5;
      --kd-content-muted: #bcbcbc;
      --kd-content-link: #8eb2b2;
      --kd-content-focus: #79a8a8;
      --kd-content-shadow: 0 4px 16px rgb(0 0 0 / 14%);
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: block;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif;
    }

    .overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      background: rgba(0, 0, 0, 0.48);
      -webkit-backdrop-filter: blur(4px);
      backdrop-filter: blur(4px);
      animation: kd-links-overlay-in 180ms cubic-bezier(.25, .8, .25, 1);
    }

    .dialog {
      box-sizing: border-box;
      width: min(640px, 100%);
      max-height: min(80vh, 720px);
      overflow-y: auto;
      scrollbar-color: var(--kd-content-border-strong) transparent;
      scrollbar-width: thin;
      border: 1px solid var(--kd-content-border);
      border-radius: 16px;
      padding: 24px;
      background: var(--kd-content-surface);
      color: var(--kd-content-text);
      box-shadow: var(--kd-content-shadow);
      animation: kd-links-dialog-in 180ms cubic-bezier(.25, .8, .25, 1);
    }

    .dialog { -webkit-user-select: none; user-select: none; }
    .dialog * { box-sizing: border-box; }
    .dialog a { -webkit-user-select: text; user-select: text; }
    h3 { margin: 0 0 8px; color: var(--kd-content-text); font-size: 19px; font-weight: 600; line-height: 1.3; }
    p { margin: 0 0 16px; color: var(--kd-content-muted); font-size: 13px; line-height: 1.5; }
    ul { display: flex; flex-direction: column; gap: 8px; margin: 0 0 16px; padding: 0; list-style: none; }
    li { min-width: 0; border-radius: 10px; padding: 8px 12px; background: color-mix(in srgb, var(--kd-content-surface-raised) 62%, transparent); }
    a { color: var(--kd-content-link); font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; text-decoration: none; }
    a:hover { text-decoration: underline; }
    a:focus-visible,
    button:focus-visible { outline: 2px solid var(--kd-content-focus); outline-offset: 2px; }
    button {
      width: 100%;
      min-height: 36px;
      border: 0;
      border-radius: 12px;
      padding: 8px 12px;
      background: #487a7a;
      color: #ffffff;
      cursor: pointer;
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      transition: background-color 140ms cubic-bezier(.25, .8, .25, 1), transform 80ms cubic-bezier(.25, .8, .25, 1);
    }
    button:hover { background: #3c6868; }
    button:active { transform: translateY(1px); }
    .dialog::-webkit-scrollbar { width: 8px; }
    .dialog::-webkit-scrollbar-track { border-radius: 4px; background: color-mix(in srgb, var(--kd-content-surface-raised) 45%, transparent); }
    .dialog::-webkit-scrollbar-thumb { border-radius: 4px; background: var(--kd-content-border-strong); }

    @media (prefers-color-scheme: light) {
      :host {
        --kd-content-surface: #ffffff;
        --kd-content-surface-raised: #f5f5f5;
        --kd-content-border: rgb(0 0 0 / 8%);
        --kd-content-border-strong: rgb(0 0 0 / 20%);
        --kd-content-text: #202020;
        --kd-content-muted: #606060;
        --kd-content-link: #3c6868;
        --kd-content-focus: #487a7a;
        --kd-content-shadow: 0 4px 16px rgb(0 0 0 / 8%);
      }
    }

    @media (max-width: 480px) { .dialog { padding: 16px; } }
    @media (forced-colors: active) {
      .dialog { border: 1px solid CanvasText; background: Canvas; color: CanvasText; }
      li { border: 1px solid CanvasText; background: Canvas; }
      a { color: LinkText; }
      button { border: 1px solid ButtonText; }
    }
    @media (prefers-reduced-motion: reduce) {
      .overlay,
      .dialog { animation-duration: 1ms !important; animation-iteration-count: 1 !important; }
    }
    @keyframes kd-links-overlay-in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes kd-links-dialog-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
  `;

  function appendStyle(root, cssText, key) {
    if (globalThis.CSSStyleSheet
      && "adoptedStyleSheets" in root
      && typeof CSSStyleSheet.prototype.replaceSync === "function") {
      try {
        let sheet = componentStyleSheets.get(key);
        if (!sheet) {
          sheet = new CSSStyleSheet();
          sheet.replaceSync(cssText);
          componentStyleSheets.set(key, sheet);
        }
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        return;
      } catch (error) {
        componentStyleSheets.delete(key);
      }
    }
    const style = (root.ownerDocument || document).createElement("style");
    style.textContent = cssText;
    root.appendChild(style);
  }

  // Keep site actions self-contained. An external sprite would cross origins
  // from the host document and depend on each site's resource policy.
  function attachActionContent(control) {
    const doc = control.ownerDocument;
    const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "action-icon");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("focusable", "false");
    icon.appendChild(doc.createElementNS("http://www.w3.org/2000/svg", "path"));
    const label = doc.createElement("span");
    control.append(icon, label);
    return label;
  }

  function initializeManualActionElement(element) {
    let root = element.shadowRoot;
    if (!root) root = element.attachShadow({ mode: "open", delegatesFocus: true });
    let control = root.querySelector("button");
    if (!control) {
      appendStyle(root, CONTENT_COMPONENT_STYLES, "action");
      control = (element.ownerDocument || document).createElement("button");
      control.type = "button";
      root.appendChild(control);
    }

    if (manualActionControls.get(element) === control) return control;
    manualActionControls.set(element, control);
    const label = attachActionContent(control);
    const nativeGetAttribute = element.getAttribute.bind(element);
    const nativeSetAttribute = element.setAttribute.bind(element);
    const nativeRemoveAttribute = element.removeAttribute.bind(element);
    const nativeToggleAttribute = element.toggleAttribute.bind(element);
    const syncAttribute = (name) => {
      const value = nativeGetAttribute(name);
      if (name === "disabled") {
        control.disabled = value !== null;
      } else if (name === "type") {
        control.type = value || "button";
      } else if (name === "title") {
        if (value === null) control.removeAttribute(name);
        else control.setAttribute(name, value);
      } else if (name.startsWith("aria-")) {
        if (value === null) control.removeAttribute(name);
        else control.setAttribute(name, value);
        if (name !== "aria-busy") nativeRemoveAttribute(name);
      }
    };

    Object.defineProperties(element, {
      disabled: {
        configurable: true,
        get: () => control.disabled,
        set: (value) => {
          nativeToggleAttribute("disabled", Boolean(value));
          control.disabled = Boolean(value);
        },
      },
      type: {
        configurable: true,
        get: () => control.type || "button",
        set: (value) => {
          nativeSetAttribute("type", value || "button");
          control.type = value || "button";
        },
      },
      title: {
        configurable: true,
        get: () => control.title || "",
        set: (value) => {
          nativeSetAttribute("title", String(value ?? ""));
          control.title = String(value ?? "");
        },
      },
      textContent: {
        configurable: true,
        get: () => label.textContent || "",
        set: (value) => { label.textContent = String(value ?? ""); },
      },
      focus: {
        configurable: true,
        value: (options) => control.focus(options),
      },
      click: {
        configurable: true,
        value: () => control.click(),
      },
      getAttribute: {
        configurable: true,
        value: (name) => {
          const normalizedName = String(name);
          if (normalizedName.startsWith("aria-")) return control.getAttribute(normalizedName);
          return nativeGetAttribute(normalizedName);
        },
      },
      setAttribute: {
        configurable: true,
        value: (name, value) => {
          const normalizedName = String(name);
          if (normalizedName.startsWith("aria-")) {
            control.setAttribute(normalizedName, String(value));
            if (normalizedName === "aria-busy") nativeSetAttribute(normalizedName, value);
            return;
          }
          nativeSetAttribute(normalizedName, value);
          syncAttribute(normalizedName);
        },
      },
      removeAttribute: {
        configurable: true,
        value: (name) => {
          const normalizedName = String(name);
          if (normalizedName.startsWith("aria-")) {
            control.removeAttribute(normalizedName);
            if (normalizedName === "aria-busy") nativeRemoveAttribute(normalizedName);
            return;
          }
          nativeRemoveAttribute(normalizedName);
          syncAttribute(normalizedName);
        },
      },
      toggleAttribute: {
        configurable: true,
        value: (name, force) => {
          const normalizedName = String(name);
          const result = force === undefined
            ? nativeToggleAttribute(normalizedName)
            : nativeToggleAttribute(normalizedName, force);
          syncAttribute(normalizedName);
          return result;
        },
      },
    });

    for (const attribute of element.getAttributeNames()) syncAttribute(attribute);
    return control;
  }

  function trapTabKey(event, scope) {
    if (event.key !== "Tab" || event.defaultPrevented) return;
    const controls = [...scope.querySelectorAll(
      'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]'
    )].filter(control => control.tabIndex >= 0 && !control.matches(":disabled") &&
      !control.closest("[inert]") && control.getClientRects().length &&
      control.checkVisibility({ visibilityProperty: true }));
    const active = scope.getRootNode().activeElement;
    const first = controls[0], last = controls[controls.length - 1];
    if (!controls.includes(active) || active === (event.shiftKey ? first : last)) {
      event.preventDefault();
      ((event.shiftKey ? last : first) || scope).focus({ preventScroll: true });
    }
  }

  function initializeLinksDialogElement(element) {
    const existing = linksDialogControllers.get(element);
    if (existing) return existing;

    const ownerDocument = element.ownerDocument || document;
    let root = element.shadowRoot;
    if (!root) root = element.attachShadow({ mode: "open", delegatesFocus: true });
    const state = {
      closed: true,
      dialog: null,
      returnFocus: null,
    };

    const dispatchClose = () => {
      const EventConstructor = ownerDocument.defaultView?.CustomEvent || globalThis.CustomEvent;
      if (typeof EventConstructor === "function") {
        element.dispatchEvent(new EventConstructor("kd-close"));
      }
    };
    const restoreFocus = () => {
      const returnFocus = state.returnFocus;
      state.returnFocus = null;
      if (returnFocus?.isConnected && typeof returnFocus.focus === "function") {
        returnFocus.focus({ preventScroll: true });
      }
    };
    const handleKeydown = (event) => {
      if (state.closed) return;
      if (event.key === "Escape") {
        event.preventDefault();
        controller.close();
        return;
      }
      if (state.dialog) trapTabKey(event, state.dialog);
    };

    const controller = {
      show({
        title,
        description,
        links,
        closeLabel,
        returnFocus = ownerDocument.activeElement,
      }) {
        ownerDocument.removeEventListener("keydown", handleKeydown);
        state.closed = true;
        state.dialog = null;
        state.returnFocus = null;
        root.replaceChildren();
        try {
          root.adoptedStyleSheets = [];
        } catch (error) {
          /* A local style fallback is appended below. */
        }
        appendStyle(root, LINKS_DIALOG_STYLES, "links-dialog");
        state.returnFocus = returnFocus;
        state.closed = false;

        const overlay = ownerDocument.createElement("div");
        overlay.className = "overlay";
        const dialog = ownerDocument.createElement("section");
        dialog.className = "dialog";
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        dialog.setAttribute("aria-labelledby", "kd-links-title");
        dialog.setAttribute("aria-describedby", "kd-links-description");

        const heading = ownerDocument.createElement("h3");
        heading.id = "kd-links-title";
        heading.textContent = title;
        const copy = ownerDocument.createElement("p");
        copy.id = "kd-links-description";
        copy.textContent = description;
        const list = ownerDocument.createElement("ul");
        for (const href of links) {
          const item = ownerDocument.createElement("li");
          const anchor = ownerDocument.createElement("a");
          anchor.href = href;
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
          anchor.textContent = href;
          item.appendChild(anchor);
          list.appendChild(item);
        }
        const closeButton = ownerDocument.createElement("button");
        closeButton.type = "button";
        closeButton.textContent = closeLabel;
        closeButton.addEventListener("click", () => controller.close());
        overlay.addEventListener("click", (event) => {
          if (event.target === overlay) controller.close();
        });

        dialog.append(heading, copy, list, closeButton);
        overlay.appendChild(dialog);
        root.appendChild(overlay);
        state.dialog = dialog;
        ownerDocument.addEventListener("keydown", handleKeydown);
        closeButton.focus({ preventScroll: true });
      },
      close() {
        if (state.closed) return;
        state.closed = true;
        ownerDocument.removeEventListener("keydown", handleKeydown);
        state.dialog = null;
        element.remove();
        restoreFocus();
        dispatchClose();
      },
      disconnect() {
        ownerDocument.removeEventListener("keydown", handleKeydown);
        if (state.closed) return;
        state.closed = true;
        state.dialog = null;
        restoreFocus();
        dispatchClose();
      },
    };
    linksDialogControllers.set(element, controller);

    if (typeof element.show !== "function") {
      Object.defineProperty(element, "show", {
        configurable: true,
        value: (options) => controller.show(options),
      });
    }
    if (typeof element.close !== "function") {
      Object.defineProperty(element, "close", {
        configurable: true,
        value: () => controller.close(),
      });
    }
    return controller;
  }

  function flushActionStyleAudits() {
    actionStyleAuditFrame = 0;
    const batch = Array.from(pendingActionStyleAudits.entries());
    pendingActionStyleAudits.clear();
    const needsFallback = [];
    for (const [element, control] of batch) {
      if (!element.isConnected || !control?.isConnected) continue;
      let style;
      try {
        style = getComputedStyle(control);
      } catch (error) {
        continue;
      }
      const backgroundMissing = style.backgroundColor === "rgba(0, 0, 0, 0)"
        || style.backgroundColor === "transparent";
      const status = element.getAttribute("data-status");
      const expectedCursor = status === "SCANNING" || status === "SENDING" || control.getAttribute("aria-busy") === "true"
        ? "progress"
        : (control.disabled ? "not-allowed" : "pointer");
      const baseStylesReady = style.display === "inline-flex" && style.cursor === expectedCursor;
      const variant = element.getAttribute("variant");
      const overlayStylesReady = variant !== "creator" && variant !== "flag"
        ? true
        : style.borderRadius === "50%" && !backgroundMissing;
      if (baseStylesReady && overlayStylesReady) continue;
      needsFallback.push(element);
    }
    for (const element of needsFallback) {
      const root = element.shadowRoot;
      if (!root || root.querySelector("style[data-kd-action-fallback]")) continue;
      const fallback = (element.ownerDocument || document).createElement("style");
      fallback.setAttribute("data-kd-action-fallback", "true");
      fallback.textContent = CONTENT_COMPONENT_STYLES;
      root.prepend(fallback);
    }
  }

  function scheduleActionStyleAudit(element, control) {
    if (typeof requestAnimationFrame !== "function" || !element || !control) return;
    pendingActionStyleAudits.set(element, control);
    if (!actionStyleAuditFrame) {
      actionStyleAuditFrame = requestAnimationFrame(flushActionStyleAudits);
    }
  }

  class KDActionElement extends HTMLElementBase {
    static get observedAttributes() {
      return ["disabled", "title", "type"];
    }

    constructor() {
      super();
      const root = this.attachShadow({ mode: "open", delegatesFocus: true });
      appendStyle(root, CONTENT_COMPONENT_STYLES, "action");
      this.control = document.createElement("button");
      this.control.type = "button";
      this.label = attachActionContent(this.control);
      root.appendChild(this.control);
    }

    connectedCallback() {
      for (const name of KDActionElement.observedAttributes) {
        this.#syncAttribute(name, this.getAttribute(name));
      }
      scheduleActionStyleAudit(this, this.control);
    }

    attributeChangedCallback(name, _oldValue, newValue) {
      this.#syncAttribute(name, newValue);
    }

    setAttribute(name, value) {
      if (String(name).startsWith("aria-") && this.control) {
        this.control.setAttribute(name, String(value));
        if (name === "aria-busy") super.setAttribute(name, value);
        return;
      }
      super.setAttribute(name, value);
    }

    getAttribute(name) {
      if (String(name).startsWith("aria-") && this.control) {
        return this.control.getAttribute(name);
      }
      return super.getAttribute(name);
    }

    removeAttribute(name) {
      if (String(name).startsWith("aria-") && this.control) {
        this.control.removeAttribute(name);
        if (name === "aria-busy") super.removeAttribute(name);
        return;
      }
      super.removeAttribute(name);
    }

    #syncAttribute(name, value) {
      if (!this.control) return;
      if (name === "disabled") {
        this.control.disabled = value !== null;
        return;
      }
      if (name === "type") {
        this.control.type = value || "button";
        return;
      }
      if (value === null) this.control.removeAttribute(name);
      else this.control.setAttribute(name, value);
    }

    get disabled() { return this.control?.disabled || false; }
    set disabled(value) { this.toggleAttribute("disabled", Boolean(value)); }
    get type() { return this.control?.type || "button"; }
    set type(value) { this.setAttribute("type", value || "button"); }
    get textContent() { return this.label?.textContent || ""; }
    set textContent(value) {
      if (this.label) this.label.textContent = String(value ?? "");
    }
    focus(options) { this.control?.focus(options); }
    click() { this.control?.click(); }
  }

  class KDLinksDialogElement extends HTMLElementBase {
    constructor() {
      super();
      initializeLinksDialogElement(this);
    }

    show(options) { linksDialogControllers.get(this)?.show(options); }
    close() { linksDialogControllers.get(this)?.close(); }
    disconnectedCallback() { linksDialogControllers.get(this)?.disconnect(); }
  }

  if (globalThis.customElements && globalThis.HTMLElement && globalThis.document) {
    if (!customElements.get(ACTION_TAG)) customElements.define(ACTION_TAG, KDActionElement);
    if (!customElements.get(LINKS_DIALOG_TAG)) customElements.define(LINKS_DIALOG_TAG, KDLinksDialogElement);
  }

  function ensureActionElement(element) {
    if (!element || element.localName !== ACTION_TAG) {
      throw new TypeError(`Expected a ${ACTION_TAG} element`);
    }
    if (!element.shadowRoot?.querySelector("button")) {
      try {
        globalThis.customElements?.upgrade?.(element);
      } catch (error) {
        /* Isolated-world nodes are hydrated imperatively below. */
      }
    }
    const control = element.shadowRoot?.querySelector("button")
      || initializeManualActionElement(element);
    scheduleActionStyleAudit(element, control);
    return element;
  }

  function createActionElement(ownerDocument = document) {
    return ensureActionElement(ownerDocument.createElement(ACTION_TAG));
  }

  function ensureLinksDialogElement(element) {
    if (!element || element.localName !== LINKS_DIALOG_TAG) {
      throw new TypeError(`Expected a ${LINKS_DIALOG_TAG} element`);
    }
    if (typeof element.show !== "function" || typeof element.close !== "function" || !element.shadowRoot) {
      try {
        globalThis.customElements?.upgrade?.(element);
      } catch (error) {
        /* Isolated-world nodes are hydrated imperatively below. */
      }
    }
    if (typeof element.show !== "function" || typeof element.close !== "function" || !element.shadowRoot) {
      initializeLinksDialogElement(element);
    }
    return element;
  }

  function createLinksDialogElement(ownerDocument = document) {
    return ensureLinksDialogElement(ownerDocument.createElement(LINKS_DIALOG_TAG));
  }

  async function withBusyButton(button, task) {
    if (!button) return task();
    let state = busyButtons.get(button);
    if (!state) {
      state = {
        count: 0,
        wasDisabled: button.disabled,
        previousBusy: button.getAttribute("aria-busy"),
        previousDisabled: button.getAttribute("aria-disabled"),
      };
      busyButtons.set(button, state);
    }
    state.count += 1;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.setAttribute("aria-disabled", "true");
    try {
      return await task();
    } finally {
      state.count -= 1;
      if (state.count === 0) {
        busyButtons.delete(button);
        button.disabled = state.wasDisabled;
        if (state.previousBusy === null) button.removeAttribute("aria-busy");
        else button.setAttribute("aria-busy", state.previousBusy);
        if (state.previousDisabled === null) button.removeAttribute("aria-disabled");
        else button.setAttribute("aria-disabled", state.previousDisabled);
      }
    }
  }

  function createSpriteIcon(href, className = "icon", doc = document) {
    const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = doc.createElementNS("http://www.w3.org/2000/svg", "use");
    icon.setAttribute("class", className);
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("focusable", "false");
    use.setAttribute("href", href);
    icon.append(use);
    return icon;
  }

  function createToast(element, { statusElement = null, duration = 2600, spriteURL = null } = {}) {
    let timer = null;
    let presentation = 0;
    let content = element;
    let iconUse = null;
    if (element && spriteURL) {
      const doc = element.ownerDocument;
      const icon = createSpriteIcon(`${spriteURL}#icon-notification-success`, "icon kd-toast-icon", doc);
      iconUse = icon.firstElementChild;
      content = doc.createElement("span");
      content.className = "kd-toast-message";
      element.replaceChildren(icon, content);
    }
    const hide = () => {
      presentation += 1;
      if (timer) clearTimeout(timer);
      timer = null;
      element?.classList.remove("is-visible");
    };
    const show = (message, type = "success") => {
      if (!element) return;
      const version = ++presentation;
      if (timer) clearTimeout(timer);
      const normalizedType = ["error", "info", "warning", "announcement"].includes(type) ? type : "success";
      element.classList.add("kd-toast");
      element.classList.remove("success", "error", "info", "warning", "announcement", "is-visible");
      element.classList.add(normalizedType);
      content.textContent = String(message ?? "");
      if (iconUse) iconUse.setAttribute("href", `${spriteURL}#icon-notification-${normalizedType}`);
      element.setAttribute("role", normalizedType === "error" ? "alert" : "status");
      element.setAttribute("aria-live", normalizedType === "error" ? "assertive" : "polite");
      element.setAttribute("aria-atomic", "true");
      if (statusElement) statusElement.textContent = String(message ?? "");
      requestAnimationFrame(() => {
        if (version === presentation) element.classList.add("is-visible");
      });
      timer = setTimeout(hide, duration);
    };
    return Object.freeze({ show, hide });
  }

  function confirmAction({ title, message, confirmLabel, cancelLabel, danger = false } = {}) {
    const ownerDocument = document;
    const returnFocus = ownerDocument.activeElement;
    const dialog = ownerDocument.createElement("dialog");
    dialog.className = "kd-confirm-dialog";
    const heading = ownerDocument.createElement("h2");
    const description = ownerDocument.createElement("p");
    const dialogID = `kd-confirm-${++confirmDialogSequence}`;
    heading.id = `${dialogID}-title`;
    description.id = `${dialogID}-description`;
    heading.textContent = String(title ?? "");
    description.textContent = String(message ?? "");
    dialog.setAttribute("aria-labelledby", heading.id);
    dialog.setAttribute("aria-describedby", description.id);
    const actions = ownerDocument.createElement("div");
    actions.className = "kd-confirm-actions";
    const cancel = ownerDocument.createElement("button");
    cancel.type = "button";
    cancel.className = "kd-button secondary";
    cancel.textContent = String(cancelLabel ?? "");
    cancel.autofocus = true;
    const confirm = ownerDocument.createElement("button");
    confirm.type = "button";
    confirm.className = `kd-button ${danger ? "danger" : "primary"}`;
    confirm.textContent = String(confirmLabel ?? "");
    actions.append(cancel, confirm);
    dialog.append(heading, description, actions);

    return new Promise((resolve, reject) => {
      const handleKeydown = event => { if (dialog.open) trapTabKey(event, dialog); };
      const finish = () => {
        ownerDocument.removeEventListener("keydown", handleKeydown, true);
        dialog.remove();
        resolve(dialog.returnValue === "confirm");
        // A caller may restore its busy button after awaiting this result.
        requestAnimationFrame(() => {
          if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
        });
      };
      dialog.addEventListener("close", finish, { once: true });
      cancel.addEventListener("click", () => dialog.close("cancel"));
      confirm.addEventListener("click", () => dialog.close("confirm"));
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        dialog.close("cancel");
      });
      dialog.addEventListener("click", (event) => {
        if (event.target !== dialog) return;
        const bounds = dialog.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right
          || event.clientY < bounds.top || event.clientY > bounds.bottom) {
          dialog.close("cancel");
        }
      });
      ownerDocument.body.appendChild(dialog);
      try {
        dialog.showModal();
        ownerDocument.addEventListener("keydown", handleKeydown, true);
        cancel.focus({ preventScroll: true });
      } catch (error) {
        ownerDocument.removeEventListener("keydown", handleKeydown, true);
        dialog.remove();
        reject(error);
      }
    });
  }

  function setIconButton(button, iconId, label, iconRoot = "") {
    if (!button) return;
    const svg = button.querySelector("svg.kd-button-icon") || document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("kd-button-icon");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = svg.querySelector("use") || document.createElementNS("http://www.w3.org/2000/svg", "use");
    const href = `${iconRoot}#${iconId}`;
    use.setAttribute("href", href);
    use.setAttributeNS("http://www.w3.org/1999/xlink", "href", href);
    if (!use.parentNode) svg.appendChild(use);
    const labelElement = button.querySelector("span") || document.createElement("span");
    if (labelElement.textContent !== label) labelElement.textContent = label;
    if (button.childNodes.length !== 2 || button.firstChild !== svg || button.lastChild !== labelElement) {
      button.replaceChildren(svg, labelElement);
    }
  }

  function setSegmentedValue(buttons, value, attribute = "data-value") {
    for (const button of buttons || []) {
      const active = button.getAttribute(attribute) === value;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  }

  function setBusyState(control, busy, { manageDisabled = true, busyLabel } = {}) {
    if (!control) return;
    if (busy) control.setAttribute("aria-busy", "true");
    else control.removeAttribute("aria-busy");
    if (manageDisabled) control.disabled = Boolean(busy);
    control.setAttribute("aria-disabled", String(Boolean(control.disabled)));
    if (busy && busyLabel !== undefined) {
      if (!busyControlLabels.has(control)) {
        busyControlLabels.set(control, control.getAttribute("aria-label"));
      }
      control.setAttribute("aria-label", String(busyLabel));
    } else if (!busy && busyControlLabels.has(control)) {
      const label = busyControlLabels.get(control);
      busyControlLabels.delete(control);
      if (label === null) control.removeAttribute("aria-label");
      else control.setAttribute("aria-label", label);
    }
  }

  function prepareDecorativeIcons(scope = document) {
    if (!scope?.querySelectorAll) return;
    for (const icon of scope.querySelectorAll(".kd-icon, .kd-button-icon, svg.icon")) {
      icon.setAttribute("aria-hidden", "true");
      icon.setAttribute("focusable", "false");
    }
  }

  function installTooltips(ownerDocument = document) {
    if (tooltipControllers.has(ownerDocument)) return tooltipControllers.get(ownerDocument);
    const view = ownerDocument.defaultView;
    const tip = ownerDocument.createElement("div");
    tip.id = "kd-tooltip";
    tip.className = "kd-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.setAttribute("popover", "manual");
    tip.hidden = true;
    ownerDocument.body.append(tip);
    let anchor = null, timer = 0, leaveTimer = 0, layoutFrame = 0, layoutRevision = 0, layoutKey = "";
    const publishBounds = bounds => {
      const pending = [];
      const event = new view.CustomEvent("kd-tooltip-layout", { detail: bounds });
      // A native host can prepare composition before the first visible frame.
      event.waitUntil = promise => pending.push(Promise.resolve(promise));
      ownerDocument.dispatchEvent(event);
      return pending;
    };
    const selector = "[data-tooltip]";
    const find = node => node?.closest?.(selector);
    const hide = () => {
      observer.disconnect();
      view.clearTimeout(timer);
      view.clearTimeout(leaveTimer);
      view.cancelAnimationFrame(layoutFrame);
      layoutFrame = 0;
      layoutRevision++;
      layoutKey = "";
      if (anchor) {
        const ids = (anchor.getAttribute("aria-describedby") || "").split(/\s+/).filter(id => id && id !== tip.id);
        if (ids.length) anchor.setAttribute("aria-describedby", ids.join(" "));
        else anchor.removeAttribute("aria-describedby");
      }
      if (!tip.hidden) publishBounds(null);
      if (tip.hidePopover && tip.matches(":popover-open")) tip.hidePopover();
      tip.hidden = true;
      tip.style.visibility = "";
      anchor = null;
    };
    const render = () => {
      if (!anchor?.isConnected || !anchor.getClientRects().length || !anchor.dataset.tooltip?.trim()) { hide(); return; }
      const text = anchor.dataset.tooltip.trim();
      if (tip.textContent !== text) tip.textContent = text;
      tip.dataset.kind = anchor.dataset.tooltipKind || (text.length > 48 || text.includes("\n") ? "card" : "label");
      if (tip.hidden) observer.observe(ownerDocument.body, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["data-tooltip", "data-tooltip-kind", "hidden"] });
      tip.hidden = false;
      if (tip.showPopover && !tip.matches(":popover-open")) tip.showPopover();
      const ids = new Set((anchor.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean));
      if (!ids.has(tip.id)) {
        ids.add(tip.id);
        anchor.setAttribute("aria-describedby", [...ids].join(" "));
      }
      const box = anchor.getBoundingClientRect(), bounds = tip.getBoundingClientRect();
      const width = ownerDocument.documentElement.clientWidth, height = ownerDocument.documentElement.clientHeight;
      const gap = 8, edge = 8;
      // Native caption controls can clip the WebView even above its top layer.
      const inset = parseFloat(view.getComputedStyle(ownerDocument.documentElement).getPropertyValue("--kd-tooltip-safe-top")) || 0;
      const radius = parseFloat(view.getComputedStyle(tip).borderTopLeftRadius) || 0;
      const topEdge = Math.min(height - edge, Math.max(0, inset) + edge);
      let left = box.left + (box.width - bounds.width) / 2;
      let top = box.top - bounds.height - gap;
      if (anchor.closest('[data-tooltip-placement="right"]')) {
        left = box.right + gap;
        top = box.top + (box.height - bounds.height) / 2;
        if (left + bounds.width > width - edge) left = box.left - bounds.width - gap;
      } else if (top < topEdge) top = box.bottom + gap;
      const placedLeft = Math.max(edge, Math.min(left, width - bounds.width - edge));
      const placedTop = Math.max(topEdge, Math.min(top, height - bounds.height - edge));
      const nextLeft = `${placedLeft}px`, nextTop = `${placedTop}px`;
      if (tip.style.left !== nextLeft) tip.style.left = nextLeft;
      if (tip.style.top !== nextTop) tip.style.top = nextTop;
      const layout = { left: placedLeft, top: placedTop, width: bounds.width, height: bounds.height,
        radius, viewportWidth: width, viewportHeight: height };
      const key = JSON.stringify(layout);
      if (key === layoutKey) return;
      layoutKey = key;
      const revision = ++layoutRevision;
      const pending = publishBounds(layout);
      tip.style.visibility = pending.length ? "hidden" : "";
      if (pending.length) Promise.all(pending).then(results => {
        if (revision !== layoutRevision || tip.hidden) return;
        if (results.includes(false)) hide();
        else tip.style.visibility = "";
      }, () => { if (revision === layoutRevision) hide(); });
    };
    const show = target => {
      view.clearTimeout(leaveTimer);
      if (target === anchor) return;
      hide();
      if (!target?.dataset.tooltip?.trim()) return;
      anchor = target;
      timer = view.setTimeout(render, 350);
    };
    const over = event => {
      if (event.pointerType === "touch") return;
      if (tip.contains(event.target)) { view.clearTimeout(leaveTimer); return; }
      show(find(event.target));
    };
    const out = event => {
      if (anchor?.contains(event.relatedTarget) || tip.contains(event.relatedTarget)) return;
      view.clearTimeout(leaveTimer);
      leaveTimer = view.setTimeout(hide, 120);
    };
    const focus = event => show(find(event.target));
    const press = event => { if (!tip.contains(event.target)) hide(); };
    const key = event => { if (event.key === "Escape") hide(); };
    const scroll = event => { if (!tip.contains(event.target)) hide(); };
    const visibility = () => { if (ownerDocument.hidden) hide(); };
    // Progress bursts may produce many observer deliveries before one paint.
    const observer = new view.MutationObserver(records => {
      if (!anchor || tip.hidden || layoutFrame) return;
      const relevant = records.some(record => !tip.contains(record.target)
        && (record.type !== "attributes" || record.attributeName === "hidden" || record.target === anchor));
      if (!relevant) return;
      layoutFrame = view.requestAnimationFrame(() => {
        layoutFrame = 0;
        if (anchor && !tip.hidden) render();
      });
    });
    const listeners = [["pointerover", over], ["pointerout", out], ["focusin", focus], ["focusout", out], ["pointerdown", press], ["keydown", key], ["scroll", scroll], ["visibilitychange", visibility]];
    for (const [name, callback] of listeners) ownerDocument.addEventListener(name, callback, true);
    for (const name of ["blur", "resize", "hashchange", "pagehide"]) view.addEventListener(name, hide);
    const controller = Object.freeze({
      hide,
      destroy() {
        hide();
        for (const [name, callback] of listeners) ownerDocument.removeEventListener(name, callback, true);
        for (const name of ["blur", "resize", "hashchange", "pagehide"]) view.removeEventListener(name, hide);
        tip.remove();
        tooltipControllers.delete(ownerDocument);
      },
    });
    tooltipControllers.set(ownerDocument, controller);
    return controller;
  }

  function prepareNotices(scope = document, { spriteURL = "/icons.svg" } = {}) {
    for (const body of scope.querySelectorAll("[data-kd-notice]")) {
      if (body.parentElement?.classList.contains("kd-notice-content")) continue;
      const doc = body.ownerDocument;
      const notice = doc.createElement("div"), content = doc.createElement("div");
      notice.className = "kd-notice";
      notice.dataset.tone = ["warning", "error"].includes(body.dataset.kdNotice) ? body.dataset.kdNotice : "info";
      content.className = "kd-notice-content";
      const symbol = notice.dataset.tone === "info" ? "info" : "circle-alert";
      const icon = createSpriteIcon(`${spriteURL}#icon-${symbol}`, "icon kd-notice-icon", doc);
      if (body.dataset.kdNoticeTitle) {
        const title = doc.createElement("strong");
        title.className = "kd-notice-title";
        title.textContent = body.dataset.kdNoticeTitle;
        content.append(title);
      }
      body.classList.add("kd-notice-body");
      body.before(notice);
      content.append(body);
      notice.append(icon, content);
    }
  }

  function setPageLoading(root, loading, { variant = "fields" } = {}) {
    let placeholder = [...root.children].find(child => child.classList.contains("kd-page-placeholder"));
    if (!placeholder) {
      placeholder = root.ownerDocument.createElement("div");
      placeholder.className = "kd-page-placeholder";
      root.prepend(placeholder);
    }
    placeholder.setAttribute("aria-hidden", "true");
    placeholder.dataset.variant = variant === "list" ? "list" : "fields";
    if (!placeholder.childElementCount) {
      for (let index = 0; index < 4; index++) placeholder.append(root.ownerDocument.createElement("span"));
    }
    root.dataset.loading = String(Boolean(loading));
    root.setAttribute("aria-busy", String(Boolean(loading)));
  }

  function createProgress({ root, fill, track, label } = {}) {
    const hide = () => {
      root?.classList.add("kd-hidden");
      root?.setAttribute("aria-hidden", "true");
    };
    const show = ({ value, text }) => {
      const normalized = Math.min(100, Math.max(0, Number(value) || 0));
      if (fill) fill.style.width = `${normalized}%`;
      track?.setAttribute("aria-valuenow", String(normalized));
      if (label && text !== undefined) label.textContent = String(text);
      root?.classList.remove("kd-hidden");
      root?.setAttribute("aria-hidden", "false");
    };
    return Object.freeze({ hide, show });
  }

  // A pointer-only surface. The original control keeps its identity and keyboard focus.
  function createDragFeedback(source, icon, kind = "sort") {
    const doc = source.ownerDocument;
    const view = doc.defaultView;
    const hint = doc.createElement("div");
    hint.className = "pointer-drag-hint";
    hint.setAttribute("aria-hidden", "true");
    hint.setAttribute("data-i18n-ignore", "");
    hint.inert = true;
    const text = doc.createElement("span");
    if (icon) hint.append(icon.cloneNode(true));
    hint.append(text);
    source.dataset.dragKind = kind;
    doc.body.dataset.dragKind = kind;
    doc.body.append(hint);
    let target, width, height;
    return {
      move(label, x, y) {
        if (text.textContent !== label || width === undefined) {
          text.textContent = label;
          width = hint.offsetWidth;
          height = hint.offsetHeight;
        }
        const left = x + 14 + width <= view.innerWidth - 4 ? x + 14 : x - 14 - width;
        const top = y + 16 + height <= view.innerHeight - 4 ? y + 16 : y - 16 - height;
        const clampedX = Math.max(4, Math.min(left, view.innerWidth - width - 4));
        const clampedY = Math.max(4, Math.min(top, view.innerHeight - height - 4));
        hint.style.transform = `translate(${clampedX}px, ${clampedY}px)`;
      },
      mark(next, edge) {
        if (target === next && (!next || next.dataset.dropEdge === edge)) return;
        target?.removeAttribute("data-drop-edge");
        target = next;
        if (target) target.dataset.dropEdge = edge;
      },
      remove() {
        target?.removeAttribute("data-drop-edge");
        source.removeAttribute("data-drag-kind");
        if (doc.body.dataset.dragKind === kind) doc.body.removeAttribute("data-drag-kind");
        hint.remove();
      },
    };
  }

  // A document owns one internal gesture, including the press before a reorder starts.
  const pointerDrags = new WeakMap();

  function bindPointerDrag(root, prepare) {
    const doc = root.ownerDocument, view = doc.defaultView;
    let current = null, blockedClick = null;

    function finish(reason) {
      const drag = current;
      if (!drag) return;
      current = null;
      pointerDrags.delete(doc);
      drag.listeners.abort();
      view.cancelAnimationFrame(drag.frame);
      if (root.hasPointerCapture(drag.id)) root.releasePointerCapture(drag.id);
      drag.feedback?.remove();
      if (drag.started || reason === "escape") blockedClick = drag.id;
      drag.gesture.end(reason, drag.started);
    }

    root.addEventListener("click", event => {
      if (blockedClick === null || !event.detail || (event.pointerId > 0 && event.pointerId !== blockedClick)) return;
      blockedClick = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    root.addEventListener("pointerdown", down => {
      if (!down.isPrimary || down.button !== 0) return;
      // A press can end outside the window before the movement threshold takes capture.
      const pending = pointerDrags.get(doc);
      if (pending && pending.down !== down && pending.id === down.pointerId) pending.cancel();
      blockedClick = null;
      if (down.defaultPrevented || pointerDrags.has(doc)) return;
      const gesture = prepare(down);
      if (!gesture) return;
      const listeners = new AbortController(), options = { signal: listeners.signal };
      const drag = { gesture, listeners, down, id: down.pointerId, started: false, frame: 0, cancel: () => finish("cancel") };
      current = drag;
      pointerDrags.set(doc, drag);
      function start(event) {
        drag.started = true;
        root.setPointerCapture(drag.id);
        event.preventDefault();
        if (gesture.feedback) drag.feedback = createDragFeedback(gesture.source, gesture.feedback.icon, gesture.feedback.kind);
        gesture.start?.(event, drag.feedback);
      }
      function paint() {
        drag.frame = 0;
        if (!root.isConnected || !root.contains(gesture.source)) { finish("cancel"); return; }
        if (gesture.move(drag.latest, false, drag.feedback) && current === drag) drag.frame = view.requestAnimationFrame(paint);
      }
      view.addEventListener("pointermove", event => {
        if (event.pointerId !== drag.id) return;
        if (!(event.buttons & 1) || !root.isConnected || !root.contains(gesture.source)) { finish("cancel"); return; }
        if (!drag.started) {
          const dx = event.clientX - down.clientX, dy = event.clientY - down.clientY;
          const distance = gesture.horizontal ? Math.abs(dx) : Math.hypot(dx, dy);
          if (distance < gesture.threshold) return;
          start(event);
        }
        event.preventDefault();
        drag.latest = event;
        if (!drag.frame) drag.frame = view.requestAnimationFrame(paint);
      }, options);
      view.addEventListener("pointerup", event => {
        if (event.pointerId !== drag.id) return;
        if (!root.isConnected || !root.contains(gesture.source)) { finish("cancel"); return; }
        if (drag.started) gesture.move(event, true, drag.feedback);
        finish("release");
      }, options);
      view.addEventListener("pointercancel", event => { if (event.pointerId === drag.id) finish("cancel"); }, options);
      root.addEventListener("lostpointercapture", event => {
        if (event.target === root && event.pointerId === drag.id) finish("cancel");
      }, options);
      for (const type of ["blur", "pagehide", "hashchange"]) view.addEventListener(type, () => finish("cancel"), options);
      doc.addEventListener("visibilitychange", () => { if (doc.hidden) finish("cancel"); }, options);
      doc.addEventListener("keydown", event => {
        if (event.key !== "Escape") return;
        event.preventDefault(); event.stopImmediatePropagation();
        finish("escape");
      }, { ...options, capture: true });
      if (!gesture.threshold) start(down);
    });
    return { get active() { return Boolean(current); }, cancel: () => finish("cancel") };
  }

  // Sortable items are siblings. The caller owns their order and persistence.
  function bindReorder(root, { axis, item, exclude, label, icon, scrollParent, scrollEdges,
    busy, revision, refresh, move }) {
    const doc = root.ownerDocument, view = doc.defaultView;
    const horizontal = axis === "x";
    const offset = horizontal ? "scrollLeft" : "scrollTop";
    const controller = bindPointerDrag(root, down => {
      if (down.pointerType === "touch" || down.altKey || down.ctrlKey || down.metaKey || down.shiftKey || busy?.()) return;
      if (exclude && down.target.closest(exclude)) return;
      const source = down.target.closest(item);
      if (!source) return;
      const list = source.parentElement, version = revision?.();
      let scroller, name, target, after;
      function mark(x, y, feedback) {
        const hit = doc.elementFromPoint(x, y);
        target = hit?.closest(item);
        if (!horizontal && hit === list) {
          target = [...list.children].find(node => node.getBoundingClientRect().bottom >= y) || list.lastElementChild;
        }
        if (target?.parentElement !== list || target === source) target = null;
        if (target) {
          const box = target.getBoundingClientRect();
          after = horizontal ? x >= box.left + box.width / 2 : y >= box.top + box.height / 2;
          if ((after ? target.nextElementSibling : target.previousElementSibling) === source) target = null;
        }
        feedback.mark(target, horizontal ? (after ? "right" : "left") : (after ? "bottom" : "top"));
      }
      function scroll(x, y) {
        const bounds = scroller.getBoundingClientRect(), row = horizontal ? source.getBoundingClientRect() : bounds;
        if (x >= bounds.left && x <= bounds.right && y >= row.top && y <= row.bottom) {
          const [low, high] = scrollEdges?.(source) || (horizontal ? [bounds.left, bounds.right] : [bounds.top, bounds.bottom]);
          const edge = Math.min(horizontal ? 24 : 28, Math.max(0, (high - low) / 2));
          const point = horizontal ? x : y, before = scroller[offset];
          if (point < low + edge) scroller[offset] -= 8;
          else if (point > high - edge) scroller[offset] += 8;
          return scroller[offset] !== before;
        }
        return false;
      }
      return {
        source, threshold: 6, horizontal, feedback: { kind: "sort", icon: icon?.(source) },
        start() {
          if (!source.contains(doc.activeElement)) source.focus({ preventScroll: true });
          scroller = scrollParent(source);
          name = label(source);
        },
        move({ clientX: x, clientY: y }, released, feedback) {
          if (source.parentElement !== list) { controller.cancel(); return; }
          if (!released) feedback.move(name, x, y);
          const scrolling = !released && scroll(x, y);
          mark(x, y, feedback);
          return scrolling;
        },
        end(reason, started) {
          if (revision?.() !== version) {
            if (started) refresh();
            else view.setTimeout(() => { if (!controller.active) refresh(); }, 0);
          } else if (reason === "release" && target && source.parentElement === list && target.parentElement === list) {
            move(source, target, after, version);
          }
        },
      };
    });
    root.addEventListener("keydown", event => {
      const previous = horizontal ? "ArrowLeft" : "ArrowUp", next = horizontal ? "ArrowRight" : "ArrowDown";
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || ![previous, next].includes(event.key)
        || pointerDrags.has(doc) || busy?.()) return;
      const source = event.target.closest(item);
      if (!source) return;
      event.preventDefault();
      const after = event.key === next, sibling = after ? "nextElementSibling" : "previousElementSibling";
      let target = source[sibling];
      while (target && !(target.matches(item) && target.checkVisibility())) target = target[sibling];
      if (target) move(source, target, after, revision?.());
    });
    return controller;
  }

  // OS drags enter through DataTransfer or a native hover event, without a pointer press.
  function bindDropTarget(doc, { enabled = true, blockNative, classify, show, drop }) {
    const view = doc.defaultView;
    const listeners = new AbortController(), options = { signal: listeners.signal };
    let nativeKind = "", depth = 0, internal = false;
    doc.addEventListener("dragstart", event => {
      if (blockNative?.(event.target)) event.preventDefault();
      internal = !event.defaultPrevented;
      // Another listener can still cancel browser drag initiation.
      if (internal) queueMicrotask(() => { if (event.defaultPrevented) internal = false; });
    }, { ...options, capture: true });
    doc.addEventListener("dragend", () => { internal = false; }, { ...options, capture: true });
    function clear() { nativeKind = ""; depth = 0; internal = false; if (enabled) show(""); }
    view.addEventListener("pagehide", event => {
      clear();
      if (!event.persisted) listeners.abort();
    }, options);
    if (!enabled) return;
    function over(event) {
      if (event.defaultPrevented || internal || pointerDrags.has(doc) || !event.dataTransfer) return;
      if (event.type === "dragenter") depth++;
      event.preventDefault();
      event.dataTransfer.dropEffect = show(nativeKind || classify(event.dataTransfer)) ? "copy" : "none";
    }
    doc.addEventListener("dragenter", over, options);
    doc.addEventListener("dragover", over, options);
    doc.addEventListener("dragleave", event => {
      depth = Math.max(0, depth - 1);
      if (!depth && !event.relatedTarget) show(nativeKind);
    }, options);
    doc.addEventListener("drop", event => {
      const local = internal || pointerDrags.has(doc);
      clear();
      if (event.defaultPrevented || local) return;
      event.preventDefault();
      if (event.dataTransfer) drop(event.dataTransfer);
    }, options);
    doc.addEventListener("dragend", clear, options);
    for (const type of ["blur", "hashchange"]) view.addEventListener(type, clear, options);
    doc.addEventListener("visibilitychange", () => { if (doc.hidden) clear(); }, options);
    return { nativeHover(kind) {
      nativeKind = internal || pointerDrags.has(doc) ? "" : kind;
      if (!nativeKind) depth = 0;
      show(nativeKind);
    } };
  }

  globalThis.KDComponents = Object.freeze({
    drag: Object.freeze({ bindPointer: bindPointerDrag, bindReorder, bindDropTarget }),
    ACTION_TAG,
    LINKS_DIALOG_TAG,
    createActionElement,
    createLinksDialogElement,
    createProgress,
    createSpriteIcon,
    createToast,
    confirmAction,
    trapTabKey,
    installTooltips,
    prepareDecorativeIcons,
    prepareNotices,
    ensureActionElement,
    ensureLinksDialogElement,
    setBusyState,
    setPageLoading,
    setIconButton,
    setSegmentedValue,
    withBusyButton,
  });
})();
