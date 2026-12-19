// content/ui.js - shared injected components and state rendering

const KD_ACTION_TAG = KDComponents.ACTION_TAG;
const KD_CREATOR_BUTTON_SELECTOR = `${KD_ACTION_TAG}[variant="creator"][data-batch-download="true"]`;
const KD_POST_BUTTON_SELECTOR = `${KD_ACTION_TAG}[data-kd-role="post-download"]`;
const KD_PAGE_FETCH_BUTTON_SELECTOR = `${KD_ACTION_TAG}[data-kd-role="page-fetch"]`;
const KD_OVERLAY_ACTION_SELECTOR = [
  `${KD_ACTION_TAG}[variant="creator"]`,
  `${KD_ACTION_TAG}[variant="flag"]`,
].join(', ');

const BTN_STATUS = Object.freeze({
  IDLE: { text: KDI18n.get('downloadActionDecorated'), icon: '↓', disabled: false },
  SCANNING: { text: KDI18n.get('statusFetching'), icon: '↻', disabled: true },
  SENDING: { text: KDI18n.get('statusSending'), icon: '↻', disabled: true },
  PARTIAL: { text: KDI18n.get('statusPartial'), icon: '!', disabled: false },
  SUCCESS: { text: KDI18n.get('statusAllSent'), icon: '✓', disabled: false },
  ERROR: { text: KDI18n.get('statusFailedDecorated'), icon: '×', disabled: false },
});

let kdButtonResetSequence = 0;
let kdButtonStateSequence = 0;
let closeActiveExternalLinksModal = null;
const kdPrecheckedStaticPosition = new WeakMap();
const MAX_BUTTON_TEXT_LENGTH = 240;
const MAX_EXTERNAL_LINKS = 500;
const MAX_EXTERNAL_LINK_LENGTH = 8192;

