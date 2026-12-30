// Shared extension-page interaction primitives.
(function () {
  "use strict";

  const TRANSIENT_ERROR = /Receiving end does not exist|message port closed|Could not establish connection/i;

  function sendMessage(message, timeout = 7000, opts = {}) {
    const retries = Math.max(0, Number.isFinite(opts.retries) ? opts.retries : 1);
    const retryDelay = Math.max(
      0,
      Number.isFinite(opts.retryDelay) ? opts.retryDelay : 300
    );

    const attempt = (remaining) => new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        callback(value);
      };

      try {
        chrome.runtime.sendMessage(message, (response) => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            const error = new Error(runtimeError.message || "Runtime error");
            if (remaining > 0 && TRANSIENT_ERROR.test(error.message)) {
              finish(() => setTimeout(() => attempt(remaining - 1).then(resolve, reject), retryDelay));
            } else {
              finish(reject, error);
            }
            return;
          }
          if (!response) {
            finish(reject, new Error("No response from extension"));
            return;
          }
          if (response.success === false) {
            finish(reject, new Error(response.error || "Request failed"));
            return;
          }
          finish(resolve, response);
        });
      } catch (error) {
        if (remaining > 0 && TRANSIENT_ERROR.test(error?.message || "")) {
          finish(() => setTimeout(() => attempt(remaining - 1).then(resolve, reject), retryDelay));
        } else {
          finish(reject, error);
        }
      }

      if (timeout > 0) {
        timer = setTimeout(() => {
          const error = new Error("Request timed out");
          // The service worker may still be processing a request whose reply
          // timed out. Retrying here could duplicate a state-changing action.
          finish(reject, error);
        }, timeout);
      }
    });

    return attempt(retries);
  }

  function actionError(error, fallback) {
    const message = error?.message || "";
    const t = KDI18n.get;
    if (message === "busy" || message === "changed") return t("syncConflict");
    if (fallback === "historyImportFailed" && (error?.name === "SyntaxError" || /^Invalid (?:file format|history schema)/.test(message))) return t("historyFileInvalid");
    if (fallback === "watchImportFailed" && error?.name === "SyntaxError") return t("watchFileInvalid");
    if (/^(?:No ack|Request timed out|No response from extension)$/.test(message)) return t("historyTaskPending");
    if (/^History changed during export/.test(message)) return t("historyChanged");
    if (/^History import exceeds the 1,000,000/.test(message)) return t("historyRecordCount");
    if (/^History (?:import file exceeds|export exceeds|is too large for safe Gist upload)|^Gist history file exceeds/.test(message)) return t("historyFileSize");
    if (/^Watch (?:import file|export) exceeds/.test(message)) return t("watchFileSize");
    if (/^Gist upload completed, but configuration changed/.test(message)) return t("gistConfigChanged");
    if (/^(?:No GitHub token|Gist \w+ failed: 40[13]\b)/.test(message)) return t("gistAccessRequired");
    if (/^(?:No Gist ID|Gist ID is|Gist \w+ failed: 404\b)/.test(message)) return t("gistIdRequired");
    if (message && message === t("headerSecretInvalid")) return message;
    return t(fallback);
  }

  function syncError(code) {
    const keys = {
      code: "relayCodeInvalid", changed: "syncConflict", busy: "syncConflict",
      key: "cloudWrongKey", integrity: "cloudIntegrity", invalid: "cloudInvalid", status: "syncStatusUnavailable",
      auth: "cloudAuth", permission: "cloudPermission", epoch: "cloudEpoch",
    };
    return KDI18n.get(Object.hasOwn(keys, code) ? keys[code] : "cloudNetwork");
  }

  function syncSummary(status, compact = false) {
    const t = KDI18n.get;
    if (!status.enabled) return { title: t("cloudOff"), detail: "", state: "off" };
    const error = !status.running && status.error;
    const waiting = !status.seeded || status.more || status.pending;
    const state = status.running ? "running" : error ? "error" : waiting ? "queued" : "ready";
    const title = error ? syncError(error) : t({ running: "cloudBusy", queued: "cloudQueued", ready: "cloudReady" }[state]);
    const parts = [];
    const time = value => {
      const date = new Date(value);
      const options = { hour: "2-digit", minute: "2-digit" };
      if (compact && date.toDateString() === new Date().toDateString()) return date.toLocaleTimeString(undefined, options);
      return date.toLocaleString(undefined, { ...options, month: "short", day: "numeric", year: "numeric" });
    };
    if (status.pending) parts.push(t("cloudPending", [String(status.pending)]));
    if (error && status.retryAt > Date.now()) parts.push(t("cloudRetry", [time(status.retryAt)]));
    if (status.lastSuccess && (!compact || !parts.length)) parts.push(t("cloudLast", [time(status.lastSuccess)]));
    return { title, detail: parts.join(" · "), state };
  }

  function renderSyncSummary(root, status, compact = false) {
    const summary = syncSummary(status, compact);
    const title = root.querySelector("strong"), detail = root.querySelector("span");
    const label = compact ? "Relay · " + summary.title : summary.title;
    if (root.dataset.state !== summary.state) root.dataset.state = summary.state;
    if (title.textContent !== label) title.textContent = label;
    if (detail.textContent !== summary.detail) detail.textContent = summary.detail;
    return summary;
  }

  // Collapse invalidations during one RPC into a single fresh read. An action
  // response or a visibility change supersedes both outstanding reads and timers.
  function createSyncReader(render, failed, { idle = 0 } = {}) {
    let active, timer, revision = 0, queued = false;
    function invalidate() {
      revision++;
      queued = false;
      clearTimeout(timer);
    }
    function schedule(delay) {
      if (!document.hidden && delay) timer = setTimeout(refresh, delay);
    }
    function publish(status) {
      invalidate();
      render(status);
      if (status.running || status.gistStage) schedule(2000);
      else if (status.enabled) schedule(idle);
    }
    async function drain() {
      try {
        while (queued && !document.hidden) {
          queued = false;
          const start = revision;
          let response;
          try {
            response = await sendMessage({ action: "historySync.status" });
          } catch {
            if (start !== revision || queued || document.hidden) continue;
            failed();
            schedule(5000);
            continue;
          }
          if (start === revision && !queued && !document.hidden) publish(response.status);
        }
      } finally {
        active = null;
      }
    }
    function refresh() {
      if (document.hidden) return;
      clearTimeout(timer);
      queued = true;
      return active ||= drain();
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) invalidate();
      else refresh();
    });
    return { refresh, invalidate, publish };
  }

  function createSyncProgress(root) {
    const track = root.querySelector(".kd-progress-track");
    const progress = KDComponents.createProgress({
      root, track, label: root.querySelector("[role=status]"), fill: root.querySelector(".kd-progress-fill"),
    });
    const stages = {
      export: ["syncExport", 1, 3], upload: ["syncUpload", 2, 3], save: ["syncSaving", 3, 3],
      download: ["syncDownload", 1, 2], merge: ["syncMerge", 2, 2],
    };
    const pending = text => {
      progress.show({ value: 33, text });
      track.removeAttribute("aria-valuenow");
    };
    return status => {
      const t = KDI18n.get;
      if (status.gistStage && Object.hasOwn(stages, status.gistStage)) {
        const [key, step, steps] = stages[status.gistStage];
        progress.show({ value: Math.round(100 * step / (steps + 1)), text: `Gist · ${step}/${steps} · ${t(key)}` });
      } else if (status.connecting) {
        pending(t("syncConnecting"));
      } else if (status.enabled && (status.running || (!status.error && (status.more || !status.seeded || status.pending)))) {
        const { sent = 0, received = 0, pending: queued = 0, remaining = 0 } = status;
        const total = sent + queued + remaining;
        if (queued || remaining) {
          progress.show({ value: Math.floor(100 * sent / total), text: t("syncSending", [sent, total, received].map(String)) });
        } else {
          pending(t("syncPulling", [String(received)]));
        }
      } else progress.hide();
    };
  }

  if (!globalThis.KDComponents) {
    throw new Error("KDComponents must load before shared/ui.js");
  }

  KDComponents.prepareDecorativeIcons();
  if (globalThis.document?.body && globalThis.document?.defaultView) {
    KDComponents.installTooltips();
  }

  globalThis.KDUI = Object.freeze({
    sendMessage,
    actionError,
    syncError,
    syncSummary,
    renderSyncSummary,
    createSyncReader,
    createSyncProgress,
    createProgress: KDComponents.createProgress,
    withBusyButton: KDComponents.withBusyButton,
    confirmAction: KDComponents.confirmAction,
    createToast: KDComponents.createToast,
    setIconButton: KDComponents.setIconButton,
    setSegmentedValue: KDComponents.setSegmentedValue,
    setBusyState: KDComponents.setBusyState,
    installTooltips: KDComponents.installTooltips,
    prepareDecorativeIcons: KDComponents.prepareDecorativeIcons,
    prepareNotices: KDComponents.prepareNotices,
    setPageLoading: KDComponents.setPageLoading,
  });
})();