function boundedDisplayText(value, fallback = '') {
  const text = String(value ?? fallback).replace(/[\0\r\n\t]+/g, ' ').trim();
  return text.length <= MAX_BUTTON_TEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_BUTTON_TEXT_LENGTH - 1)}…`;
}

function updateButtonStatus(btn, statusKey, customText = null, isCreatorPage = false) {
  const status = BTN_STATUS[statusKey];
  if (!status || !btn) return;

  const isBusy = statusKey === 'SCANNING' || statusKey === 'SENDING';
  const label = boundedDisplayText(customText || status.text, status.text);
  delete btn.dataset.kdResetToken;
  btn.dataset.kdStateVersion = String(++kdButtonStateSequence);
  if (btn.dataset.status !== statusKey) btn.dataset.status = statusKey;
  if (btn.disabled !== status.disabled) btn.disabled = status.disabled;
  KDComponents.setBusyState(btn, isBusy, { manageDisabled: false });

  if (isCreatorPage) {
    if (btn.textContent !== status.icon) btn.textContent = status.icon;
    if (btn.title !== label) btn.title = label;
    if (btn.getAttribute?.('aria-label') !== label) btn.setAttribute('aria-label', label);
  } else if (btn.textContent !== label) {
    btn.textContent = label;
  }
}

function scheduleButtonReset(btn, customText = null, isCreatorPage = false, delayMs = 2000) {
  if (!btn) return;
  const token = String(++kdButtonResetSequence);
  btn.dataset.kdResetToken = token;
  setTimeout(() => {
    if (btn.isConnected === false || btn.dataset.kdResetToken !== token) return;
    updateButtonStatus(btn, 'IDLE', customText, isCreatorPage);
  }, delayMs);
}

function showTransientButtonStatus(
  btn,
  statusKey,
  customText = null,
  isCreatorPage = false,
  resetText = null,
  delayMs = 2000
) {
  updateButtonStatus(btn, statusKey, customText, isCreatorPage);
  scheduleButtonReset(btn, resetText, isCreatorPage, delayMs);
}

function ensureKdButton(container, selector, options = {}) {
  if (!container) return { button: null, isNew: false };

  const classNames = Array.isArray(options.classNames) ? options.classNames : [];
  const attributes = options.attributes || {};
  let button = container.querySelector(selector);
  let isNew = !button;

  if (!button) button = KDComponents.createActionElement();
  else KDComponents.ensureActionElement(button);

  button.type = 'button';
  button.setAttribute('variant', options.variant || 'action');
  button.className = classNames.filter(Boolean).join(' ');
  button.setAttribute('aria-live', 'polite');
  for (const [name, value] of Object.entries(attributes)) {
    button.setAttribute(name, String(value));
  }

  if (isNew && options.append !== false) container.appendChild(button);
  return { button, isNew };
}

function ensureCreatorDownloadButton(container, path, extraClassNames = []) {
  const existing = findDownloadButtonByPath(container, KD_CREATOR_BUTTON_SELECTOR, path);
  let button = existing;

  ensurePositionContext(container);

  if (!button) {
    button = KDComponents.createActionElement();
    container.appendChild(button);
  } else KDComponents.ensureActionElement(button);

  const className = extraClassNames.filter(Boolean).join(' ');
  if (button.type !== 'button') button.type = 'button';
  if (button.getAttribute?.('variant') !== 'creator') button.setAttribute('variant', 'creator');
  if (button.className !== className) button.className = className;
  if (button.getAttribute?.('aria-live') !== 'polite') button.setAttribute('aria-live', 'polite');
  if (button.getAttribute?.('data-batch-download') !== 'true') button.setAttribute('data-batch-download', 'true');
  if (button.getAttribute?.('data-path') !== path) button.setAttribute('data-path', path);
  if (button.parentElement !== container) container.appendChild(button);
  return button;
}

function ensurePageFetchButton(container) {
  const previous = container?.querySelector(KD_PAGE_FETCH_BUTTON_SELECTOR);
  if (previous && previous.dataset.kdPageIdentity !== location.href) previous.remove();
  const { button } = ensureKdButton(container, KD_PAGE_FETCH_BUTTON_SELECTOR, {
    classNames: ['kd-page-fetch-button'],
    attributes: { 'data-batch-download': 'true', 'data-kd-role': 'page-fetch' },
  });
  if (!button) return null;
  button.dataset.kdPageIdentity = location.href;
  if (!button.dataset.kdInitialized) {
    button.textContent = KDI18n.get('pageFetchAction');
    button.title = KDI18n.get('pageFetchTooltip');
    button.dataset.kdInitialized = 'true';
  }
  return button;
}

function configureCreatorDownloadButton(button, historyStatus, onDownload) {
  if (!button) return;
  const downloaded = historyStatus === 'complete';
  const partial = historyStatus === 'partial';
  const label = downloaded
    ? KDI18n.get('alreadyDownloadedTooltip')
    : (partial ? KDI18n.get('partiallyDownloadedTooltip') : KDI18n.get('clickToDownloadTooltip'));
  updateButtonStatus(button, downloaded ? 'SUCCESS' : (partial ? 'PARTIAL' : 'IDLE'), label, true);
  button.disabled = downloaded;
  button.setAttribute('aria-disabled', String(downloaded));
  button.onclick = downloaded
    ? null
    : (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!button.disabled) onDownload(event);
      };
}

async function renderPostDownloadButton(context, options = {}) {
  const {
    container,
    parsed,
    path = location.pathname,
    source,
    creatorName,
    classNames = [],
    place,
  } = options;
  if (!container || !parsed?.service || !parsed?.userId || !parsed?.postId) return null;

  const previous = container.querySelector(KD_POST_BUTTON_SELECTOR);
  if (previous && previous.dataset.path !== path) previous.remove();

  const { button, isNew } = ensureKdButton(container, KD_POST_BUTTON_SELECTOR, {
    classNames: ['kd-download-button', ...classNames],
    attributes: { 'data-batch-download': 'true', 'data-kd-role': 'post-download' },
    append: false,
  });
  if (!button) return null;

  button.dataset.path = path;
  button.onclick = () => {
    if (button.disabled) return;
    handleDownload(button, parsed.service, parsed.userId, parsed.postId, path, false, {
      source,
      creatorName,
    });
  };

  if (!isActiveDownloadButton(button)) {
    updateButtonStatus(button, 'IDLE', null, false);
    const stateVersion = button.dataset.kdStateVersion;
    const historyStatus = await getPostDownloadedStatus(
      parsed.service,
      parsed.userId,
      parsed.postId,
      { source }
    );
    if (!isRenderCurrent(context) || button.dataset.path !== path) return null;
    if (button.dataset.kdStateVersion !== stateVersion) return button;
    if (historyStatus === 'complete') {
      updateButtonStatus(button, 'SUCCESS', KDI18n.get('statusDownloadedDecorated'), false);
      button.disabled = true;
      button.setAttribute('aria-disabled', 'true');
    } else if (historyStatus === 'partial') {
      updateButtonStatus(button, 'PARTIAL', KDI18n.get('partiallyDownloadedTooltip'), false);
    }
  }

  if (isNew) {
    if (typeof place === 'function') place(button);
    else container.appendChild(button);
  }
  return button;
}

async function renderCreatorDownloadButtons(entries, context, options = {}) {
  const normalizedEntries = Array.isArray(entries) ? entries : [];
  const buttonStates = new Map();
  const entryContainers = new Map();
  for (const entry of normalizedEntries) {
    const container = typeof options.getContainer === 'function'
      ? options.getContainer(entry)
      : (entry.article || entry.postEl);
    entryContainers.set(entry, container);
    const button = container && findDownloadButtonByPath(container, KD_CREATOR_BUTTON_SELECTOR, entry.path);
    if (button) buttonStates.set(button, button.dataset.kdStateVersion);
  }
  const downloaded = await getDownloadedStatusMap(normalizedEntries);
  if (!isRenderCurrent(context)) return;

  // Read computed positioning for all containers before any DOM writes to avoid N-reflow thrashing.
  for (const entry of normalizedEntries) {
    const container = entryContainers.get(entry);
    if (!container || container.isConnected === false || !entry.path || kdPrecheckedStaticPosition.has(container)) continue;
    if (container.classList?.contains('kd-position-context')) {
      kdPrecheckedStaticPosition.set(container, false);
      continue;
    }
    let isStatic = true;
    try {
      if (typeof getComputedStyle === 'function') {
        isStatic = (getComputedStyle(container).position || 'static') === 'static';
      }
    } catch (error) {
      isStatic = true;
    }
    kdPrecheckedStaticPosition.set(container, isStatic);
  }

  for (const entry of normalizedEntries) {
    const container = entryContainers.get(entry);
    if (!container || container.isConnected === false || !entry.path) continue;

    const source = typeof options.getSource === 'function'
      ? options.getSource(entry)
      : entry.source;
    const key = downloadedKey(entry.service, entry.userId, entry.postId, source);
    const historyStatus = downloaded.get(key) || null;
    const button = ensureCreatorDownloadButton(
      container,
      entry.path,
      typeof options.getClassNames === 'function' ? options.getClassNames(entry) : []
    );
    if (options.decorateContainer) options.decorateContainer(container, entry);
    if (isActiveDownloadButton(button)) continue;
    if (buttonStates.has(button) && buttonStates.get(button) !== button.dataset.kdStateVersion) continue;

    configureCreatorDownloadButton(button, historyStatus, () =>
      handleDownload(
        button,
        entry.service,
        entry.userId,
        entry.postId,
        entry.path,
        true,
        typeof options.getDownloadOptions === 'function'
          ? options.getDownloadOptions(entry)
          : { source, creatorName: entry.creatorName }
      )
    );
  }
}

function ensurePositionContext(element) {
  if (!element?.classList) return false;
  if (element.classList.contains('kd-position-context')) {
    kdPrecheckedStaticPosition.delete(element);
    element.classList.add('kd-overlay-container');
    return true;
  }

  let needsPositionContext;
  if (kdPrecheckedStaticPosition.has(element)) {
    needsPositionContext = kdPrecheckedStaticPosition.get(element);
    kdPrecheckedStaticPosition.delete(element);
  } else {
    let position = 'static';
    try {
      if (typeof getComputedStyle === 'function') {
        position = getComputedStyle(element).position || 'static';
      }
    } catch (error) {
      position = 'static';
    }
    needsPositionContext = position === 'static';
  }
  element.classList.add('kd-overlay-container');
  if (needsPositionContext) element.classList.add('kd-position-context');
  return true;
}

function releasePositionContext(element) {
  if (!element?.classList || element.querySelector?.(KD_OVERLAY_ACTION_SELECTOR)) return;
  element.classList.remove('kd-overlay-container', 'kd-position-context');
}

function removeKdElements(selector) {
  const parents = new Set();
  document.querySelectorAll(selector).forEach((element) => {
    if (element.parentElement) parents.add(element.parentElement);
    element.remove();
  });
  parents.forEach(releasePositionContext);
}

function showExternalLinksModal(links) {
  if (!document.body) return;
  const normalizedLinks = [];
  const seen = new Set();
  for (const value of Array.isArray(links) ? links : []) {
    if (normalizedLinks.length >= MAX_EXTERNAL_LINKS) break;
    const link = String(value || '').trim();
    if (!link || link.length > MAX_EXTERNAL_LINK_LENGTH) continue;
    try {
      const url = new URL(link);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        continue;
      }
      const normalized = url.href;
      if (normalized.length > MAX_EXTERNAL_LINK_LENGTH || seen.has(normalized)) continue;
      seen.add(normalized);
      normalizedLinks.push(normalized);
    } catch (error) {
      /* Ignore malformed links from host-page content. */
    }
  }
  if (normalizedLinks.length === 0) return;

  closeActiveExternalLinksModal?.();
  const previousFocus = document.activeElement;
  const dialog = KDComponents.createLinksDialogElement();
  dialog.id = 'kd-external-links-modal';
  let removalObserver = null;
  const lifecycleController = typeof AbortController === 'function' ? new AbortController() : null;
  const finish = () => {
    lifecycleController?.abort();
    removalObserver?.disconnect();
    removalObserver = null;
    if (closeActiveExternalLinksModal === close) closeActiveExternalLinksModal = null;
  };
  const close = () => dialog.close();
  dialog.addEventListener('kd-close', finish, { once: true });
  const lifecycleSignal = lifecycleController?.signal;
  window.addEventListener('pagehide', close, { once: true, signal: lifecycleSignal });
  window.addEventListener(EXTENSION_CONTEXT_INVALIDATED_EVENT, close, {
    once: true,
    signal: lifecycleSignal,
  });
  closeActiveExternalLinksModal = close;

  document.body.appendChild(dialog);
  if (typeof MutationObserver === 'function') {
    removalObserver = new MutationObserver(() => {
      if (!dialog.isConnected) {
        dialog.close();
        finish();
      }
    });
    removalObserver.observe(document.body, { childList: true });
  }
  dialog.show({
    title: KDI18n.get('externalLinksTitle'),
    description: KDI18n.get('externalLinksDescription'),
    links: normalizedLinks,
    closeLabel: KDI18n.get('closeAction'),
    returnFocus: previousFocus,
  });
}
